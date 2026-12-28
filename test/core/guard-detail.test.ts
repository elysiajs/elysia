import { describe, it, expect } from 'bun:test'
import { Elysia, t } from '../../src'

// elysiajs/elysia#1972: OpenAPI metadata declared on a guard describes every
// route the guard covers. A route with a hook of its own lost it, so a whole
// group fell out of its tag as soon as one route declared a body

const detailOf = (app: { routes: any[] }, path: string) =>
	app.routes.find((route) => route.path === path)?.hooks?.detail

describe('guard detail', () => {
	it('reaches a route that declares its own hook', () => {
		const app = new Elysia().guard({ detail: { tags: ['Admin'] } }, (app) =>
			app
				.get('/plain', () => 'ok')
				.post(
					'/body',
					{ body: t.Object({ a: t.String() }) },
					() => 'ok'
				)
		)

		expect(detailOf(app, '/plain')).toEqual({ tags: ['Admin'] })
		expect(detailOf(app, '/body')).toEqual({ tags: ['Admin'] })
	})

	it('reaches a route from a flat guard', () => {
		const app = new Elysia()
			.guard({ detail: { tags: ['Admin'] } })
			.post('/body', { body: t.Object({ a: t.String() }) }, () => 'ok')

		expect(detailOf(app, '/body')).toEqual({ tags: ['Admin'] })
	})

	// an empty `security` documents a public endpoint: joining it with the
	// guard's would publish the endpoint as requiring auth
	it('lets the closer side replace a list other than tags', () => {
		const app = new Elysia().guard(
			{ detail: { tags: ['Auth'], security: [{ bearer: [] }] } },
			(app) =>
				app
					.get(
						'/public',
						{ detail: { tags: ['Auth'], security: [] } },
						() => 'ok'
					)
					.guard({ detail: { security: [] } }, (app) =>
						app.get('/open', () => 'ok')
					)
					.get(
						'/keyed',
						{ detail: { security: [{ apiKey: [] }] } },
						() => 'ok'
					)
		)

		expect(detailOf(app, '/public')).toEqual({
			tags: ['Auth'],
			security: []
		})
		expect(detailOf(app, '/open')).toEqual({ tags: ['Auth'], security: [] })
		expect(detailOf(app, '/keyed')).toEqual({
			tags: ['Auth'],
			security: [{ apiKey: [] }]
		})
	})

	it("keeps the route's own values and adds its tags", () => {
		const app = new Elysia().guard(
			{ detail: { tags: ['Admin'], description: 'guard', hide: true } },
			(app) =>
				app.get(
					'/own',
					{
						detail: {
							tags: ['Report'],
							description: 'route',
							summary: 'own'
						}
					},
					() => 'ok'
				)
		)

		expect(detailOf(app, '/own')).toEqual({
			tags: ['Admin', 'Report'],
			description: 'route',
			summary: 'own',
			hide: true
		})
	})

	it('accumulates through nested guards, the inner one winning', () => {
		const app = new Elysia().guard(
			{
				detail: {
					tags: ['Outer'],
					description: 'outer',
					security: [{ bearer: [] }]
				}
			},
			(app) =>
				app.guard(
					{ detail: { tags: ['Inner'], description: 'inner' } },
					(app) =>
						app
							.get('/plain', () => 'ok')
							.get(
								'/own',
								{ detail: { summary: 'own' } },
								() => 'ok'
							)
				)
		)

		const inherited = {
			tags: ['Outer', 'Inner'],
			description: 'inner',
			security: [{ bearer: [] }]
		}

		expect(detailOf(app, '/plain')).toEqual(inherited)
		expect(detailOf(app, '/own')).toEqual({ ...inherited, summary: 'own' })
	})

	it('follows the guard scope', () => {
		const reach = (scope: 'local' | 'plugin') =>
			new Elysia()
				.use(
					new Elysia()
						.guard(scope as 'plugin', {
							detail: { tags: ['Plugin'] }
						})
						.get(
							'/inside',
							{ detail: { summary: 'inside' } },
							() => 'ok'
						)
				)
				.get('/parent', { detail: { summary: 'parent' } }, () => 'ok')

		const local = reach('local')
		expect(detailOf(local, '/inside').tags).toEqual(['Plugin'])
		expect(detailOf(local, '/parent')).toEqual({ summary: 'parent' })

		const plugin = reach('plugin')
		expect(detailOf(plugin, '/inside').tags).toEqual(['Plugin'])
		expect(detailOf(plugin, '/parent').tags).toEqual(['Plugin'])
	})

	it('applies a named plugin once, however many layers use it', () => {
		const tagged = () =>
			new Elysia({ name: 'tagged' })
				.guard('plugin', { detail: { tags: ['First'] } })
				.guard('plugin', { detail: { security: [{ bearer: [] }] } })

		const app = new Elysia().use(tagged()).use(
			new Elysia()
				.use(tagged())
				.get('/plain', () => 'ok')
				.get('/own', { detail: { summary: 'own' } }, () => 'ok')
		)

		const inherited = { tags: ['First'], security: [{ bearer: [] }] }

		expect(detailOf(app, '/plain')).toEqual(inherited)
		expect(detailOf(app, '/own')).toEqual({ ...inherited, summary: 'own' })
	})

	// a route's detail is written to after it is composed (a macro
	// `introspect`), which must not reach the guard or its other routes
	it('hands each route a copy of what it inherits', () => {
		const guard = { tags: ['Admin'] }
		const body = t.Object({ a: t.String() })

		const app = new Elysia().guard({ detail: guard }, (app) =>
			app
				.post('/a', { body }, () => 'ok')
				.post('/b', { body }, () => 'ok')
		)

		detailOf(app, '/a').tags.push('Written')

		expect(guard).toEqual({ tags: ['Admin'] })
		expect(detailOf(app, '/b')).toEqual({ tags: ['Admin'] })
	})

	it('leaves the declared objects untouched across routes', () => {
		const guard = { tags: ['Admin'], externalDocs: { url: 'https://a' } }
		const own = {
			tags: ['Report'],
			externalDocs: { url: 'https://b', description: 'docs' }
		}

		const app = new Elysia().guard({ detail: guard }, (app) =>
			app
				.get('/a', { detail: own }, () => 'ok')
				.get('/b', { detail: own }, () => 'ok')
		)

		for (const path of ['/a', '/b'])
			expect(detailOf(app, path)).toEqual({
				tags: ['Admin', 'Report'],
				externalDocs: { url: 'https://b', description: 'docs' }
			})

		expect(guard).toEqual({
			tags: ['Admin'],
			externalDocs: { url: 'https://a' }
		})
		expect(own).toEqual({
			tags: ['Report'],
			externalDocs: { url: 'https://b', description: 'docs' }
		})
	})
})
