import { Elysia, t } from '../../src'

import { describe, expect, it } from 'bun:test'

describe('handle path with spaces', () => {
	it('static path', async () => {
		const PATH = '/y a y'

		const app = new Elysia().get(
			PATH,
			() => 'result from a path wirh spaces'
		)

		const response = await app.handle(
			new Request(`http://localhost${PATH}`)
		)

		expect(response.status).toBe(200)
	})

	it('dynamic path', async () => {
		const app = new Elysia().get('/y a y/:id', ({ params: { id } }) => id)

		const response = await app.handle(
			new Request(`http://localhost/y a y/1`)
		)

		expect(response.status).toBe(200)
		await expect(response.text()).resolves.toBe('1')
	})

	it('optional dynamic path', async () => {
		const app = new Elysia().get(
			'/y a y/:id?',
			({ params: { id } }) => id ?? 0
		)

		const response = await Promise.all(
			[
				new Request(`http://localhost/y a y`),
				new Request(`http://localhost/y a y/1`)
			].map((request) => app.handle(request))
		)

		expect(response[0].status).toBe(200)
		expect(response[1].status).toBe(200)

		const value = await Promise.all(response.map((x) => x.text()))

		expect(value[0]).toBe('0')
		expect(value[1]).toBe('1')
	})

	it('handle optional path parameters after required', async () => {
		const app = new Elysia().get(
			'/api/:required/:optional?',
			({ params }) => params.required
		)

		const required = await app.handle(
			new Request('http://localhost/api/yay')
		)

		expect(required.status).toBe(200)
		await expect(required.text()).resolves.toEqual('yay')

		const optional = await app.handle(
			new Request('http://localhost/api/yay/ok')
		)

		expect(optional.status).toBe(200)
		await expect(optional.text()).resolves.toEqual('yay')
	})
})

// a request's path is not its route: a static route also answers with or
// without a trailing slash, and a prefix's `/` registers `<prefix>/`
describe('route of a static path', () => {
	for (const aot of [true, false])
		it(`is the registered path, aot: ${aot}`, async () => {
			const app = new Elysia({ aot })
				.get('/a', ({ route }) => route)
				.get('/b/', ({ route }) => route)
				.use(
					new Elysia({ prefix: '/items' }).get('/', ({ route }) => route)
				)

			for (const [path, route] of [
				['/a', '/a'],
				['/a/', '/a'],
				['/b', '/b/'],
				['/items', '/items/'],
				['/items/', '/items/']
			])
				await expect(
					app.handle(new Request(`http://localhost${path}`)).then((r) => r.text())
				).resolves.toBe(route)
		})
})
