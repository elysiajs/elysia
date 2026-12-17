import Elysia, { t } from '../../src'
import { describe, expect, it } from 'bun:test'
import { Value } from '@sinclair/typebox/value'
import { post, req } from '../utils'

describe('TypeSystem - UnionEnum', () => {
	it('Allows readonly', () => {
		const readonlyArray = ['some', 'data'] as const
		expect(Value.Check(t.UnionEnum(readonlyArray), 'some')).toBe(true)
	})

	it('Check', () => {
		const schema = t.UnionEnum(['some', 'data'])

		expect(Value.Check(schema, 'some')).toBe(true)
		expect(Value.Check(schema, 'data')).toBe(true)

		expect(Value.Check(schema, { deep: 2 })).toBe(false)
		expect(Value.Check(schema, 'yay')).toBe(false)
		expect(Value.Check(schema, 42)).toBe(false)
		expect(Value.Check(schema, {})).toBe(false)
		expect(Value.Check(schema, undefined)).toBe(false)
	})

	it('JSON schema', () => {
		expect(t.UnionEnum(['some', 'data'])).toMatchObject({
			type: 'string',
			enum: ['some', 'data']
		})
		expect(t.UnionEnum(['some', 1]).type).toBeUndefined()
		expect(t.UnionEnum([2, 1])).toMatchObject({
			type: 'number',
			enum: [2, 1]
		})
	})

	it('Integrate', async () => {
		const app = new Elysia().post('/', ({ body }) => body, {
			body: t.Object({
				value: t.UnionEnum(['some', 1])
			})
		})
		const res1 = await app.handle(post('/', { value: 1 }))
		expect(res1.status).toBe(200)

		const res2 = await app.handle(post('/', { value: 'some' }))
		expect(res2.status).toBe(200)

		const res3 = await app.handle(post('/', { value: 'data' }))
		expect(res3.status).toBe(422)
	})

	it('does not fill a missing value with the first member', async () => {
		const app = new Elysia()
			.get('/optional', ({ query }) => query, {
				query: t.Object({ v: t.Optional(t.UnionEnum(['a', 'b'])) })
			})
			.get('/required', ({ query }) => query, {
				query: t.Object({ v: t.UnionEnum(['a', 'b']) })
			})
			.get('/default', ({ query }) => query, {
				query: t.Object({
					v: t.Optional(t.UnionEnum(['a', 'b'], { default: 'b' }))
				})
			})

		const [optional, required, withDefault] = await Promise.all(
			['/optional', '/required', '/default'].map((path) =>
				app.handle(req(path))
			)
		)

		expect(await optional.json()).toEqual({})
		expect(required.status).toBe(422)
		expect(await withDefault.json()).toEqual({ v: 'b' })
	})
})
