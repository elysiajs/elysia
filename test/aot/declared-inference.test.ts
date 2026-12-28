import { describe, it, expect, afterEach, spyOn } from 'bun:test'

import { Elysia } from '../../src'
import { Compiled } from '../../src/compile/aot'
import { Validator } from '../../src/validator'
import { captureArtifacts } from '../../src/plugin/aot/source'
import { evalRegistration } from './_manifest'

// A replay skips inference: the build's declared reads must reach the frozen route, and a runtime
// hook that declares differently must not be served the build's route
const plugin = (declared: boolean) => {
	const seen = new WeakSet<object>()
	const hook = (ctx: object) => {
		seen.add(ctx)
		return {}
	}
	if (declared) (hook as any)['~inference'] = {}

	return new Elysia().derive('global', hook)
}

const app = (declared: boolean) => () =>
	new Elysia()
		.use(plugin(declared))
		.post('/items/:id', ({ params }) => params.id)
		.post('/echo', ({ body }) => body)

const malformed = (path: string) =>
	new Request('http://localhost' + path, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: '{bad'
	})

async function capture(build: () => Elysia<any>) {
	process.env.ELYSIA_AOT_BUILD = '1'
	try {
		return await captureArtifacts(build())
	} finally {
		delete process.env.ELYSIA_AOT_BUILD
	}
}

async function replay(build: () => Elysia<any>, runtime: () => Elysia<any>) {
	const registration = evalRegistration((await capture(build)).source)

	let factoryCalls = 0
	for (const method in registration.handlers)
		for (const path in registration.handlers[method]) {
			const record = registration.handlers[method]![path]!
			const factory = record.f
			if (factory)
				registration.handlers[method]![path] = {
					...record,
					f: (...args: unknown[]) => {
						factoryCalls++
						return factory(...args)
					}
				}
		}

	Compiled.clear()
	Validator.clear()
	Compiled.register(registration)

	const warn = spyOn(console, 'warn').mockImplementation(() => {})
	try {
		const replayed = runtime()
		replayed.compile()

		return {
			status: async (path: string) =>
				(await replayed.handle(malformed(path))).status,
			factoryCalls,
			warnings: warn.mock.calls.map((call) => String(call[0]))
		}
	} finally {
		warn.mockRestore()
	}
}

afterEach(() => {
	Compiled.clear()
	Validator.clear()
})

describe('AOT replay of a declared inference', () => {
	it('keeps a route that never reads its body from parsing it', async () => {
		const replayed = await replay(app(true), app(true))

		expect(replayed.factoryCalls).toBe(2)
		expect(replayed.warnings).toEqual([])
		expect(await replayed.status('/items/1')).toBe(200)
		expect(await replayed.status('/echo')).toBe(400)
	})

	it('parses every body when the hook declares nothing', async () => {
		const replayed = await replay(app(false), app(false))

		expect(replayed.factoryCalls).toBe(2)
		expect(replayed.warnings).toEqual([])
		expect(await replayed.status('/items/1')).toBe(400)
		expect(await replayed.status('/echo')).toBe(400)
	})

	// same source, only the declaration differs: the fingerprint is all that tells them apart
	for (const [build, runtime, items] of [
		[true, false, 400],
		[false, true, 200]
	] as const)
		it(`compiles live when the build ${build ? 'declared' : 'did not declare'} and the runtime ${runtime ? 'does' : 'does not'}`, async () => {
			const replayed = await replay(app(build), app(runtime))

			expect(replayed.factoryCalls).toBe(0)
			expect(replayed.warnings.length).toBeGreaterThan(0)
			for (const warning of replayed.warnings)
				expect(warning).toContain('differs from the AOT build')
			expect(await replayed.status('/items/1')).toBe(items)
			expect(await replayed.status('/echo')).toBe(400)
		})
})
