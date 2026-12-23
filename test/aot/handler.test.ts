import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { createNativeLane } from '../../src/handler/fetch'
import { Elysia, t } from '../../src'
import { Validator } from '../../src/validator'
import { Compiled } from '../../src/compile/aot'
import {
	endValidatorCapture,
	endHandlerCapture
} from '../../src/compile/aot-capture'
import { compileToSource } from '../../src/plugin/aot/source'
import {
	compileFromFrozenHandler,
	materialise,
	materialiseHandlers,
	registerManifest
} from './_manifest'
import { post, json } from '../utils'

/** Captured handlers bind emitted factories without request-time evaluation. */

beforeEach(() => {
	process.env.ELYSIA_AOT_BUILD = '1' // capture mode
	// Isolate the shared capture registries from other AOT tests.
	endValidatorCapture()
	endHandlerCapture()
})
afterEach(() => {
	delete process.env.ELYSIA_AOT_BUILD
	Compiled.clear()
	Validator.clear()
})

// Force the generated-handler path rather than the inline fast path.
const build = () =>
	new Elysia()
		.onBeforeHandle(() => {})
		.post(
			'/x',
			{
				body: t.Object({ n: t.Number() }),
				response: { 200: t.Object({ ok: t.Boolean(), n: t.Number() }) }
			},
			({ body }: any) => ({ ok: true, n: body.n })
		)

