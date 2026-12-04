/* eslint-disable @typescript-eslint/no-unused-vars */
import {
	Elysia,
	HTTPError,
	InternalServerError,
	InvalidCookie,
	NotFound,
	ParseError,
	ValidationError,
	t,
	validationDetail
} from '../../src'
import { trace } from '../../src/plugin/trace'
import { describe, expect, it, spyOn } from 'bun:test'
import { post, json } from '../utils'
import * as z from 'zod'
import typeboxPackage from '../../node_modules/typebox/package.json'

import { TypeBoxValidator } from '../../src/type/validator'
import { claimsProblemType } from '../../src/handler/error'

const ERROR_LIMIT = 64

describe('Error lifecycle', () => {
	it('use custom 404', async () => {
		const app = new Elysia()
			.get('/', () => 'hello')
			.onError(({ error, set }) => {
				if (error instanceof NotFound) {
					set.status = 404

					return 'UwU'
				}
			})

		const root = await app.handle('/').then((x) => x.text())
		const notFound = await app.handle('/not/found').then((x) => x.text())

		expect(root).toBe('hello')
		expect(notFound).toBe('UwU')
	})

	it('handle parse error', async () => {
		const app = new Elysia()
			.onError(({ error }) => {
				if (error instanceof ParseError) return 'Why you no proper type'
			})
			.post('/', () => {
				throw new ParseError()
			})

		const root = await app.handle(
			new Request('http://localhost/', {
				method: 'POST',
				body: 'A',
				headers: {
					'content-type': 'application/json'
				}
			})
		)

		await expect(root.text()).resolves.toBe('Why you no proper type')
		expect(root.status).toBe(400)
	})

	it('custom validation error', async () => {
		const app = new Elysia()
			.onError(({ error, set }) => {
				if (error instanceof ValidationError) {
					set.status = 400

					return error.all.map((i) =>
						i.message
							? {
									filed: i.path.slice(1) || 'root',
									reason: i.message
								}
							: {}
					)
				}
			})
			.post(
				'/login',
				{
					body: t.Object({
						username: t.String(),
						password: t.String()
					})
				},
				({ body }) => body
			)

		const res = await app.handle('/login', json({}))
		const data = await res.json()

		expect(data).toBeArray()
		expect(res.status).toBe(400)
	})

	// TypeBox issues carry `instancePath`, not `path`. Reading only `path`
	// reported every TypeBox issue as 'root', so a handler building a
	// per-field error map could not tell which field failed. Only the empty
	// pointer is the root: '/' is the property named ''
	it('ValidationError.all reports the path of TypeBox issues', async () => {
		const app = new Elysia()
			.onError(({ error }) => {
				if (error instanceof ValidationError)
					return error.all.map((i) => i.path)
			})
			.post(
				'/user',
				{
					body: t.Object({ user: t.Object({ name: t.String() }) })
				},
				({ body }) => body
			)
			.post(
				'/empty',
				{ body: t.Object({ '': t.Number() }) },
				({ body }) => body
			)

		const nested = await app.handle('/user', json({ user: { name: 1 } }))
		const root = await app.handle('/user', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify('not an object')
		})
		const empty = await app.handle('/empty', json({ '': 'bad' }))

		expect(await nested.json()).toEqual(['user.name'])
		expect(await root.json()).toEqual(['root'])
		expect(await empty.json()).toEqual([''])
	})

	// TypeBox >= 1.3.35 escapes keys in `instancePath` (RFC 6901: the key
	// `a~1b` arrives as '/a~01b', `a/b` as '/a~1b'). The path and the custom
	// error lookup must use the key itself: undecoded, `a~1b` reads back as
	// `a~01b` and `a/b` misses its own `error`. Older TypeBox passes keys raw,
	// where '/a/b' cannot be told apart from a nested `b`, so this only holds
	// on an escaping version
	it.skipIf(!Bun.semver.satisfies(typeboxPackage.version, '>=1.3.35'))(
		'ValidationError decodes escaped TypeBox keys',
		async () => {
			const app = new Elysia()
				.onError(({ error }) => {
					if (error instanceof ValidationError)
						return {
							message: error.message,
							paths: error.all.map((i) => i.path)
						}
				})
				.post(
					'/tilde',
					{ body: t.Object({ 'a~1b': t.Number() }) },
					({ body }) => body
				)
				.post(
					'/slash',
					{
						body: t.Object({
							'a/b': t.Number({ error: 'slash error' })
						})
					},
					({ body }) => body
				)

			const [tilde, slash] = await Promise.all([
				app.handle('/tilde', json({ 'a~1b': 'bad' })),
				app.handle('/slash', json({ 'a/b': 'bad' }))
			])

			expect((await tilde.json()).paths).toEqual(['a~1b'])
			expect(await slash.json()).toEqual({
				message: 'slash error',
				paths: ['a/b']
			})
		}
	)

	it('inherits plugin', async () => {
		const plugin = new Elysia().onError('global', () => 'hi')

		const app = new Elysia().use(plugin).get('/', () => {
			throw new Error('')
		})

		const res = await app.handle('/').then((t) => t.text())
		expect(res).toBe('hi')
	})

	it('not inherits plugin on local', async () => {
		const plugin = new Elysia().onError(() => 'hi')

		const app = new Elysia().use(plugin).get('/', () => {
			throw new Error('')
		})

		const res = await app.handle('/').then((t) => t.text())
		expect(res).not.toBe('hi')
	})

	it('custom 500', async () => {
		const app = new Elysia()
			.onError(({ error }) => {
				if (error instanceof InternalServerError) {
					return 'UwU'
				}
			})
			.get('/', () => {
				throw new InternalServerError()
			})

		const response = await app.handle('/')

		await expect(response.text()).resolves.toBe('UwU')
		expect(response.status).toBe(500)
	})

	it('defaults set.status = 200 in an error handler to HTTP 500', async () => {
		const app = new Elysia()
			.onError(({ set }) => {
				set.status = 200

				return 'recovered?'
			})
			.get('/', () => {
				throw new Error('boom')
			})

		const response = await app.handle('/')

		await expect(response.text()).resolves.toBe('recovered?')
		expect(response.status).toBe(500)
	})

	it('respects an explicit status() recovery from an error handler', async () => {
		const app = new Elysia()
			.onError(({ status }) => status(200, 'recovered'))
			.get('/', () => {
				throw new Error('boom')
			})

		const response = await app.handle('/')

		await expect(response.text()).resolves.toBe('recovered')
		expect(response.status).toBe(200)
	})

	it('maps a numeric status code with a response value', async () => {
		const app = new Elysia().get('/', ({ status }) =>
			status(418, 'I am a teapot')
		)

		const response = await app.handle('/')

		expect(response.status).toBe(418)
	})

	it('maps a named status code with a response value', async () => {
		const app = new Elysia().get('/', ({ status }) =>
			status("I'm a teapot", 'I am a teapot')
		)

		const response = await app.handle('/')

		expect(response.status).toBe(418)
	})

	it('uses the default body for a numeric status code', async () => {
		const app = new Elysia().get('/', ({ status }) => status(418))

		const response = await app.handle('/')

		expect(response.status).toBe(418)
		await expect(response.text()).resolves.toBe("I'm a teapot")
	})

	it('uses the default body for a named status code', async () => {
		const app = new Elysia().get('/', ({ status }) =>
			status("I'm a teapot")
		)

		const response = await app.handle('/')

		expect(response.status).toBe(418)
		await expect(response.text()).resolves.toBe("I'm a teapot")
	})

	it('handle error in order', async () => {
		let order = <string[]>[]

		const app = new Elysia()
			.onError(() => {
				order.push('A')
			})
			.onError(() => {
				order.push('B')
			})
			.get('/', () => {
				throw new Error('A')
			})

		await app.handle('/')

		expect(order).toEqual(['A', 'B'])
	})

	it("runs a plugin's own error handler before an outer one declared after .use()", async () => {
		const order = <string[]>[]

		const plugin = new Elysia()
			.onError(() => {
				order.push('plugin')

				return 'plugin'
			})
			.get('/sub', () => {
				throw new Error('boom')
			})

		const app = new Elysia()
			.use(plugin)
			.onError(() => {
				order.push('outer')

				return 'outer'
			})
			.get('/main', () => {
				throw new Error('boom')
			})

		const sub = await app.handle('/sub').then((x) => x.text())

		expect(sub).toBe('plugin')
		expect(order).toEqual(['plugin'])
	})

	it('runs a global plugin error hook on plugin and parent routes', async () => {
		const called = <string[]>[]

		const plugin = new Elysia()
			.onError('global', ({ path }) => {
				called.push(path)

				return {}
			})
			.get('/inner', () => {
				throw new Error('A')
			})

		const app = new Elysia().use(plugin).get('/outer', () => {
			throw new Error('A')
		})

		await Promise.all([app.handle('/inner'), app.handle('/outer')])

		expect(called).toEqual(['/inner', '/outer'])
	})

	it('runs a local plugin error hook only on plugin routes', async () => {
		const called = <string[]>[]

		const plugin = new Elysia()
			.onError('local', ({ path }) => {
				called.push(path)

				return {}
			})
			.get('/inner', () => {
				throw new Error('A')
			})

		const app = new Elysia().use(plugin).get('/outer', () => {
			throw new Error('A')
		})

		await Promise.all([app.handle('/inner'), app.handle('/outer')])

		expect(called).toEqual(['/inner'])
	})

	it('handle custom error thrown in onRequest', async () => {
		class SomeCustomError extends Error {
			asJSON() {
				return JSON.stringify({
					somePretty: 'json'
				})
			}
		}

		const app = new Elysia()
			.onError(({ error }) => {
				if (error instanceof SomeCustomError) return error.asJSON()
			})
			.onRequest(() => {
				throw new SomeCustomError()
			})
			.get('/', () => '')

		const body = await app
			.handle(new Request('https://localhost/'))
			.then((x) => x.json())

		expect(body).toEqual({
			somePretty: 'json'
		})
	})

	// #2037: a hook that returns an error means the same as one that throws it,
	// on every lane the dispatcher has for onRequest
	describe('error returned from onRequest', () => {
		class Limited extends HTTPError.id('LIMITED', 429) {
			readonly headers = { 'retry-after': '5' }
		}

		class Banned {
			reason = 'spam'
		}

		const lanes = {
			sync: (app: any, value: () => unknown) =>
				app.onRequest(() => value() as any),
			async: (app: any, value: () => unknown) =>
				app.onRequest(async () => value() as any),
			traced: (app: any, value: () => unknown) =>
				app
					.use(trace())
					.trace(({ onRequest }) => onRequest(() => {}))
					.onRequest(() => value() as any),
			plugin: (app: any, value: () => unknown) =>
				app.use(new Elysia().onRequest(() => value() as any))
		}

		for (const [lane, register] of Object.entries(lanes)) {
			it(`answers with the error's own response (${lane})`, async () => {
				const seen: unknown[] = []
				const app = register(
					new Elysia().onError(({ error }) => {
						seen.push(error)
					}),
					() => new Limited()
				).get('/', () => 'ok')

				for (const path of ['/', '/missing']) {
					const response = await app.handle(path)

					expect(response.status).toBe(429)
					expect(response.headers.get('retry-after')).toBe('5')
				}

				expect(seen).toHaveLength(2)
				expect(seen[0]).toBeInstanceOf(Limited)
			})

			it(`reaches the handler of a registered class (${lane})`, async () => {
				const app = register(
					new Elysia().onError(Banned, ({ set }) => {
						set.status = 403
						return 'banned'
					}),
					() => new Banned()
				).get('/', () => 'ok')

				const response = await app.handle('/')

				expect(response.status).toBe(403)
				expect(await response.text()).toBe('banned')
			})
		}

		it('fails the request phase of a trace, as a thrown one does', async () => {
			const reported: Record<string, unknown> = {}

			for (const mode of ['returned', 'thrown']) {
				const app = new Elysia()
					.use(trace())
					.trace(({ onRequest }) =>
						onRequest(({ onStop }) =>
							onStop(({ error }) => {
								reported[mode] = error
							})
						)
					)
					.onRequest(() => {
						const error = new Limited()
						if (mode === 'thrown') throw error

						return error as any
					})
					.get('/', () => 'ok')

				await app.handle('/')
			}

			expect(reported.thrown).toBeInstanceOf(Limited)
			expect(reported.returned).toBeInstanceOf(Limited)
		})

		it('answers an aborted request the same with and without a trace', async () => {
			const answer = async (traced: boolean) => {
				let handled = 0
				const controller = new AbortController()

				const app = new Elysia().onError(() => {
					handled++
				})
				if (traced)
					app.use(trace()).trace(({ onRequest }) =>
						onRequest(() => {})
					)

				app.onRequest(async () => {
					controller.abort()
					await Bun.sleep(1)

					return new Limited() as any
				}).get('/', () => 'ok')

				const response = await app.handle(
					new Request('http://localhost/', {
						signal: controller.signal
					})
				)

				return { status: response.status, handled }
			}

			expect(await answer(true)).toEqual(await answer(false))
		})
	})

	it('handles an invalid cookie signature when its value is read', async () => {
		const app = new Elysia({
			cookie: { secrets: 'secrets', sign: ['session'] }
		})
			.onError(({ error }) => {
				if (error instanceof InvalidCookie)
					return 'Where is the signature?'
			})
			.get('/', ({ cookie: { session } }) => session.value)

		const root = await app.handle(
			new Request('http://localhost/', {
				headers: {
					Cookie: 'session=1234'
				}
			})
		)

		await expect(root.text()).resolves.toBe('Where is the signature?')
		expect(root.status).toBe(400)
	})

	it("don't duplicate error from plugin", async () => {
		let i = 0

		const plugin = new Elysia()
			.onError(() => {
				i++
			})
			.get('/', ({ status }) => {
				throw status(401)
			})

		const app = new Elysia().use(plugin)

		const response = await app.handle('/')
		expect(response.status).toBe(401)
		await expect(response.text()).resolves.toBe('Unauthorized')
		expect(i).toBe(1)
	})

	it('404 should parse query if infer', async () => {
		const app = new Elysia().onError(({ query }) => query)

		const response = await app.handle(
			new Request('http://localhost?hello=world')
		)

		expect(response.status).toBe(404)
		await expect(response.json()).resolves.toEqual({ hello: 'world' })
	})

	it('handle inline custom error message', async () => {
		const app = new Elysia().post(
			'/',
			{
				body: t.Object({
					x: t.Number({
						error: 'x must be a number'
					})
				})
			},
			() => 'Hello World!'
		)

		const response = await app.handle(
			new Request('http://localhost', {
				method: 'POST',
				body: JSON.stringify({ x: 'hi!' }),
				headers: {
					'Content-Type': 'application/json'
				}
			})
		)

		expect(response.status).toBe(422)

		const value = await response.text()
		expect(value).toBe('x must be a number')
	})

	it('handle inline custom error message with validationDetail', async () => {
		const app = new Elysia().post(
			'/',
			{
				body: t.Object({
					x: t.Number({
						error: validationDetail('x must be a number')
					})
				})
			},
			() => 'Hello World!'
		)

		const response = await app.handle(
			new Request('http://localhost', {
				method: 'POST',
				body: JSON.stringify({ x: 'hi!' }),
				headers: {
					'Content-Type': 'application/json'
				}
			})
		)

		expect(response.status).toBe(422)

		const value = (await response.json()) as Record<string, unknown>
		expect(value.type).toBe('validation')
		expect(value.message).toBe('x must be a number')
	})

	it('handle custom error message globally', async () => {
		const app = new Elysia()
			.onError(({ error }) => {
				if (error instanceof ValidationError)
					return error.detail(error.message)
			})
			.post(
				'/',
				{
					body: t.Object({
						x: t.Number({
							error: 'x must be a number'
						})
					})
				},
				() => 'Hello World!'
			)

		const response = await app.handle(
			new Request('http://localhost', {
				method: 'POST',
				body: JSON.stringify({ x: 'hi!' }),
				headers: {
					'Content-Type': 'application/json'
				}
			})
		)

		expect(response.status).toBe(422)

		const value = (await response.json()) as Record<string, unknown>
		expect(value.type).toBe('validation')
		expect(value.message).toBe('x must be a number')
	})

	it('ValidationError.detail only handle custom error', async () => {
		const app = new Elysia()
			.onError(({ error }) => {
				if (error instanceof ValidationError)
					return error.detail(error.message)
			})
			.post(
				'/',
				{
					body: t.Object({
						x: t.Number()
					})
				},
				() => 'Hello World!'
			)

		const response = await app.handle(
			new Request('http://localhost', {
				method: 'POST',
				body: JSON.stringify({ x: 'hi!' }),
				headers: {
					'Content-Type': 'application/json'
				}
			})
		)

		expect(response.status).toBe(422)

		const value = (await response.json()) as Record<string, unknown>
		expect(value.type).toBe('validation')
		expect(value.message).not.toStartWith('{')
	})

	it('ValidationError.all works with Zod validators', async () => {
		const app = new Elysia()
			.onError(({ error }) => {
				if (error instanceof ValidationError) {
					const errors = error.all

					return {
						message: 'Validation failed',
						errors: errors
					}
				}
			})
			.post(
				'/login',
				{
					body: z.object({
						username: z.string(),
						password: z.string()
					})
				},
				({ body }) => body
			)

		const res = await app.handle('/login', json({}))
		const data = (await res.json()) as any

		expect(data).toHaveProperty('message', 'Validation failed')
		expect(data).toHaveProperty('errors')
		expect(data.errors).toBeArray()
		expect(data.errors.length).toBeGreaterThan(0)
		expect(res.status).toBe(422)
	})

	it('ValidationError.all provides error details with Zod validators', async () => {
		const app = new Elysia()
			.onError(({ error }) => {
				if (error instanceof ValidationError) {
					const errors = error.all

					return {
						message: 'Validation failed',
						errors: errors.map((e: any) => ({
							path: e.path,
							message: e.message
						}))
					}
				}
			})
			.post(
				'/user',
				{
					body: z.object({
						name: z.string().min(3),
						email: z.string(),
						age: z.number().min(18)
					})
				},
				({ body }) => body
			)

		const res = await app.handle(
			'/user',
			json({
				name: 'ab',
				email: 'invalid',
				age: 10
			})
		)
		const data = (await res.json()) as any

		expect(data).toHaveProperty('message', 'Validation failed')
		expect(data).toHaveProperty('errors')
		expect(data.errors).toBeArray()
		expect(data.errors.length).toBeGreaterThan(0)

		for (const error of data.errors) {
			expect(error).toHaveProperty('path')
			expect(error).toHaveProperty('message')
		}

		expect(res.status).toBe(422)
	})
})

