import { describe, expect, it } from 'bun:test'

import { Elysia, t } from '../../src'
import { req } from '../utils'

// `const` and `enum` pin a value a route may rely on, like a tenant or a
// confirm flag. A value in query, params and headers arrives as a string and
// is coerced, and the coerced branch has to enforce what the schema declares
describe.each([{ aot: true }, { aot: false }])(
	'Coerced const and enum, aot: $aot',
	({ aot }) => {
		const cases = [
			['Number const', t.Number({ const: 1 }), '1', '9999'],
			['Number enum', t.Number({ enum: [1, 2] }), '2', '9999'],
			['Numeric const', t.Numeric({ const: 1 }), '1', '9999'],
			['Numeric enum', t.Numeric({ enum: [1, 2] }), '2', '9999'],
			['Integer const', t.Integer({ const: 1 }), '1', '9999'],
			['Integer enum', t.Integer({ enum: [1, 2] }), '2', '9999'],
			['Boolean const', t.Boolean({ const: true }), 'true', 'false'],
			['Boolean enum', t.Boolean({ enum: [true] }), 'true', 'false']
		] as const

		const status = async (
			app: Elysia<any, any, any, any, any, any, any>,
			request: Request
		) => app.handle(request).then((x) => x.status)

		it.each(cases)('%s in query', async (_, schema, allowed, denied) => {
			const app = new Elysia({ aot }).get('/', ({ query }) => query, {
				query: t.Object({ value: schema })
			})

			expect(await status(app, req(`/?value=${allowed}`))).toBe(200)
			expect(await status(app, req(`/?value=${denied}`))).toBe(422)
		})

		it.each(cases)('%s in params', async (_, schema, allowed, denied) => {
			const app = new Elysia({ aot }).get(
				'/:value',
				({ params }) => params,
				{ params: t.Object({ value: schema }) }
			)

			expect(await status(app, req(`/${allowed}`))).toBe(200)
			expect(await status(app, req(`/${denied}`))).toBe(422)
		})

		it.each(cases)('%s in headers', async (_, schema, allowed, denied) => {
			const app = new Elysia({ aot }).get('/', ({ headers }) => headers, {
				headers: t.Object({ value: schema })
			})

			expect(
				await status(app, req('/', { headers: { value: allowed } }))
			).toBe(200)
			expect(
				await status(app, req('/', { headers: { value: denied } }))
			).toBe(422)
		})

		it('hand the handler the coerced value', async () => {
			const app = new Elysia({ aot }).get('/', ({ query }) => query, {
				query: t.Object({
					tenant: t.Number({ const: 1 }),
					confirm: t.Boolean({ const: true })
				})
			})

			const response = await app.handle(req('/?tenant=1&confirm=true'))

			expect(await response.json()).toEqual({ tenant: 1, confirm: true })
		})

		it('enforce a range next to an enum', async () => {
			const app = new Elysia({ aot }).get('/', ({ query }) => query, {
				query: t.Object({
					value: t.Number({ enum: [1, 2, 30], maximum: 10 })
				})
			})

			expect(await status(app, req('/?value=2'))).toBe(200)
			expect(await status(app, req('/?value=30'))).toBe(422)
			expect(await status(app, req('/?value=3'))).toBe(422)
		})

		it('answer with a validation error', async () => {
			const app = new Elysia({ aot }).get('/', ({ query }) => query, {
				query: t.Object({ value: t.Number({ const: 1 }) })
			})

			const response = await app.handle(req('/?value=9999'))

			expect(response.status).toBe(422)
			expect(await response.json()).toMatchObject({
				type: 'validation',
				message: 'Expected 1'
			})
		})
	}
)

// Dynamic mode checked a header schema without decoding it: a header stayed a
// string and a constraint the coerced branch enforces was skipped
describe('Dynamic mode headers', () => {
	it('coerce and validate like the default mode', async () => {
		const [compiled, dynamic] = await Promise.all(
			[true, false].map(async (aot) => {
				const app = new Elysia({ aot }).get(
					'/',
					({ headers }) => typeof headers.value,
					{ headers: t.Object({ value: t.Number({ maximum: 5 }) }) }
				)

				const [allowed, denied] = await Promise.all(
					['3', '9'].map((value) =>
						app.handle(req('/', { headers: { value } }))
					)
				)

				return [await allowed.text(), denied.status]
			})
		)

		expect(compiled).toEqual(['number', 422])
		expect(dynamic).toEqual(compiled)
	})
})
