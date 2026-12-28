import { describe, expect, it } from 'bun:test'
import { Elysia } from '../../src'
import { autoHead } from '../../src/plugin/auto-head'

describe('autoHead plugin', () => {
	it('registers nested plugin routes as declarations', async () => {
		const plugin = new Elysia()
			.use(autoHead())
			.get('/plugin', () => 'plugin')
		const app = new Elysia().get('/root', () => 'root').use(plugin)
		await app.modules

		expect((await app.handle('/root', { method: 'HEAD' })).status).toBe(404)
		expect((await app.handle('/plugin', { method: 'HEAD' })).status).toBe(
			200
		)
		expect(
			app.history.some(
				(route) => route.method === 'HEAD' && route.path === '/plugin'
			)
		).toBeTrue()
		expect(
			app.routes.some(
				(route) => route.method === 'HEAD' && route.path === '/plugin'
			)
		).toBeTrue()
	})

	for (const first of [true, false])
		it(`waits for promised GET routes (autoHead first: ${first})`, async () => {
			const app = new Elysia()
			const plugin = new Elysia().get(
				'/item/:id',
				({ params }) =>
					new Response(params.id, {
						status: 201,
						headers: { 'x-item': params.id }
					})
			)
			if (first) app.use(autoHead())
			app.use(Promise.resolve(plugin))
			if (!first) app.use(autoHead())

			// A fetch captured during setup must see the same final route table.
			const fetch = app.fetch
			const response = await fetch(
				new Request('http://localhost/item/7', { method: 'HEAD' })
			)
			expect(response.status).toBe(201)
			expect(response.headers.get('x-item')).toBe('7')
			expect(response.body).toBeNull()
			expect(await (await app.handle('/item/7')).text()).toBe('7')
		})

	it('keeps late HEAD routes scoped to the child and honors explicit handlers', async () => {
		const child = new Elysia()
			.use(autoHead())
			.get('/custom', () => 'get')
			.use(async (app) => {
				await Promise.resolve()
				return app.use(
					Promise.resolve(
						new Elysia()
							.get('/late', () => 'late')
							.head(
								'/custom',
								() => new Response(null, { status: 202 })
							)
					)
				)
			})
		const app = new Elysia({ precompile: true })
			.get('/parent', () => 'root')
			.use(child)
		await app.modules

		const head = (path: string) => app.handle(path, { method: 'HEAD' })
		expect((await head('/late')).status).toBe(200)
		expect((await head('/custom')).status).toBe(202)
		expect((await head('/parent')).status).toBe(404)
		expect(
			app.history.filter(
				(r) => r.path === '/custom' && r.method === 'HEAD'
			)
		).toHaveLength(1)
	})

	it('preserves explicit parent HEAD handlers across nested prefixes', async () => {
		const child = new Elysia()
			.use(autoHead())
			.use(Promise.resolve(new Elysia().get('/item', () => 'child')))
			.head('/direct', () => new Response(null, { status: 203 }))
		const parent = new Elysia({ prefix: '/api' })
			.head('/v1/item', () => new Response(null, { status: 202 }))
			.head('/v1/direct', () => new Response(null, { status: 204 }))
			.use(new Elysia({ prefix: '/v1' }).use(child))

		await parent.modules
		const head = (path: string) => parent.handle(path, { method: 'HEAD' })
		expect((await head('/api/v1/item')).status).toBe(202)
		// An explicit HEAD on a child still follows ordinary route precedence.
		expect((await head('/api/v1/direct')).status).toBe(203)
		expect((await parent.handle('/api/v1/item')).status).toBe(200)
	})

	for (const immediate of [false, true])
		it(`serves early HEAD requests during setup (immediate GET: ${immediate})`, async () => {
			const gate = Promise.withResolvers<void>()
			const app = new Elysia()
				.use(autoHead())
				.get('/early', () => 'early')
				.use(async (app) => {
					await gate.promise
					return app.get('/late', () => 'late')
				})

			if (immediate) await app.handle('/early')
			else await Promise.resolve()
			const head = (path: string) => app.handle(path, { method: 'HEAD' })
			const early = await head('/early')
			gate.resolve()
			await app.modules
			expect(early.status).toBe(200)
			expect((await head('/late')).status).toBe(200)
			expect(app.history.filter((r) => r.method === 'HEAD')).toHaveLength(
				2
			)
		})

	it('keeps an explicit HEAD winner regardless of plugin order', async () => {
		const app = new Elysia()
			.head('/x', ({ set }) => {
				set.headers['x-source'] = 'explicit'
			})
			.get('/x', () => 'derived')
			.use(autoHead())
		await app.modules

		const response = await app.handle('/x', { method: 'HEAD' })
		expect(response.headers.get('x-source')).toBe('explicit')
		await expect(response.text()).resolves.toBe('')
	})

	it('registers HEAD routes when applied after GET routes', async () => {
		const app = new Elysia().get('/x', () => 'get')
		app.use(autoHead())
		await app.modules

		expect((await app.handle('/x', { method: 'HEAD' })).status).toBe(200)
	})

	it('throws when auto-head is applied after the first request', async () => {
		const app = new Elysia().get('/x', () => 'get')
		expect((await app.handle('/x', { method: 'HEAD' })).status).toBe(404)

		expect(() => app.use(autoHead())).toThrow('after the app was sealed')
	})

	it('preserves GET lifecycle and mapped headers without replaying hooks', async () => {
		let requests = 0
		let beforeHandle = 0
		const app = new Elysia()
			.onRequest(() => {
				requests++
			})
			.use(autoHead())
			.get(
				'/x',
				{
					beforeHandle() {
						beforeHandle++
					}
				},
				() => new Response('get', { headers: { 'x-mapped': 'yes' } })
			)
		await app.modules

		const response = await app.handle('/x', { method: 'HEAD' })

		expect(response.headers.get('x-mapped')).toBe('yes')
		await expect(response.text()).resolves.toBe('')
		expect(requests).toBe(1)
		expect(beforeHandle).toBe(1)
	})
})