describe('AOT handler freeze', () => {
	it('binds the frozen factory (no new Function) and behaves identically to JIT', async () => {
		;(build() as any).compile()
		const handlers = endHandlerCapture()
		const validators = endValidatorCapture()

		expect(handlers.length).toBe(1)
		expect(handlers[0]!.method).toBe('POST')
		expect(handlers[0]!.path).toBe('/x')
		expect(handlers[0]!.alias.length).toBeGreaterThan(0)

		const manifest = materialiseHandlers(handlers)
		let factoryCalls = 0
		const realF = manifest.POST!['/x']!.f
		manifest.POST!['/x']!.f = (...a: unknown[]) => {
			factoryCalls++
			return realF(...a)
		}

		Validator.clear()
		registerManifest({
			validators: materialise(validators),
			handlers: manifest
		})
		expect(manifest.POST?.['/x']).toBeDefined()

		delete process.env.ELYSIA_AOT_BUILD
		const frozenApp = build()
		;(frozenApp as any).compile()
		expect(factoryCalls).toBe(1)

		const frozen = await frozenApp.handle('/x', json({ n: 5 }))
		expect(frozen.status).toBe(200)
		await expect(frozen.json()).resolves.toEqual({ ok: true, n: 5 })

		Compiled.clear()
		Validator.clear()
		const jitApp = build()
		;(jitApp as any).compile()
		const jit = await jitApp.handle('/x', json({ n: 5 }))
		expect(jit.status).toBe(200)
		await expect(jit.json()).resolves.toEqual({ ok: true, n: 5 })
	})

	// a build without function source would infer that every route reads the url
	it('carries whether a route reads the url', async () => {
		// only the captured hook leaves the url alone, so this process cannot infer it
		const frozen = await compileFromFrozenHandler(() =>
			new Elysia()
				.onBeforeHandle(
					process.env.ELYSIA_AOT_BUILD
						? () => {}
						: ({ path }) => void path
				)
				.get('/:id', () => 'ok')
		)
		expect(frozen['compiled']![0]!['~light']).toBeTruthy()
	})

	it('does not take whether it reads the url from a polluted prototype', async () => {
		Object.defineProperty(Object.prototype, 'l', {
			value: 2,
			configurable: true
		})
		try {
			const frozen = await compileFromFrozenHandler(() =>
				new Elysia()
					.onBeforeHandle(({ path }) => void path)
					.get('/', () => 'ok')
			)
			expect(frozen['compiled']![0]!['~light']).toBeUndefined()
		} finally {
			delete (Object.prototype as any).l
		}
	})

	// above level 1 the native lane answers without the compiled route
	it.each([
		[2, () => new Elysia().get('/', () => 'ok')],
		[2, () => new Elysia().get('/', ({ params }) => params)],
		[
			undefined,
			() =>
				new Elysia().get('/', function () {
					return arguments.length
				})
		],
		[
			undefined,
			() => new Elysia().get('/', (...all: unknown[]) => all.length)
		],
		[3, () => new Elysia().get('/', ({ query }) => query)],
		[1, () => new Elysia().get('/', ({ headers }) => headers)],
		[1, () => new Elysia().get('/', ({ route }) => route)],
		[1, () => new Elysia().get('/', ({ set }) => set.status)],
		[4, () => new Elysia().post('/', ({ body }) => body)],
		[1, () => new Elysia().post('/', ({ body, query }) => [body, query])],
		[
			1,
			() => new Elysia().post('/', ({ body, headers }) => [body, headers])
		],
		[
			1,
			() => new Elysia().post('/', { body: t.Any() }, ({ body }) => body)
		],
		[
			1,
			() => new Elysia().post('/', { parse: 'text' }, ({ body }) => body)
		],
		[1, () => new Elysia().onError(() => {}).post('/', ({ body }) => body)],
		[
			1,
			() =>
				new Elysia()
					.onAfterHandle(() => {})
					.post('/', ({ body }) => body)
		],
		[
			1,
			() =>
				new Elysia().post(
					'/',
					{ cookie: t.Cookie({}) },
					({ body }) => body
				)
		],
		[1, () => new Elysia().onError(() => {}).get('/', () => 'ok')],
		[1, () => new Elysia().onAfterHandle(() => {}).get('/', () => 'ok')],
		[1, () => new Elysia().onBeforeHandle(() => {}).get('/', () => 'ok')],
		[1, () => new Elysia().get('/', { query: t.Object({}) }, () => 'ok')],
		[1, () => new Elysia().get('/', { response: t.String() }, () => 'ok')]
	] as [number | undefined, () => Elysia][])(
		'carries how much of the route is left to run: %i, %p',
		async (light, build) => {
			const frozen = await compileFromFrozenHandler(build)

			expect(frozen['compiled']![0]!['~light'] as unknown).toBe(light)
		}
	)

	// The production mask lives in the shared settlement the route's error
	// hooks resume (`aes`, then `fre`), so a manifest frozen in development
	// must still mask a 5xx once NODE_ENV flips
	it('binds runtime isProduction when reconstructing the error tail', async () => {
		const previousNodeEnv = process.env.NODE_ENV
		const buildError = () =>
			new Elysia()
				.onError(() => {})
				.get('/status', () => {
					const error: any = new Error('upstream unavailable')
					error.status = 503
					throw error
				})

		try {
			process.env.NODE_ENV = 'development'
			;(buildError() as any).compile()
			const handlers = endHandlerCapture()
			endValidatorCapture()

			expect(handlers).toHaveLength(1)
			expect(handlers[0]!.alias.split(',')).toContain('aes')
			registerManifest({ handlers: materialiseHandlers(handlers) })

			delete process.env.ELYSIA_AOT_BUILD
			const frozen = buildError()
			;(frozen as any).compile()

			const development = await frozen.handle('/status')
			expect(development.status).toBe(503)
			await expect(development.text()).resolves.toBe(
				'upstream unavailable'
			)

			process.env.NODE_ENV = 'production'
			const production = await frozen.handle('/status')
			expect(production.status).toBe(503)
			await expect(production.text()).resolves.toBe(
				'Internal Server Error'
			)
		} finally {
			if (previousNodeEnv === undefined) delete process.env.NODE_ENV
			else process.env.NODE_ENV = previousNodeEnv
		}
	})

	// same route shape, but only the built handler can do without a context
	it('passes the context to a runtime handler that has a default for it', async () => {
		;(new Elysia().get('/', () => 'build') as any).compile()
		const handlers = endHandlerCapture()
		endValidatorCapture()
		registerManifest({ handlers: materialiseHandlers(handlers) })

		delete process.env.ELYSIA_AOT_BUILD
		const handler = (context: any = { path: 'default' }) => context.path
		const app = new Elysia().get('/', handler) as any
		app.compile()
		expect(app.compiled[0]['~light']).toBe(2)

		const lane = createNativeLane(app, app.fetch)(0, 'GET', [], handler)
		// the first request finds the compiled route, the next ones reuse it
		for (let i = 0; i < 2; i++) {
			const response = (await lane(
				new Request('http://localhost/'),
				null
			)) as Response
			expect(await response.text()).not.toBe('default')
		}
	})

	it('trusts the manifest alias and fails loud on a corrupt one', () => {
		;(build() as any).compile()
		const handlers = endHandlerCapture()
		endValidatorCapture()

		// A corrupt alias must fail compilation instead of binding the wrong value.
		const manifest = materialiseHandlers(handlers)
		manifest.POST!['/x']!.a = ['bogus']
		Validator.clear()
		registerManifest({ handlers: manifest })

		delete process.env.ELYSIA_AOT_BUILD
		expect(() => (build() as any).compile()).toThrow(
			/Fail to reconstruct build/
		)
	})
})

/** same-code routes share a factory and aliases, same-shape ones a wrapper */
describe('AOT handler emit dedup', () => {
	it('shares the factory and alias across same-code routes, the wrapper per route shape', async () => {
		const app = new Elysia()
			.onBeforeHandle(() => {})
			.post(
				'/a',
				{
					body: t.Object({ a: t.String() })
				},
				({ body }: any) => body
			)
			.post(
				'/b',
				{
					body: t.Object({ b: t.String() })
				},
				({ body }: any) => body
			)
			.post(
				'/c',
				{
					body: t.Object({ c: t.String() })
				},
				({ body }: any) => body
			)

		const src = await compileToSource(app as any)
		delete process.env.ELYSIA_AOT_BUILD

		// one emitted factory, but each body schema is its own route shape
		expect((src.match(/const _h\d+ =/g) ?? []).length).toBe(1)
		expect((src.match(/const _a\d+ =/g) ?? []).length).toBe(1)
		expect(
			(
				src.match(
					/const _w\d+ = \{ a: _a0, f: _h0, k: \d+, l: [123] \}/g
				) ?? []
			).length
		).toBe(3)

		// the same schema three times is one shape: one wrapper
		const same = new Elysia()
			.onBeforeHandle(() => {})
			.post(
				'/a',
				{ body: t.Object({ a: t.String() }) },
				({ body }: any) => body
			)
			.post(
				'/b',
				{ body: t.Object({ a: t.String() }) },
				({ body }: any) => body
			)
			.post(
				'/c',
				{ body: t.Object({ a: t.String() }) },
				({ body }: any) => body
			)
		process.env.ELYSIA_AOT_BUILD = '1'
		const sameSrc = await compileToSource(same as any)
		delete process.env.ELYSIA_AOT_BUILD

		expect((sameSrc.match(/const _w\d+ =/g) ?? []).length).toBe(1)
		expect((sameSrc.match(/: _w0\b/g) ?? []).length).toBe(3)
	})
})

