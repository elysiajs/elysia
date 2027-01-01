import { describe, it, expect } from 'bun:test'
import { Elysia, t } from '../../src'
import { websocket } from '../../src/plugin/websocket'

// `new Elysia({ detail, tags })` documents every route the instance declares,
// e.g. `security` for a whole controller. Core never applied it: only the
// OpenAPI plugin read `tags` back from the route owner's config, which sealing
// replaces with the root app, so a used plugin's routes lost it (no tags, no
// security, `hide` ignored)

const detailOf = (app: { routes: any[] }, path: string) =>
	app.routes.find((route) => route.path === path)?.hooks?.detail

describe('instance detail', () => {
	it("reaches a used plugin's routes after the app seals", async () => {
		const plugin = new Elysia({
			prefix: '/address',
			detail: { tags: ['Address'], security: [{ bearer: [] }] }
		}).get('/x', () => 'x')

		const app = new Elysia().use(plugin).get('/root', () => 'root')
		await app.handle(new Request('http://localhost/address/x'))

		expect(detailOf(app, '/address/x')).toEqual({
			tags: ['Address'],
			security: [{ bearer: [] }]
		})
		expect(detailOf(app, '/root')).toBeUndefined()
	})

	it('takes `tags` as the shorthand of `detail.tags`', () => {
		const app = new Elysia({ tags: ['user'], detail: { tags: ['x'] } }).get(
			'/',
			() => 'ok'
		)

		expect(detailOf(app, '/')).toEqual({ tags: ['user'] })
	})

	it('lets the route and a guard override it', () => {
		const app = new Elysia({
			detail: { tags: ['A'], hide: true, security: [{ bearer: [] }] }
		})
			.get('/own', { detail: { tags: ['B'], hide: false } }, () => 'ok')
			.guard({ detail: { security: [] } }, (app) =>
				app.get('/open', () => 'ok')
			)

		expect(detailOf(app, '/own')).toEqual({
			tags: ['A', 'B'],
			hide: false,
			security: [{ bearer: [] }]
		})
		expect(detailOf(app, '/open')?.security).toEqual([])
	})

	// as in 1.x: a plugin's own documentation, never its parent's. `hide`
	// leaking would drop the parent's routes from the spec
	it('stays on the instance when its hooks are exported with .as()', () => {
		const auth = () =>
			new Elysia({ tags: ['Auth'], detail: { hide: true } })
				.derive(() => ({ user: 'a' }))
				.get('/inner', () => 'ok')

		for (const plugin of [auth().as('plugin'), auth().as('global')]) {
			const app = new Elysia().use(plugin).get('/outer', () => 'ok')

			expect(detailOf(app, '/inner')).toEqual({
				hide: true,
				tags: ['Auth']
			})
			expect(detailOf(app, '/outer')).toBeUndefined()
		}
	})

	it('reaches a WebSocket route', () => {
		const app = new Elysia({ tags: ['Live'] }).ws('/ws', {
			message() {}
		})

		expect(detailOf(app, '/ws')).toEqual({ tags: ['Live'] })
	})

	it('reaches group routes and leaves the config untouched', () => {
		const detail = { tags: ['A'] }
		const app = new Elysia({ detail })
			.get('/a', { detail: { tags: ['B'] } }, () => 'ok')
			.group('/g', (app) => app.get('/b', () => 'ok'))

		expect(detailOf(app, '/g/b')).toEqual({ tags: ['A'] })
		expect(detail).toEqual({ tags: ['A'] })
	})
})

// `tags` on a route, guard, group or WebSocket route is typed as shorthand of
// `detail.tags`, but OpenAPI reads only `detail`: it was silently dropped
describe('tags option', () => {
	it('joins detail.tags on every level', () => {
		const hook = { tags: ['R'], detail: { tags: ['D'] } }
		const app = new Elysia()
			.use(websocket())
			.get('/route', hook, () => 'ok')
			.guard({ tags: ['G'] })
			.get('/flat', () => 'ok')
			.group('/g', { tags: ['P'] }, (app) => app.get('/x', () => 'ok'))
			.ws('/ws', { tags: ['W'], message() {} })

		expect(detailOf(app, '/route')).toEqual({ tags: ['R', 'D'] })
		expect(detailOf(app, '/flat')).toEqual({ tags: ['G'] })
		expect(detailOf(app, '/g/x')).toEqual({ tags: ['G', 'P'] })
		expect(detailOf(app, '/ws')).toEqual({ tags: ['G', 'W'] })
		expect(hook).toEqual({ tags: ['R'], detail: { tags: ['D'] } })
	})

	it('keeps the rest of a guard hook working', async () => {
		const app = new Elysia().guard(
			{ tags: ['C'], body: t.Object({ a: t.String() }) },
			(app) => app.post('/', ({ body }) => body.a)
		)

		const post = (body: unknown) =>
			app.handle(
				new Request('http://localhost/', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body)
				})
			)

		expect(detailOf(app, '/')).toEqual({ tags: ['C'] })
		expect((await post({ a: 'x' })).status).toBe(200)
		expect((await post({ a: 1 })).status).toBe(422)
	})

	// a macro may be an auth gate: folding `tags` away before macros
	// resolve would open the route
	it('still reaches a macro named tags', async () => {
		// untyped: the name collides with the built-in option's type
		const app = (new Elysia() as any)
			.macro({
				tags: {
					beforeHandle: () => new Response('blocked', { status: 403 })
				}
			})
			.get('/route', { tags: ['A'] }, () => 'open')
			.guard({ tags: ['B'] }, (app: any) =>
				app.get('/guard', () => 'open')
			)

		for (const path of ['/route', '/guard'])
			expect(
				(await app.handle(new Request('http://localhost' + path))).status
			).toBe(403)

		expect(detailOf(app, '/route')).toEqual({ tags: ['A'] })
	})
})
