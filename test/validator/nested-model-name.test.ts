import '../../src/compile/aot-capture'
import { afterEach, describe, expect, it, spyOn } from 'bun:test'

import { Elysia, t } from '../../src'
import { Compiled } from '../../src/compile/aot'
import { Validator } from '../../src/validator'
import { buildMode } from '../aot/_manifest'

// A model name is resolved on a route's own slot, `{ body: 'user' }`. Left
// inside a schema, `t.Object({ session: 'signed' })`, it is not a schema at
// all: TypeBox accepts anything in its place, so the signature, the file
// size or whatever the model enforces would silently stop being checked.
// TypeScript does not catch it (TypeBox's `TSchema` is an empty interface),
// so the route has to refuse to serve instead of serving unvalidated

afterEach(() => {
	Compiled.clear()
	Validator.clear()
})

const secrets = 'nested-model-name'
const loose = t as any

const json = (body: unknown): RequestInit => ({
	method: 'POST',
	headers: { 'content-type': 'application/json' },
	body: JSON.stringify(body)
})

const upload = (file: Blob): RequestInit => {
	const body = new FormData()
	body.append('file', file, 'upload.bin')

	return { method: 'POST', body }
}

// each route would accept the request if the model name validated nothing
const routes: [
	name: string,
	add: (app: Elysia<any>, handler: () => string) => unknown,
	init: RequestInit
][] = [
	[
		'signed cookie',
		(app, handler) =>
			app.get(
				'/',
				{ cookie: t.Object({ session: 'signed' } as any) },
				handler
			),
		{ headers: { cookie: 'session=forged' } }
	],
	[
		'file',
		(app, handler) =>
			app.post(
				'/',
				{ body: t.Object({ file: 'small' } as any) },
				handler
			),
		upload(new Blob([new Uint8Array(5000)]))
	],
	[
		'property',
		(app, handler) =>
			app.post('/', { body: t.Object({ a: 'long' } as any) }, handler),
		json({ a: 'x' })
	],
	[
		'nested property',
		(app, handler) =>
			app.post(
				'/',
				{ body: t.Object({ a: t.Object({ b: 'long' } as any) }) },
				handler
			),
		json({ a: { b: 'x' } })
	],
	[
		'array item',
		(app, handler) =>
			app.post(
				'/',
				{ body: t.Object({ a: loose.Array('long') }) },
				handler
			),
		json({ a: ['x'] })
	],
	[
		'union member',
		(app, handler) =>
			app.post(
				'/',
				{ body: t.Object({ a: loose.Union(['long', t.Number()]) }) },
				handler
			),
		json({ a: 'x' })
	],
	[
		'record value',
		(app, handler) =>
			app.post('/', { body: loose.Record(t.String(), 'long') }, handler),
		json({ a: 'x' })
	],
	[
		'response',
		(app, handler) =>
			app.get(
				'/',
				{ response: t.Object({ a: 'long' } as any) },
				handler as any
			),
		{}
	]
]

const build = (add: (typeof routes)[number][1], handler: () => string) => {
	const app = new Elysia({
		cookie: { secrets }
	}).model({
		signed: t.Cookie(t.String(), { sign: true, secrets }),
		small: t.File({ maxSize: '1k' }),
		long: t.String({ minLength: 5 })
	})

	add(app as any, handler)

	return app
}

for (const mode of ['lazy', 'eager', 'frozen'])
	describe(`${mode} lane`, () => {
		for (const [name, add, init] of routes)
			it(`never serves a route with a model name as a ${name} schema`, async () => {
				const error = spyOn(console, 'error').mockImplementation(
					() => {}
				)
				const warn = spyOn(console, 'warn').mockImplementation(() => {})

				let called = false
				const handler = () => {
					called = true
					return 'served'
				}

				try {
					let app: Elysia<any> | undefined
					let thrown: unknown

					try {
						app = buildMode(mode, () => build(add, handler)) as any
					} catch (error) {
						thrown = error
					}

					// a route compiled ahead of the first request fails the build
					if (mode !== 'lazy') {
						expect(String(thrown)).toContain('is used as a schema')
						return
					}

					expect(thrown).toBeUndefined()

					const response = await app!.handle(
						new Request('http://localhost/', init)
					)

					expect(response.status).toBe(500)
					expect(called).toBe(false)
				} finally {
					error.mockRestore()
					warn.mockRestore()
				}
			})

		it('still resolves a model referenced with t.Ref', async () => {
			const app = buildMode(mode, () =>
				new Elysia()
					.model({ long: t.String({ minLength: 5 }) })
					.post(
						'/',
						{ body: t.Object({ a: t.Ref('long') }) },
						({ body }) => body.a
					)
			)

			const accepted = await app.handle(
				new Request('http://localhost/', json({ a: 'long enough' }))
			)
			const rejected = await app.handle(
				new Request('http://localhost/', json({ a: 'x' }))
			)

			expect(accepted.status).toBe(200)
			expect(rejected.status).toBe(422)
		})
	})
