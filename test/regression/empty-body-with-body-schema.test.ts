import { describe, expect, it } from 'bun:test'
import { Elysia, t } from '../../src'

describe('absent body with a body schema', () => {
	it.each([
		['application/json', 200, '{}'],
		['application/problem+json', 200, '{}']
	] as const)(
		'lets an optional object pass on an empty %s body',
		async (contentType, status, text) => {
			const app = new Elysia().post(
				'/optional-obj',
				{ body: t.Optional(t.Object({ a: t.String() })) },
				({ body }) => body ?? 'undefined'
			)

			const res = await app.handle(
				new Request('http://localhost/optional-obj', {
					method: 'POST',
					headers: { 'content-type': contentType },
					body: null
				})
			)

			expect(res.status).toBe(status)
			expect(await res.text()).toBe(text)
		}
	)

	it('lets a MaybeEmpty schema receive undefined on an empty JSON body', async () => {
		const app = new Elysia().post(
			'/maybe-empty',
			{ body: t.MaybeEmpty(t.Object({ a: t.String() })) },
			({ body }) => body ?? 'undefined'
		)

		const res = await app.handle(
			new Request('http://localhost/maybe-empty', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: null
			})
		)

		expect(res.status).toBe(200)
		expect(await res.text()).toBe('undefined')
	})

	it('lets a required object reach validation on an empty JSON body', async () => {
		const app = new Elysia().post(
			'/required-obj',
			{ body: t.Object({ a: t.String() }) },
			({ body }) => body
		)

		const res = await app.handle(
			new Request('http://localhost/required-obj', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: null
			})
		)

		expect(res.status).toBe(422)
	})

	it('lets an optional file schema pass on an empty multipart body', async () => {
		const app = new Elysia().post(
			'/optional-file',
			{ body: t.Optional(t.Object({ file: t.File() })) },
			({ body }) => body ?? 'undefined'
		)

		const res = await app.handle(
			new Request('http://localhost/optional-file', {
				method: 'POST',
				headers: { 'content-type': 'multipart/form-data' },
				body: null
			})
		)

		expect(res.status).toBe(200)
		expect(await res.text()).toBe('{}')
	})

	it('still parses a JSON body when one is sent', async () => {
		const app = new Elysia().post(
			'/optional-obj',
			{ body: t.Optional(t.Object({ a: t.String() })) },
			({ body }) => body ?? 'undefined'
		)

		const res = await app.handle(
			new Request('http://localhost/optional-obj', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ a: 'x' })
			})
		)

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ a: 'x' })
	})
})
