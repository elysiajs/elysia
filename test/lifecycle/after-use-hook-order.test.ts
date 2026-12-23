// Hooks an instance registers AFTER `.use(R)`, for the routes R brought in.
//
// Rule, as in Elysia 1: a hook reaches only the routes registered after it,
// so a hook registered after `.use(R)` never reaches R's routes, at any
// depth. For R's routes reached through P the order is
//
//   [G-before, P-before, R-own]
//
// whatever G and P register after their `.use()`.
//
// Plugin deduplication (`name` / `seed`) is untouched: the same routes exist,
// and P's before-use hooks attach only to the route copies that came through
// P.

import { describe, expect, it } from 'bun:test'
import { Elysia, status, t } from '../../src'
import { websocket } from '../../src/plugin/websocket'
import {
	aotReconstructHandle,
	jitHandle,
	nativeStaticOn,
	precompileHandle,
	type Define,
	type LaneFactory
} from '../differential/lanes'
import { newWebsocket, wsClosed, wsMessage, wsOpen } from '../ws/utils'

class MyError extends Error {
	readonly kind = 'my-error'
}

type Log = string[]

const lanes: LaneFactory[] = [jitHandle, precompileHandle, aotReconstructHandle]

interface Served {
	status: number
	body: string
	log: Log
}

const serve = async (
	lane: LaneFactory,
	define: Define,
	requests: Request[],
	log: Log = []
) => {
	const instance = await lane.make(define)
	const served: Served[] = []

	try {
		for (const request of requests) {
			log.length = 0
			const response = await instance.handle(request)
			const body = await response.text()
			// afterResponse runs after the response is handed back
			await Bun.sleep(10)
			served.push({ status: response.status, body, log: log.slice() })
		}
	} finally {
		await instance.dispose()
	}

	return served
}