describe('Lazy validation error enumeration', () => {
	it('never enumerates errors when the error hook returns a constant', async () => {
		const spy = spyOn(TypeBoxValidator.prototype, 'Errors')

		try {
			const app = new Elysia()
				.onError(() => 'expected a number')
				.post(
					'/',
					{
						body: t.Object({
							x: t.Number()
						})
					},
					({ body }) => body
				)

			const res = await app.handle('/', json({ x: 'not a number' }))

			expect(res.status).toBe(422)
			await expect(res.text()).resolves.toBe('expected a number')
			expect(spy).not.toHaveBeenCalled()
		} finally {
			spy.mockRestore()
		}
	})

	it('enumerates errors exactly once for the default 422 payload', async () => {
		const spy = spyOn(TypeBoxValidator.prototype, 'Errors')

		try {
			const app = new Elysia().post(
				'/',
				{
					body: t.Object({
						x: t.Number()
					})
				},
				({ body }) => body
			)

			const res = await app.handle('/', json({ x: 'not a number' }))
			const data = (await res.json()) as any

			expect(res.status).toBe(422)
			expect(spy).toHaveBeenCalledTimes(1)
			expect(data.errors).toBeArray()
			expect(data.errors.length).toBeGreaterThan(0)
			expect(data.found).toEqual({ x: 'not a number' })
		} finally {
			spy.mockRestore()
		}
	})

	it('exposes the same shape through the lazy form as the eager form', () => {
		const errors = [
			{
				instancePath: '/x',
				message: 'must be number'
			}
		]
		let calls = 0

		const lazy = new ValidationError('body', { x: 'a' }, () => {
			calls++
			return errors
		})

		expect(calls).toBe(0)

		const eager = new ValidationError('body', { x: 'a' }, errors)

		expect(lazy.message).toBe(eager.message)
		expect(lazy.errors).toEqual(eager.errors)
		expect(lazy.customError).toBe(eager.customError)
		expect(calls).toBe(1)

		expect({ ...lazy }.errors).toEqual(errors)
		expect(JSON.parse(JSON.stringify(lazy)).errors).toEqual(
			JSON.parse(JSON.stringify(eager)).errors
		)
		expect(Object.keys(lazy)).toContain('errors')
	})

	// the error path checks this brand instead of `instanceof`, so a bundle
	// that never validates can drop the class. It must not serialize
	it('brands a validation error on the prototype only', () => {
		const error = new ValidationError('body', { x: 'a' }, [])

		expect(error['~verr']).toBe(true)
		expect(Object.getOwnPropertyDescriptor(error, '~verr')).toBeUndefined()
		expect(JSON.parse(JSON.stringify(error))).not.toHaveProperty('~verr')

		// `message` stays a non-enumerable accessor a handler can overwrite
		expect(Object.keys(error)).not.toContain('message')
		error.message = 'custom'
		expect(error.message).toBe('custom')
		expect(Object.keys(error)).not.toContain('message')
	})

	// a second installed copy's ValidationError fails `instanceof` but
	// carries the brand, its `type` ('body', ...) is a slot, not a problem type
	it('reads a validation error by its brand, not its class', () => {
		const foreign = Object.assign(
			Object.create({
				get '~verr'() {
					return true
				}
			}),
			{ type: 'body' }
		)

		expect(claimsProblemType(foreign, 'body')).toBe(false)
		expect(
			claimsProblemType(new ValidationError('body', 1, []), 'body')
		).toBe(false)
		expect(
			claimsProblemType(Object.assign(new Error(), { type: 'x' }), 'x')
		).toBe(true)
	})

	it('defers schema error callbacks until the error is read', async () => {
		let called = 0
		const schema = t.Object({
			x: t.Number({
				error() {
					called++
					return 'custom x'
				}
			})
		})

		const silent = new Elysia()
			.onError(() => 'constant')
			.post('/', { body: schema }, ({ body }) => body)

		await silent.handle('/', json({ x: 'a' }))
		expect(called).toBe(0)

		const reading = new Elysia().post(
			'/',
			{
				body: schema
			},
			({ body }) => body
		)
		const res = await reading.handle('/', json({ x: 'a' }))

		expect(called).toBe(1)
		expect(res.status).toBe(422)
		await expect(res.text()).resolves.toBe('custom x')
	})
})

