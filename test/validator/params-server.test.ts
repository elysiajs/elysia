import { afterAll, describe, expect, it } from 'bun:test'

import { Elysia, t } from '../../src'

// On a Bun server params are Bun's own `request.params`, an object that
// doesn't allow a property to be redefined. `app.handle` never sees it, so
// these go through a real server: a params schema that carries a default,
// as every coerced `t.Number()` does, answered 500 for every request
describe.each([{ aot: true }, { aot: false }])(
	'Params schema on a server, aot: $aot',
	({ aot }) => {
		const app = new Elysia({ aot })
			.get('/number/:value', ({ params }) => params, {
				params: t.Object({ value: t.Number() })
			})
			.get('/boolean/:value', ({ params }) => params, {
				params: t.Object({ value: t.Boolean() })
			})
			.get('/const/:value', ({ params }) => params, {
				params: t.Object({ value: t.Number({ const: 1 }) })
			})
			.get('/optional/:value/:name?', ({ params }) => params, {
				params: t.Object({
					value: t.Number(),
					name: t.Optional(t.String({ default: 'fallback' }))
				})
			})
			.listen(0)

		afterAll(() => app.stop(true))

		const get = async (path: string) => {
			const response = await fetch(
				`http://localhost:${app.server!.port}${path}`
			)

			return [response.status, await response.json()] as const
		}

		it('coerce a number', async () => {
			expect(await get('/number/1')).toEqual([200, { value: 1 }])
		})

		it('coerce a boolean', async () => {
			expect(await get('/boolean/true')).toEqual([200, { value: true }])
		})

		it('reject an invalid value', async () => {
			const [status] = await get('/number/a')

			expect(status).toBe(422)
		})

		it('enforce const', async () => {
			expect(await get('/const/1')).toEqual([200, { value: 1 }])
			expect((await get('/const/9999'))[0]).toBe(422)
		})

		it('apply a default to a missing optional param', async () => {
			expect(await get('/optional/1')).toEqual([
				200,
				{ value: 1, name: 'fallback' }
			])
		})

		it('keep a given optional param', async () => {
			expect(await get('/optional/1/given')).toEqual([
				200,
				{ value: 1, name: 'given' }
			])
		})
	}
)