const post = (path: string, body: unknown = { a: 1 }) =>
	new Request(`http://localhost${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	})

const get = (path: string) => new Request(`http://localhost${path}`)

// Register one logging hook of every per-route type, tagged
const hooks = (app: any, tag: string, log: Log) =>
	app
		.onParse(() => {
			log.push(`parse:${tag}`)
		})
		.onTransform(() => {
			log.push(`transform:${tag}`)
		})
		.derive(() => {
			log.push(`derive:${tag}`)
			return {}
		})
		.onBeforeHandle(() => {
			log.push(`beforeHandle:${tag}`)
		})
		.onAfterHandle(() => {
			log.push(`afterHandle:${tag}`)
		})
		.mapResponse(() => {
			log.push(`mapResponse:${tag}`)
		})
		.onAfterResponse(() => {
			log.push(`afterResponse:${tag}`)
		})
		.onError(() => {
			log.push(`error:${tag}`)
		})

const byType = (log: Log) => {
	const rows: Record<string, string[]> = {}

	for (const entry of log) {
		const at = entry.indexOf(':')
		;(rows[entry.slice(0, at)] ??= []).push(entry.slice(at + 1))
	}

	return rows
}

const okTypes = [
	'parse',
	'transform',
	'derive',
	'beforeHandle',
	'afterHandle',
	'mapResponse',
	'afterResponse'
]
// every error hook declines: a declined error is mapped like an answer
const errorTypes = [
	'transform',
	'derive',
	'beforeHandle',
	'error',
	'mapResponse',
	'afterResponse'
]

const expectOrder = (log: Log, types: string[], order: string[]) => {
	const rows = byType(log)

	expect(Object.keys(rows).sort()).toEqual([...types].sort())
	for (const type of types)
		expect({ type, order: rows[type] }).toEqual({ type, order })
}

const plugin = (log: Log) =>
	hooks(new Elysia(), 'R', log)
		.post('/', () => 'ok')
		.get('/err', () => new MyError('boom'))

// `P-before`, `.use(child)`, `P-after`
const around = (tag: string, child: any, log: Log, before = true) =>
	hooks(
		(before ? hooks(new Elysia(), `${tag}-before`, log) : new Elysia()).use(
			child
		),
		`${tag}-after`,
		log
	)

interface Shape {
	name: string
	prefix: string
	define(base: any, log: Log): any
	order: string[]
}

const shapes: Shape[] = [
	{
		name: 'P as the root',
		prefix: '',
		define: (base, log) =>
			hooks(
				hooks(base, 'P-before', log).use(plugin(log)),
				'P-after',
				log
			),
		order: ['P-before', 'R']
	},
	{
		name: 'G.use(P.use(R))',
		prefix: '',
		define: (base, log) =>
			hooks(
				hooks(base, 'G-before', log).use(around('P', plugin(log), log)),
				'G-after',
				log
			),
		order: ['G-before', 'P-before', 'R']
	},
	{
		name: 'G.use(Q.use(P.use(R)))',
		prefix: '',
		define: (base, log) =>
			hooks(
				hooks(base, 'G-before', log).use(
					around('Q', around('P', plugin(log), log), log)
				),
				'G-after',
				log
			),
		order: ['G-before', 'Q-before', 'P-before', 'R']
	},
	{
		name: 'P has no hooks before .use(R)',
		prefix: '',
		define: (base, log) =>
			hooks(
				hooks(base, 'G-before', log).use(
					around('P', plugin(log), log, false)
				),
				'G-after',
				log
			),
		order: ['G-before', 'R']
	},
	{
		name: 'G has no hooks before .use(P)',
		prefix: '',
		define: (base, log) =>
			hooks(base.use(around('P', plugin(log), log)), 'G-after', log),
		order: ['P-before', 'R']
	},
	{
		name: 'only P-after',
		prefix: '',
		define: (base, log) => base.use(around('P', plugin(log), log, false)),
		order: ['R']
	},
	{
		name: 'guard inside P',
		prefix: '',
		define: (base, log) =>
			hooks(
				hooks(base, 'G-before', log).use(
					hooks(
						hooks(new Elysia(), 'P-before', log).guard(
							{},
							(app: any) => app.use(plugin(log))
						),
						'P-after',
						log
					)
				),
				'G-after',
				log
			),
		order: ['G-before', 'P-before', 'R']
	},
	{
		name: 'group inside P',
		prefix: '/g',
		define: (base, log) =>
			hooks(
				hooks(base, 'G-before', log).use(
					hooks(
						hooks(new Elysia(), 'P-before', log).group(
							'/g',
							(app: any) => app.use(plugin(log))
						),
						'P-after',
						log
					)
				),
				'G-after',
				log
			),
		order: ['G-before', 'P-before', 'R']
	}
]

for (const lane of lanes)
	describe(`after-use hook order (${lane.id})`, () => {
		for (const shape of shapes)
			it(`${shape.name}: every hook type in order`, async () => {
				const log: Log = []
				const [ok, error] = await serve(
					lane,
					(base) => shape.define(base, log),
					[post(`${shape.prefix}/`), get(`${shape.prefix}/err`)],
					log
				)

				expect([ok!.status, ok!.body]).toEqual([200, 'ok'])
				expectOrder(ok!.log, okTypes, shape.order)

				expect(error!.status).toBe(500)
				expectOrder(error!.log, errorTypes, shape.order)
			})

		it("P's hooks registered after its OWN route skip it, nested or not", async () => {
			const log: Log = []
			const P = () =>
				hooks(
					hooks(new Elysia(), 'P-before', log).post('/', () => 'ok'),
					'P-after',
					log
				)

			for (const define of [
				(base: any) => base.use(P()),
				(base: any) => hooks(base, 'G-before', log).use(P())
			] as Define[]) {
				const [ok] = await serve(lane, define, [post('/')], log)

				expect([ok!.status, ok!.body]).toEqual([200, 'ok'])
				expect(
					ok!.log.some((entry) => entry.endsWith(':P-after'))
				).toBe(false)
			}
		})

		it('a class handler registered after .use(R) never serves it, at any depth', async () => {
			const P = () =>
				new Elysia()
					.use(
						new Elysia().get('/', () => {
							throw new MyError('x')
						})
					)
					.onError(MyError, () => status(404, 'p-after-use'))

			for (const define of [
				(base: any) => base.use(P()),
				(base: any) => base.use(new Elysia().use(P()))
			] as Define[]) {
				const [served] = await serve(lane, define, [get('/')])

				expect(served!.status).toBe(500)
			}
		})

		it('a guard registered after .use(R) never validates it, at any depth', async () => {
			const P = () =>
				new Elysia()
					.use(
						new Elysia().post(
							'/',
							({ body }: any) => body.a as string
						)
					)
					.guard({ body: t.Object({ a: t.String() }) })

			for (const define of [
				(base: any) => base.use(P()),
				(base: any) => base.use(new Elysia().use(P()))
			] as Define[]) {
				const [valid, invalid] = await serve(lane, define, [
					post('/', { a: 'x' }),
					post('/', { a: 1 })
				])

				expect([valid!.status, valid!.body]).toEqual([200, 'x'])
				expect([invalid!.status, invalid!.body]).toEqual([200, '1'])
			}
		})
	})

// A static route only gets promoted to a native Bun static response when no
// hook applies to it: an after-use hook doesn't apply, so it never runs
it('an after-use hook never reaches a nested static route', async () => {
	const log: Log = []
	const [served] = await serve(
		nativeStaticOn,
		(base) =>
			base.use(
				new Elysia()
					.use(new Elysia().get('/', 'static'))
					.onBeforeHandle(() => {
						log.push('P-after')
					})
			),
		[get('/')],
		log
	)

	expect([served!.status, served!.body]).toEqual([200, 'static'])
	expect(served!.log).toEqual([])
})

// Plugin deduplication. For each shape: which route copies exist (history),
// which tagged beforeHandle hooks each copy composes, and what serves. A
// `P-after` never appears: it was registered after the `.use()`
describe('after-use hooks and plugin deduplication', () => {
	const log: Log = []
	const tags = new Map<Function, string>()
	const tagged = (tag: string) => {
		const fn = () => {
			log.push(tag)
		}
		tags.set(fn, tag)
		return fn
	}

	const R = (name?: string, seed?: unknown, path = '/r', tag = 'R-own') =>
		new Elysia(name ? ({ name, seed } as any) : undefined)
			.onBeforeHandle(tagged(tag))
			.get(path, () => tag)

	const P = (tag: string, child: any, prefix?: string) =>
		new Elysia(prefix ? { prefix } : undefined)
			.onBeforeHandle(tagged(`${tag}-before`))
			.use(child)
			.onBeforeHandle(tagged(`${tag}-after`))

	// Every beforeHandle a route copy runs, the compact inherited prefix first
	const composed = (app: any) =>
		app.routes.map((route: any, i: number) => {
			const source = app.history[i].source
			const prefix: Function[] = []
			for (
				let chunk = route.hooks?.['~beforeHandlePrefix']?.tail;
				chunk;
				chunk = chunk.parent
			)
				prefix.unshift(...chunk.values)

			const own = route.hooks?.beforeHandle ?? []

			return `${route.method} ${route.path}${source ? `(${source})` : ''} [${[
				...prefix,
				...(Array.isArray(own) ? own : [own])
			]
				.map((fn: Function) => tags.get(fn) ?? '?')
				.join(', ')}]`
		})

	const cases: [
		name: string,
		build: (root: any) => any,
		routes: string[],
		served: Record<string, string[]>
	][] = [
		[
			// Named R is registered directly on G first. P's copy of R's route is
			// still emitted (unnamed P isn't deduplicated) and, registered
			// later, is the one that serves: it already ran P-before
			'(a) G.use(R named).use(P.use(R named))',
			(root) => {
				const r = R('R')
				return root.use(r).use(P('P', r))
			},
			['GET /r(R) [R-own]', 'GET /r [P-before, R-own]'],
			{ '/r': ['P-before', 'R-own'] }
		],
		[
			'(b) G.use(P.use(R named)).use(R named): the second use is deduplicated',
			(root) => {
				const r = R('R')
				return root.use(P('P', r)).use(r)
			},
			['GET /r [P-before, R-own]'],
			{ '/r': ['P-before', 'R-own'] }
		],
		[
			'(c) G.use(P1.use(R named)).use(P2.use(R named))',
			(root) => {
				const r = R('R')
				return root.use(P('P1', r)).use(P('P2', r))
			},
			['GET /r [P1-before, R-own]', 'GET /r [P2-before, R-own]'],
			{ '/r': ['P2-before', 'R-own'] }
		],
		[
			'(d) same name, different seed',
			(root) =>
				root
					.use(P('P1', R('R', 1, '/r1', 'R1-own')))
					.use(P('P2', R('R', 2, '/r2', 'R2-own'))),
			['GET /r1 [P1-before, R1-own]', 'GET /r2 [P2-before, R2-own]'],
			{
				'/r1': ['P1-before', 'R1-own'],
				'/r2': ['P2-before', 'R2-own']
			}
		],
		[
			'(e) unnamed R used through two parents',
			(root) => {
				const u = R(undefined, undefined, '/u', 'U-own')
				return root.use(P('P1', u)).use(P('P2', u))
			},
			['GET /u [P1-before, U-own]', 'GET /u [P2-before, U-own]'],
			{ '/u': ['P2-before', 'U-own'] }
		],
		[
			'(e) unnamed R used directly and through P',
			(root) => {
				const u = R(undefined, undefined, '/u', 'U-own')
				return root.use(u).use(P('P', u))
			},
			['GET /u [U-own]', 'GET /u [P-before, U-own]'],
			{ '/u': ['P-before', 'U-own'] }
		],
		[
			'(f) a global hook on R still propagates as before',
			(root) => {
				const r = new Elysia({ name: 'Rg' })
					.onBeforeHandle('global', tagged('R-global'))
					.get('/r', () => 'r')

				return root
					.get('/g0', () => 'g0')
					.use(P('P', r))
					.use(r)
					.get('/g', () => 'g')
			},
			['GET /g0 []', 'GET /r [P-before, R-global]', 'GET /g [R-global]'],
			{
				'/r': ['P-before', 'R-global'],
				'/g0': [],
				'/g': ['R-global']
			}
		],
		[
			// A prefixed controller uses a named plugin for what it carries,
			// the app uses it for its routes. Nothing serves `/r` yet: the
			// second use registers it, and R's hook still runs once
			'(g) G.use(P(/v1).use(R named)).use(R named): the other path is registered',
			(root) => {
				const r = R('R')
				return root.use(P('P', r, '/v1')).use(r)
			},
			['GET /v1/r [P-before, R-own]', 'GET /r(R) [R-own]'],
			{ '/v1/r': ['P-before', 'R-own'], '/r': ['R-own'] }
		],
		[
			// Only the copy a child brought is kept. G's own route on the
			// path is followed by R's, as when no child used R before
			"(h) G's own route on R's path, then as (g)",
			(root) => {
				const r = R('R')
				return root
					.get('/r', () => 'own')
					.use(P('P', r, '/v1'))
					.use(r)
			},
			['GET /r []', 'GET /v1/r [P-before, R-own]', 'GET /r(R) [R-own]'],
			{ '/r': ['R-own'] }
		],
		[
			'(h) control: the same with no child using R',
			(root) => root.get('/r', () => 'own').use(R('R')),
			['GET /r []', 'GET /r(R) [R-own]'],
			{ '/r': ['R-own'] }
		],
		[
			// The copy that came through P runs P's hooks. A second copy,
			// registered later, would serve without them
			'(i) another instance of named R, its routes from a sub-plugin and a group',
			(root) => {
				const r = () =>
					new Elysia({ name: 'R' })
						.use(new Elysia().get('/s', () => 's'))
						.group('/g', (g) => g.get('/x', () => 'x'))

				return root.use(P('P', r())).use(r())
			},
			['GET /s [P-before]', 'GET /g/x [P-before]'],
			{ '/s': ['P-before'], '/g/x': ['P-before'] }
		],
		[
			'(i) the same below a prefix: every route is registered once more',
			(root) => {
				const r = () =>
					new Elysia({ name: 'R' })
						.use(new Elysia().get('/s', () => 's'))
						.group('/g', (g) => g.get('/x', () => 'x'))

				return root.use(P('P', r(), '/v1')).use(r())
			},
			[
				'GET /v1/s [P-before]',
				'GET /v1/g/x [P-before]',
				'GET /s(R) []',
				'GET /g/x(R) []'
			],
			{ '/v1/s': ['P-before'], '/s': [], '/g/x': [] }
		],
		[
			'(j) two prefixed children, then the root, twice',
			(root) => {
				const r = R('R')
				return root
					.use(P('P1', r, '/a'))
					.use(P('P2', r, '/b'))
					.use(r)
					.use(r)
			},
			[
				'GET /a/r [P1-before, R-own]',
				'GET /b/r [P2-before, R-own]',
				'GET /r(R) [R-own]'
			],
			{ '/a/r': ['P1-before', 'R-own'], '/r': ['R-own'] }
		]
	]

	for (const [name, build, routes, served] of cases) {
		it(`${name}: routes and composed hooks`, () => {
			expect(composed(build(new Elysia()))).toEqual(routes)
		})

		for (const lane of lanes)
			it(`${name}: served (${lane.id})`, async () => {
				const paths = Object.keys(served)
				const results = await serve(lane, build, paths.map(get), log)

				expect(
					Object.fromEntries(
						results.map((result, i) => [paths[i], result.log])
					)
				).toEqual(served)
			})
	}
})

// One named plugin carries an auth handler and its macro. A prefixed
// controller uses it for the macro, the app uses it for the routes: the order
// of the two `.use()` must not decide whether sign-in exists
describe('a named plugin a prefixed child used first, then the app', () => {
	const auth = () =>
		new Elysia({ name: 'auth' })
			.mount('/auth', () => new Response('auth handler'))
			.get('/me', () => 'me')
			.macro({ user: { beforeHandle() {} } })

	const users = () =>
		new Elysia({ prefix: '/users' }).use(auth()).get('/list', () => 'list')

	for (const lane of lanes)
		it(`serves the plugin's routes and its mount (${lane.id})`, async () => {
			const paths = ['/auth/sign-in', '/me', '/users/me', '/users/list']
			const served = await serve(
				lane,
				(root) => root.use(users()).use(auth()),
				paths.map(get)
			)

			expect(served.map((x) => `${x.status} ${x.body}`)).toEqual([
				'200 auth handler',
				'200 me',
				'200 me',
				'200 list'
			])
		})

	it('registers the same routes as the other order', () => {
		const paths = (app: any) =>
			app.routes.map((route: any) => `${route.method} ${route.path}`)

		expect(
			paths(new Elysia().use(users()).use(auth())).sort()
		).toEqual(paths(new Elysia().use(auth()).use(users())).sort())
	})

	it('registers a route added to the plugin after the child used it', async () => {
		const late = new Elysia({ name: 'late' }).get('/early', () => 'early')
		const child = new Elysia().use(late)
		late.get('/late', () => 'late')

		const app = new Elysia().use(child).use(late)

		expect(app.routes.map((route) => route.path)).toEqual([
			'/early',
			'/late'
		])
		expect((await app.handle(get('/late'))).status).toBe(200)
	})

	it("upgrades the plugin's WebSocket route", async () => {
		const chat = () =>
			new Elysia({ name: 'chat' }).use(websocket()).ws('/chat', {
				message(ws, message) {
					ws.send(message)
				}
			})

		const app = new Elysia()
			.use(new Elysia({ prefix: '/v1' }).use(chat()))
			.use(chat())
			.listen(0)

		try {
			for (const path of ['/v1/chat', '/chat']) {
				const ws = newWebsocket(app.server!, path)
				await wsOpen(ws)

				const reply = wsMessage(ws)
				ws.send('hi')
				expect((await reply).data).toBe('hi')
				await wsClosed(ws)
			}
		} finally {
			app.stop(true)
		}
	})
})
