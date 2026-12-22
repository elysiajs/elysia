import { describe, expect, it } from 'bun:test'
import { Elysia, t } from '../../src'
import { signCookie } from '../../src/utils'
import { req } from '../utils'

const json = (path: string, body: unknown) =>
	new Request(`http://localhost${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	})

// accepts anything, like a route schema that only describes its own fields
const anything = {
	'~standard': {
		version: 1,
		vendor: 'test',
		validate: (value: unknown) => ({ value })
	}
} as any

describe.each([true, false])('validation bypass (aot: %s)', (aot) => {
	// A standalone guard adds a contract to every route under it. Naming the
	// contract as a model must enforce it exactly like passing it inline,
	// whatever library the route's own schema is written in.
	describe('named model in a standalone guard next to a Standard Schema', () => {
		const token = t.Object({ token: t.Literal('secret') })

		const build = (slot: 'body' | 'headers' | 'query', schema: any) =>
			new Elysia({ aot })
				.model({ token })
				.guard({ schema: 'standalone', [slot]: schema }, (app) =>
					app.post('/', () => 'ok', { [slot]: anything })
				)

		const request = {
			body: (token: string) => json('/', { token }),
			headers: (token: string) =>
				req('/', { method: 'POST', headers: { token } }),
			query: (token: string) =>
				req(`/?token=${token}`, { method: 'POST' })
		}

		for (const slot of ['body', 'headers', 'query'] as const)
			it(`${slot}: is enforced like the same schema passed inline`, async () => {
				const named = build(slot, 'token')
				const inline = build(slot, token)

				const wrong = await named.handle(request[slot]('wrong'))
				expect(wrong.status).toBe(422)
				expect(wrong.status).toBe(
					(await inline.handle(request[slot]('wrong'))).status
				)

				expect(
					(await named.handle(request[slot]('secret'))).status
				).toBe((await inline.handle(request[slot]('secret'))).status)
			})

		it('accepts what the guard allows', async () => {
			const response = await build('body', 'token').handle(
				request.body('secret')
			)

			expect(response.status).toBe(200)
		})
	})

	// `sign` and `secrets` declared on a cookie schema say "this cookie is
	// only trusted when signed". That holds whichever schema declares it, a
	// route adding an unrelated cookie of its own must not drop it.
	describe('signed cookie declared on a standalone guard', () => {
		const secrets = 'Fischl von Luftschloss Narfidort'

		const build = () =>
			new Elysia({ aot }).guard(
				{
					schema: 'standalone',
					cookie: t.Cookie(
						{ session: t.String() },
						{ sign: ['session'], secrets, httpOnly: true }
					)
				},
				(app) =>
					app
						.get('/plain', ({ cookie }) => cookie.session.value)
						.get(
							'/own-schema',
							({ cookie }) => {
								const value = cookie.session.value
								cookie.session.value = 'renewed'

								return value
							},
							{
								cookie: t.Cookie(
									{ theme: t.Optional(t.String()) },
									{ sign: ['theme'], path: '/own' }
								)
							}
						)
			)

		for (const path of ['/own-schema', '/plain'])
			it(`${path}: rejects a forged cookie`, async () => {
				const response = await build().handle(
					req(path, { headers: { cookie: 'session=admin' } })
				)

				expect(response.status).toBe(400)
			})

		it('reads a signed cookie and signs what it writes', async () => {
			const app = build()

			// compile the route without its own schema first, both must hold
			await app.handle(req('/plain'))

			const response = await app.handle(
				req('/own-schema', {
					headers: {
						cookie: `session=${encodeURIComponent(await signCookie('alice', secrets))}`
					}
				})
			)

			expect(await response.text()).toBe('alice')

			const written = response.headers.getSetCookie()[0]
			expect(written).toStartWith(
				`session=${encodeURIComponent(await signCookie('renewed', secrets))}`
			)
			expect(written).toContain('HttpOnly')
		})
	})

	// An optional body may be absent. A body that is present is validated
	// and decoded like any other, whether it is an object or not.
	describe('optional or transformed root body that is not an object', () => {
		it('validates a present string', async () => {
			const app = new Elysia({ aot }).post('/', ({ body }) => body, {
				body: t.Optional(t.Literal('sucrose'))
			})

			expect((await app.handle(json('/', 'albedo'))).status).toBe(422)
			expect((await app.handle(json('/', 'sucrose'))).status).toBe(200)
		})

		it('validates an empty array', async () => {
			const app = new Elysia({ aot }).post('/', ({ body }) => body, {
				body: t.Optional(t.Array(t.String(), { minItems: 1 }))
			})

			expect((await app.handle(json('/', []))).status).toBe(422)
			expect((await app.handle(json('/', ['a']))).status).toBe(200)
		})

		// only a schema that is an object can read `{}` as "no body"
		it('validates an empty object against a schema that is not an object', async () => {
			for (const body of [
				t.Optional(t.Array(t.String(), { minItems: 1 })),
				t.Optional(t.Literal('sucrose'))
			]) {
				const app = new Elysia({ aot }).post('/', () => 'ok', { body })

				expect((await app.handle(json('/', {}))).status).toBe(422)
			}
		})

		it('decodes a present primitive', async () => {
			const app = new Elysia({ aot }).post(
				'/',
				({ body }) => typeof body,
				{ body: t.BooleanString() }
			)

			const response = await app.handle(
				new Request('http://localhost/', {
					method: 'POST',
					headers: { 'content-type': 'text/plain' },
					body: 'false'
				})
			)

			expect(await response.text()).toBe('boolean')
		})

		// dynamic mode has always validated an absent optional body
		if (aot)
			it('still accepts an absent optional body', async () => {
				const app = new Elysia({ aot })
					.post('/object', ({ body }) => typeof body, {
						body: t.Optional(t.Object({ name: t.String() }))
					})
					.post('/text', ({ body }) => `text:${body ?? ''}`, {
						parse: 'text',
						body: t.Optional(t.String({ minLength: 1 }))
					})

				const absent = await app.handle(
					req('/object', { method: 'POST' })
				)
				expect(absent.status).toBe(200)

				const text = await app.handle(req('/text', { method: 'POST' }))
				expect(text.status).toBe(200)
				expect(await text.text()).toBe('text:')
			})
	})
	// A response schema says what may leave the server. A hook that only
	// observes the response, eg. logging, must not turn that off.
	describe('response schema with an afterHandle that returns nothing', () => {
		const account = { id: 'a', owner: 'b', secret: 'must not leave' }

		const hooks = {
			'global hook': (app: Elysia) => app.onAfterHandle(() => {}),
			'async global hook': (app: Elysia) =>
				app.onAfterHandle(async () => {}),
			'no hook': (app: Elysia) => app
		}

		for (const [name, hook] of Object.entries(hooks))
			it(name, async () => {
				const response = {
					response: t.Object({ id: t.String(), owner: t.String() })
				}

				const app = hook(new Elysia({ aot }))
					.get('/account', () => account as any, response)
					.get('/invalid', () => ({ secret: 'x' }) as any, response)

				const valid = await app.handle(req('/account'))
				expect(await valid.json()).toEqual({ id: 'a', owner: 'b' })

				const invalid = await app.handle(req('/invalid'))
				expect(invalid.status).toBe(422)
			})

		it('a value returned from afterHandle is validated', async () => {
			const app = new Elysia({ aot })
				.onAfterHandle(() => account as any)
				.get('/', () => ({ id: 'a', owner: 'b' }), {
					response: t.Object({ id: t.String(), owner: t.String() })
				})

			const response = await app.handle(req('/'))

			expect(await response.json()).toEqual({ id: 'a', owner: 'b' })
		})
	})
})
