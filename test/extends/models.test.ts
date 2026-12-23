/* eslint-disable @typescript-eslint/no-unused-vars */
import { Elysia, t } from '../../src'
import { Validator } from '../../src/validator'

import { describe, expect, it } from 'bun:test'
import { post, json } from '../utils'

describe('Model', () => {
	it('add single', async () => {
		const app = new Elysia().model('string', t.String())

		expect(app['~ext']?.models).toContainKey('string')
	})

	it('add multiple', async () => {
		const app = new Elysia()
			.model('string', t.String())
			.model('number', t.Number())

		expect(app['~ext']?.models).toContainKeys(['string', 'number'])
	})

	it('add object', async () => {
		const app = new Elysia().model({
			string: t.String(),
			number: t.Number()
		})

		expect(app['~ext']?.models).toContainKeys(['string', 'number'])
	})

	it('remap object', async () => {
		const app = new Elysia()
			.model({
				string: t.String(),
				number: t.Number()
			})
			.model(({ number, ...rest }) => ({
				...rest,
				boolean: t.Boolean()
			}))

		expect(app['~ext']?.models).toContainKeys(['string', 'boolean'])
		expect(app['~ext']?.models).not.toContainKey('number')
	})

	it('inherits functional plugin', async () => {
		const plugin = () => (app: Elysia) => app.model('string', t.String())

		const app = new Elysia().use(plugin())

		expect(app['~ext']?.models).toContainKey('string')
	})

	it('inherits instance plugin', async () => {
		const plugin = new Elysia().model('string', t.String())
		const app = new Elysia().use(plugin)

		expect(app['~ext']?.models).toContainKey('string')
	})

	it('validate reference model', async () => {
		const app = new Elysia()
			.model({
				number: t.Number()
			})
			.post(
				'/',
				{
					response: 'number',
					body: t.Object({
						data: t.Number()
					})
				},
				({ body: { data } }) => data
			)
			.post(
				'/arr',
				{
					response: 'number',
					body: 'number'
				},
				({ body }) => body
			)

		const correct = await app.handle(
			new Request('http://localhost/', {
				method: 'POST',
				headers: {
					'content-type': 'application/json'
				},
				body: JSON.stringify({
					data: 1
				})
			})
		)

		expect(correct.status).toBe(200)

		const correctArr = await app.handle(
			new Request('http://localhost/arr', {
				method: 'POST',
				headers: {
					'content-type': 'application/json'
				},
				body: JSON.stringify(1)
			})
		)

		expect(correctArr.status).toBe(200)

		const wrong = await app.handle(
			new Request('http://localhost/', {
				method: 'POST',
				headers: {
					'content-type': 'application/json'
				},
				body: JSON.stringify({
					data: true
				})
			})
		)

		expect(wrong.status).toBe(422)

		const wrongArr = await app.handle(
			new Request('http://localhost/arr', {
				method: 'POST',
				headers: {
					'content-type': 'application/json'
				},
				body: JSON.stringify({
					data: true
				})
			})
		)

		expect(wrongArr.status).toBe(422)
	})

	it('remap', async () => {
		const app = new Elysia()
			.model('string', t.String())
			.model('number', t.Number())
			.model(({ number, ...rest }) => ({
				...rest,
				numba: number
			}))

		expect(app['~ext']?.models).toContainKeys(['string', 'numba'])
	})

	it('use reference model', async () => {
		const app = new Elysia()
			.model({
				string: t.Object({
					data: t.String()
				})
			})
			.post(
				'/',
				{
					body: 'string'
				},
				({ body }) => body
			)

		const error = await app.handle(post('/'))
		expect(error.status).toBe(422)

		const correct = await app.handle(
			'/',
			json({
				data: 'hi'
			})
		)
		expect(correct.status).toBe(200)
	})

	it('create default value with nested reference model', async () => {
		const app = new Elysia()
			.model({
				number: t.Numeric({ default: 0 }),
				optionalNumber: t.Optional(t.Ref('number'))
			})
			.post(
				'/',
				{
					body: t.Optional(t.Ref('number'))
				},
				({ body }) => body
			)

		const result = await app.handle(post('/')).then((x) => x.text())

		expect(result).toBe('0')
	})

	it('create default value with reference model', async () => {
		const app = new Elysia()
			.model({
				number: t.Number({ default: 0 }),
				optionalNumber: t.Optional(t.Ref('number'))
			})
			.post('/', { body: 'optionalNumber' }, ({ body }) => body)

		const result = await app.handle(post('/')).then((x) => x.text())

		expect(result).toBe('0')
	})

	it('use reference model with cookie', async () => {
		const app = new Elysia()
			.model({
				session: t.Cookie({ token: t.Numeric() }),
				optionalSession: t.Optional(t.Ref('session'))
			})
			.get('/', { cookie: 'optionalSession' }, () => 'Hello Elysia')

		const error = await app.handle(
			new Request('http://localhost/', {
				headers: {
					cookie: 'token=string'
				}
			})
		)
		expect(error.status).toBe(422)

		const correct = await app.handle(
			new Request('http://localhost/', {
				headers: {
					cookie: 'token=1'
				}
			})
		)
		expect(correct.status).toBe(200)
	})

	it('use reference model with response', async () => {
		const app = new Elysia()
			.model({
				res: t.String()
			})
			.get('/correct', { response: 'res' }, () => 'Hello Elysia')
			// @ts-expect-error
			.get('/error', { response: 'res' }, () => 1)

		const error = await app.handle('/error')
		expect(error.status).toBe(500)

		const correct = await app.handle('/correct')
		expect(correct.status).toBe(200)
	})

	it('use reference model with response per status', async () => {
		const app = new Elysia()
			.model({
				res: t.String()
			})
			.get(
				'/correct',
				{
					response: {
						200: 'res',
						400: 'res'
					}
				},
				() => 'Hello Elysia'
			)
			.get(
				'/400',
				{
					response: {
						200: 'res',
						400: 'res'
					}
				},
				({ status }) => status(400, 'ok')
			)
			.get(
				'/error',
				{
					response: {
						200: 'res',
						400: 'res'
					}
				},
				// @ts-expect-error
				({ status }) => status(400, 1)
			)

		const error = await app.handle('/error')
		expect(error.status).toBe(500)

		const correct = await app.handle('/correct')
		expect(correct.status).toBe(200)

		const correct400 = await app.handle('/400')
		expect(correct400.status).toBe(400)
	})

	it("coerce model when there's no reference", async () => {
		const app = new Elysia()
			.model({
				idParam: t.Object({
					id: t.Union([
						t.String({ format: 'uuid' }),
						t.Number({
							minimum: 1,
							maximum: Number.MAX_SAFE_INTEGER
						})
					])
				}),
				response200: t.Object({
					message: t.String(),
					content: t.Array(
						t.Object({
							id: t.Union([t.String(), t.Number()])
						})
					)
				})
			})
			.get(
				'/:id',
				{
					params: 'idParam',
					response: 'response200'
				},
				({ params: { id } }) => ({
					message: 'ok',
					content: [{ id }]
				})
			)

		const value = await app
			.handle(new Request('http://localhost/3'))
			.then((x) => x.json())

		expect(value).toEqual({ message: 'ok', content: [{ id: 3 }] })
	})

	it('exposes registered models via the .models getter', () => {
		const app = new Elysia()
			.model('string', t.String())
			.model('number', t.Number())

		expect(Object.keys(app.models)).toEqual(['string', 'number'])
	})

	// as 1.x: `.model('m', schema)` replaces an existing model while the
	// object form keeps the first; plugin absorption is a separate rule and
	// still overwrites. Both forms stamp `$id`, which OpenAPI references
	for (const form of ['string', 'object'] as const)
		it(`${form}-form redeclaration ${form === 'string' ? 'replaces' : 'keeps'} the model and sets $id`, async () => {
			// distinct shapes: snapshots are interned, so a plain t.String() may
			// carry the $id of an earlier test's model
			const first = t.String({ description: `${form} first` })
			const second = t.Number({ description: `${form} second` })
			// `any`: the two forms infer different app types
			const registered: any =
				form === 'string'
					? new Elysia().model('m', first).model('m', second)
					: new Elysia().model({ m: first }).model({ m: second })
			const app = registered.post(
				'/',
				{ body: 'm' },
				({ body }: { body: unknown }) => typeof body
			)

			expect(app.models.m.$id).toBe('m')

			const [kept, rejected] = form === 'string' ? [1, 's'] : ['s', 1]

			const ok = await app.handle(post('/', kept))
			expect(ok.status).toBe(200)
			expect(await ok.text()).toBe(typeof kept)

			expect((await app.handle(post('/', rejected))).status).toBe(422)
		})

	// TypeBox leaves these three names out of a module, so a route naming one
	// validated against `Object` or `Object.prototype` and accepted any body
	// and any response. A skipped check must be loud, at registration
	for (const name of ['constructor', 'prototype', '__proto__'])
		describe(`a model named ${name}`, () => {
			const schema = t.Object({ a: t.Number() })
			const message = `"${name}" can't be used as a model name`

			it('throws in the string form', () => {
				expect(() => new Elysia().model(name, schema)).toThrow(message)
			})

			it('throws in the object form', () => {
				expect(() => new Elysia().model({ [name]: schema })).toThrow(
					message
				)
			})

			it('throws in the mapper form', () => {
				expect(() =>
					new Elysia().model(() => ({ [name]: schema }))
				).toThrow(message)
			})
		})

	it('still validates a model named after another Object.prototype member', async () => {
		const app = new Elysia()
			.model('toString', t.Object({ a: t.Number() }))
			.post('/', { body: 'toString' }, ({ body }) => body)

		expect((await app.handle(post('/', { a: 1 }))).status).toBe(200)
		expect((await app.handle(post('/', { a: 'x' }))).status).toBe(422)
	})
})