describe('Validation error payload echo limits', () => {
	const bigItems = Array.from({ length: 1024 }, (_, i) => `item-${i}`)

	it('echoes small bodies verbatim', async () => {
		const app = new Elysia().post(
			'/',
			{
				body: t.Object({
					x: t.Number()
				})
			},
			({ body }) => body
		)

		const res = await app.handle('/', json({ x: 'a' }))
		const data = (await res.json()) as any

		expect(res.status).toBe(422)
		expect(data.found).toEqual({ x: 'a' })
	})

	it('scopes the echo of a large body to the failing sub-value', async () => {
		const app = new Elysia().post(
			'/',
			{
				body: t.Object({
					id: t.Number(),
					items: t.Array(t.String())
				})
			},
			({ body }) => body
		)

		const res = await app.handle(
			'/',
			json({ id: 'not a number', items: bigItems })
		)
		const data = (await res.json()) as any

		expect(res.status).toBe(422)
		expect(data.found).toBe('not a number')
	})

	it('replaces the echo with a marker when the failing sub-value is also large', async () => {
		const app = new Elysia().post(
			'/',
			{
				body: t.Object({
					items: t.String()
				})
			},
			({ body }) => body
		)

		const res = await app.handle('/', json({ items: bigItems }))
		const text = await res.text()
		const data = JSON.parse(text) as any

		expect(res.status).toBe(422)
		expect(data.found).toContain('echo limit')
		expect(text.length).toBeLessThan(8192)
	})

	it('keeps the full value on the error object for user handlers', () => {
		const big = { id: 'bad', blob: 'x'.repeat(8192) }
		const err = new ValidationError('body', big, [
			{ instancePath: '/id', message: 'must be number' }
		])

		expect((err.payload as any).found).toBe('bad')
		expect(err.value).toBe(big)
		expect(err.all[0].value).toBe(big)
	})

	it('resolves the failing sub-value from a Standard Schema path array', () => {
		const big = { id: 'bad', blob: 'x'.repeat(8192) }
		const err = new ValidationError('body', big, [
			{ path: ['id'], message: 'expected number' }
		])

		expect((err.payload as any).found).toBe('bad')
	})

	// `value` is attached to every issue, so serializing `error.all` — a
	// documented handler pattern — used to duplicate the whole body once per
	// issue, making the response grow with the square of the request. Reading
	// it still works (pinned above); only enumeration drops it, and the body
	// is still reported once as `payload.found`
	it('keeps the per-error value out of serialization', () => {
		const big = { id: 'bad', blob: 'x'.repeat(8192) }
		const err = new ValidationError('body', big, [
			{ instancePath: '/id', message: 'must be number' },
			{ instancePath: '/id', message: 'must be number' }
		])

		const serialized = JSON.stringify(err.all)

		expect(err.all[0].value).toBe(big)
		expect(serialized).not.toContain('xxxx')
		expect(serialized.length).toBeLessThan(256)
	})

	// TypeBox stops at 8 issues on its own, but Standard Schema validators
	// never had any bound at all. Capping where every producer's issues
	// collapse makes the limit Elysia's own, so one bad element per array
	// entry can no longer turn a small request into a huge response. What is
	// pinned is that the list is constant in the size of the request
	it('caps the number of enumerated errors regardless of the producer', () => {
		const err = new ValidationError(
			'body',
			{ id: 'bad' },
			Array.from({ length: ERROR_LIMIT * 100 }, () => ({
				instancePath: '/id',
				message: 'must be number'
			}))
		)

		expect(err.errors).toHaveLength(ERROR_LIMIT)
		expect(err.all).toHaveLength(ERROR_LIMIT)
		expect((err.payload as any).errors.length).toBeLessThanOrEqual(
			ERROR_LIMIT
		)
	})

	// The cap is 64 rather than 8 because a truncated list answers a lookup
	// wrongly instead of loudly: a 20 field form reports 20 issues, and at 8
	// `error.all.find(...)` for a later field returns `undefined` as though
	// it had validated. The cap only binds Standard Schema — TypeBox stops at
	// 8 issues on its own, so the case has to be written against zod to be
	// about Elysia's bound at all
	it('enumerates every issue of a realistic form', async () => {
		const fields = Array.from({ length: 20 }, (_, i) => 'field' + i)

		let captured: ValidationError | undefined

		const app = new Elysia()
			.onError(({ error }) => {
				if (error instanceof ValidationError) captured = error
			})
			.post(
				'/',
				{
					body: z.object(
						Object.fromEntries(fields.map((f) => [f, z.string()]))
					)
				},
				({ body }) => body
			)

		await app.handle(
			'/',
			json(Object.fromEntries(fields.map((f) => [f, 1])))
		)

		expect(captured!.all).toHaveLength(fields.length)
		expect(captured!.all.find((e) => e.path === 'field12')).toBeDefined()
	})

	it('bounds the response of a Standard Schema validator reporting one error per element', async () => {
		const app = new Elysia().post(
			'/',
			{ body: z.object({ data: z.array(z.string()) }) },
			({ body }) => body
		)

		const size = async (n: number) => {
			const res = await app.handle('/', json({ data: Array(n).fill(0) }))

			expect(res.status).toBe(422)

			return (await res.text()).length
		}

		// Both bodies exceed the `found` echo limit, so the only thing left
		// that could still track `n` is the error list. Before the cap this
		// grew linearly at ~63x the body size — 2.5MB at n=20000
		const small = await size(5000)
		const large = await size(20000)

		expect(large).toBe(small)
		// flat in `n` is the property; the absolute bound just pins that
		// ERROR_LIMIT issues still cost ~12KB rather than an order more
		expect(large).toBeLessThan(12_288)
	})

	// Capping the *number* of issues does nothing about the size of one. A
	// TypeBox issue carries its own copy of the offending value —
	// `params.additionalProperties` lists every excess key — so a body too
	// large to echo still came back through the issue, routing around the
	// bound `found` respects instead of defeating it
	it('bounds the value-derived params of an issue', async () => {
		// normalize would strip the excess keys instead of reporting them
		const app = new Elysia({ normalize: false }).post(
			'/',
			{
				body: t.Object(
					{ x: t.Number() },
					{ additionalProperties: false }
				)
			},
			({ body }) => body
		)

		const body: Record<string, unknown> = { x: 1 }
		for (let i = 0; i < 4096; i++) body['k' + i] = 1

		const res = await app.handle('/', json(body))
		const text = await res.text()
		const data = JSON.parse(text) as any

		expect(res.status).toBe(422)
		expect(data.errors.length).toBeGreaterThan(0)

		// TypeBox < 1.3.24 reports one issue whose params list every excess
		// key; later versions report an issue per key. Either way the bound
		// holds: the key list is replaced, and the issue count is capped
		for (const error of data.errors)
			if (error.params?.additionalProperties !== undefined)
				expect(error.params.additionalProperties).toContain(
					'echo limit'
				)

		expect(text.length).toBeLessThan(8192)
	})

	// A Standard Schema issue is handed to us raw, so the leak is not under
	// `params` at all: zod reports the excess keys as its own `keys` member
	// *and* interpolates them into `message`, which `payload.detail` reads.
	// Bounding only `params` would leave the two backends with contradictory
	// limits, the same inconsistency the error count limit exists to remove
	it('bounds the value-derived members of a Standard Schema issue', async () => {
		const app = new Elysia().post(
			'/',
			{ body: z.strictObject({ x: z.number() }) },
			({ body }) => body
		)

		const body: Record<string, unknown> = { x: 1 }
		for (let i = 0; i < 4096; i++) body['k' + i] = 1

		const res = await app.handle('/', json(body))
		const text = await res.text()
		const data = JSON.parse(text) as any

		expect(res.status).toBe(422)
		expect(data.errors[0].code).toBe('unrecognized_keys')
		expect(data.errors[0].keys).toContain('echo limit')
		expect(data.detail).toContain('echo limit')
		expect(text.length).toBeLessThan(8192)
	})

	// The budget is shared across issues rather than spent per issue.
	// ERROR_LIMIT admits 64, so a per-issue 8192 would still admit ~512KB —
	// sixty-four times what the response already decided one echo of a
	// value is worth. Each issue below fits 8192 on its own and only the
	// shared budget stops the total
	it('shares one echo budget across every issue', () => {
		const keys = Array.from({ length: 512 }, (_, i) => 'key-' + i)

		const err = new ValidationError(
			'body',
			{},
			Array.from({ length: ERROR_LIMIT }, () => ({
				keyword: 'additionalProperties',
				schemaPath: '#',
				instancePath: '',
				params: { additionalProperties: keys },
				message: 'must not have additional properties'
			}))
		)

		expect(err.errors).toHaveLength(ERROR_LIMIT)
		// measured: 17KB sharing the budget, 331KB spending it per issue
		expect(JSON.stringify(err.payload).length).toBeLessThan(32_000)
	})

	// Narrowing is per member, so the schema-derived members a consumer
	// reads keep working when a sibling is the attacker-sized one, and
	// `params` stays a record instead of turning into a string
	it('keeps the schema-derived params members when narrowing', () => {
		const err = new ValidationError('body', {}, [
			{
				keyword: 'additionalProperties',
				schemaPath: '#',
				instancePath: '',
				params: {
					type: 'object',
					additionalProperties: Array.from(
						{ length: 4096 },
						(_, i) => 'key-' + i
					)
				},
				message: 'must not have additional properties'
			}
		])

		const { params } = (err.payload as any).errors[0]

		expect(params.type).toBe('object')
		expect(params.additionalProperties).toContain('echo limit')
		expect(err.all[0].params.type).toBe('object')
	})

	// An issue that fits is emitted untouched, object identity included —
	// the bound may not rewrite the ordinary case
	it('leaves an issue that fits the budget untouched', () => {
		const issue = {
			keyword: 'type',
			schemaPath: '#/properties/id',
			instancePath: '/id',
			params: { type: 'number' },
			message: 'must be number'
		}

		const err = new ValidationError('params', { id: 'a' }, [issue])

		expect(err.errors[0]).toBe(issue)
		expect((err.payload as any).errors[0].params).toBe(issue.params)
	})
})