/** Static and Promise handlers with lifecycle hooks must also be captured. */
describe('AOT static & promise handler freeze', () => {
	const build = () =>
		new Elysia()
			.get('/s', { beforeHandle() {} }, 'hello') // static value + blocking hook
			.get('/p', { beforeHandle() {} }, Promise.resolve('hi') as any) // promise + hook

	it('captures static-value and Promise handlers, not just functions', () => {
		;(build() as any).compile()
		const handlers = endHandlerCapture()
		endValidatorCapture()

		expect(handlers.map((h) => h.path).sort()).toEqual(['/p', '/s'])
		expect(handlers.every((h) => h.method === 'GET')).toBe(true)
	})

	it('binds the frozen factory (no new Function) and behaves identically to JIT', async () => {
		;(build() as any).compile()
		const captured = endHandlerCapture()
		endValidatorCapture()

		const manifest = materialiseHandlers(captured)
		const calls: Record<string, number> = { '/s': 0, '/p': 0 }
		for (const p of ['/s', '/p'] as const) {
			const realF = manifest.GET![p]!.f
			manifest.GET![p]!.f = (...a: unknown[]) => {
				calls[p]++
				return realF(...a)
			}
		}

		Validator.clear()
		registerManifest({ handlers: manifest })

		delete process.env.ELYSIA_AOT_BUILD
		const frozenApp = build()
		;(frozenApp as any).compile()
		expect(calls['/s']).toBe(1)
		expect(calls['/p']).toBe(1)

		const s = await frozenApp.handle('/s')
		const p = await frozenApp.handle('/p')
		expect(s.status).toBe(200)
		await expect(s.text()).resolves.toBe('hello')
		expect(p.status).toBe(200)
		await expect(p.text()).resolves.toBe('hi')

		Compiled.clear()
		Validator.clear()
		const jitApp = build()
		;(jitApp as any).compile()
		const js = await jitApp.handle('/s')
		const jp = await jitApp.handle('/p')
		expect(js.status).toBe(200)
		await expect(js.text()).resolves.toBe('hello')
		expect(jp.status).toBe(200)
		await expect(jp.text()).resolves.toBe('hi')
	})
})

/** Promise-returning hooks require async handlers; provably sync hooks do not. */
describe('sync/async compilation gating', () => {
	const capture = (app: Elysia<any, any>) => {
		;(app as any).compile()
		const handlers = endHandlerCapture()
		endValidatorCapture()
		return handlers
	}

	const codeFor = (
		handlers: { method: string; path: string; code: string }[],
		method: string,
		path: string
	) => handlers.find((h) => h.method === method && h.path === path)?.code

	// suspends on thenables: `async`, or a sync-first route handing thenables
	// to its async tail
	const isAsyncRoute = (code: string | undefined) =>
		!!code && /async\s+function route\(|return _t\(/.test(code)

	it('keeps a plain sync route synchronous', () => {
		const handlers = capture(
			new Elysia().get(
				'/x',
				{ beforeHandle: () => {} },
				() => 'hi'
			) as any
		)
		expect(isAsyncRoute(codeFor(handlers, 'GET', '/x'))).toBe(false)
	})

	it('keeps a sync value-returning error hook synchronous', () => {
		const handlers = capture(
			new Elysia()
				.onError(() => 'oops')
				.get('/x', () => {
					throw new Error('boom')
				}) as any
		)
		expect(isAsyncRoute(codeFor(handlers, 'GET', '/x'))).toBe(false)
	})

	it('promotes a beforeHandle that returns new Promise() to async', () => {
		const handlers = capture(
			new Elysia().get(
				'/x',
				{
					beforeHandle: () =>
						new Promise<void>((resolve) => resolve()) as any
				},
				() => 'hi'
			) as any
		)
		expect(isAsyncRoute(codeFor(handlers, 'GET', '/x'))).toBe(true)
	})

	it('promotes an error hook that returns new Promise() to async', () => {
		const handlers = capture(
			new Elysia()
				.onError(() => new Promise<void>((resolve) => resolve()) as any)
				.get('/x', () => {
					throw new Error('boom')
				}) as any
		)
		expect(isAsyncRoute(codeFor(handlers, 'GET', '/x'))).toBe(true)
	})
})
