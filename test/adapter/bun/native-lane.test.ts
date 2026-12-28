// Bun's router has its own HEAD, priority and decoding rules. It must pick the
// route the JS router picks, or a differently spelled request skips a guard
import { afterEach, describe, expect, it } from 'bun:test'

import { Elysia, t } from '../../../src'
import { BunAdapter, collectNativeRoutes } from '../../../src/adapter/bun'
import { trace } from '../../../src/plugin/trace'
import { websocket } from '../../../src/plugin/websocket'
import type { AnyElysia } from '../../../src/base'

import index from './html-bundle.fixture.html'

const running: AnyElysia[] = []

afterEach(async () => {
	await Promise.all(running.splice(0).map((app) => app.stop(true)))
})

async function serve(app: any) {
	// its own address: another process may hold the same port on 0.0.0.0
	app.listen({ port: 0, hostname: '127.0.0.1' })
	running.push(app)
	await app.modules
	await Bun.sleep(1)

	return app.server!.port as number
}

const nativeRoutes = (app: AnyElysia) => {
	void app.fetch
	return collectNativeRoutes(app, () => {}, true, 'all')
}

// `fetch` would normalise the target
const raw = (
	port: number,
	target: string,
	method = 'GET',
	headers = '',
	body = '',
	host = 'localhost'
) => {
	const { promise, resolve, reject } = Promise.withResolvers<string>()
	let received = ''

	Bun.connect({
		hostname: '127.0.0.1',
		port,
		socket: {
			open(socket) {
				socket.write(
					`${method} ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n${headers}${body ? `Content-Length: ${body.length}\r\n` : ''}\r\n${body}`
				)
			},
			data(_, chunk) {
				received += chunk.toString()
			},
			close: () =>
				resolve(
					received
						.split('\r\n')
						.filter((line) => !/^date:/i.test(line))
						.join('\n')
				)
		}
	}).catch(reject)

	return promise
}

type Config = { nativeStaticResponse?: boolean; precompile: true }

// precompiled, or a route's first request takes the JS lane
const lanes = async (create: (config: Config) => any) => {
	const native = await serve(create({ precompile: true }))
	const js = await serve(
		create({ precompile: true, nativeStaticResponse: false })
	)

	return async (...request: [string, string?, string?, string?, string?]) => {
		let actual!: string
		// a route may answer through a shorter lane from its second request on
		for (let i = 0; i < 2; i++) {
			const [response, expected] = await Promise.all([
				raw(native, ...request),
				raw(js, ...request)
			])
			expect({ request, response }).toEqual({
				request,
				response: expected
			})
			actual = response
		}

		return actual
	}
}

describe('native lane: the same route answers', () => {
	const echo =
		(id: string) =>
		({ params }: any) =>
			Response.json([id, params])

	const targets = [
		'/',
		'//',
		'/a',
		'/a/',
		'/a//',
		'/a?x=1',
		'/a/?x=/b',
		'/%61',
		'/A',
		'/a/b',
		'/a/%62',
		'/a/b/',
		'/a/b%2Fc',
		'/a/b%5Cc',
		'/a/%',
		'/a/%zz',
		'/a/%E0%A4',
		'/a/caf%C3%A9',
		'/a/café',
		'/a/%25',
		'/a/%2525',
		'/a/%00',
		'/a/%20',
		'/a/+x',
		'/a/x;y=1',
		"/a/!$&'()*+,;=:@~-._",
		'/a/1#f',
		'/a/1/c',
		'/a/1/c/',
		'/a/1//c',
		'/a//c',
		'/a/./b',
		'/a/../a',
		'/x/../a',
		'/a/..',
		'/a/.',
		'/a/%2e%2e',
		'/a/%2E%2e/',
		'/a/...',
		'/x/1/y/2',
		'/x/%2e%2e/y/2',
		'/x/__proto__/y/constructor',
		'/a\\b',
		'/a/b\\c',
		'/a/\\..\\..\\a',
		'http://other.test/a/1',
		'http://other.test/a/../a',
		'/s/static',
		'/s/static/',
		'/s/other',
		'/s/other/z',
		'/caf%C3%A9',
		'/caf%c3%a9',
		'/café',
		'/w/anything/below',
		'/o',
		'/o/1',
		'/all/1',
		'/slash/1',
		'/slash/1/',
		'/star/1',
		'/star/1/',
		'/s/../dotted',
		'/s/./dotted',
		'/dotted'
	]

	const app = (config: Config & { strictPath?: boolean }) =>
		new Elysia(config)
			.get('/', echo('/'))
			.get('/a', echo('/a'))
			.get('/a/b', echo('/a/b'))
			.get('/a/:id', echo('/a/:id'))
			.get('/a/:id/c', echo('/a/:id/c'))
			.get('/x/:first/y/:second', echo('/x/:first/y/:second'))
			.get('/s/static', echo('/s/static'))
			.get('/s/:id/z', echo('/s/:id/z'))
			.get('/café', echo('/café'))
			.get('/w/*', echo('/w/*'))
			.get('/o/:id?', echo('/o/:id?'))
			.all('/all/:id', echo('ALL /all/:id'))
			.all('/a/all', echo('ALL /a/all'))
			.get('/slash/:id', echo('/slash/:id'))
			.get('/slash/:other/', echo('/slash/:other/'))
			.get('/star/:id', echo('/star/:id'))
			.get('/star/:id/*', echo('/star/:id/*'))
			.post('/a/:id', echo('POST /a/:id'))
			// `Request.url` resolves the dots, so no request reaches these two
			.get('/s/../dotted', echo('/s/../dotted'))
			.get('/s/./dotted', echo('/s/./dotted'))
			.get('/dotted', echo('/dotted'))

	for (const strictPath of [false, true])
		it(`for every spelling of a target, strictPath: ${strictPath}`, async () => {
			const same = await lanes((config) => app({ ...config, strictPath }))

			for (const target of [...targets, '/a/all'])
				for (const method of ['GET', 'HEAD', 'POST', 'PURGE'])
					await same(target, method)
		})

	it('and Bun does match these routes', () => {
		const instance = app({ precompile: true })
		const routes = nativeRoutes(instance)!
		expect(
			instance['compiled']!.every((handler) => handler['~light'])
		).toBe(true)

		expect(routes['/a/:id']).toContainAllKeys(['GET', 'HEAD', 'POST'])
		expect(routes['/a/b']).toContainAllKeys(['GET', 'HEAD'])
	})

	// Bun answers HEAD from a GET entry, so the `.all()` guard would not run
	it('HEAD reaches the route that guards it', async () => {
		let leaked = 0
		const same = await lanes((config) =>
			new Elysia(config)
				.all('/admin/:id', ({ status }) => status(401, 'denied'))
				.all('/admin', ({ status }) => status(401, 'denied'))
				.get('/admin/:id', () => `${++leaked}`)
				.get('/admin', () => `${++leaked}`)
		)

		for (const target of ['/admin/7', '/admin', '/admin/'])
			expect(await same(target, 'HEAD')).toContain('401')
		expect(leaked).toBe(0)
	})

	// the JS router keeps the last route of a shape, Bun the last key
	it('an overridden route never answers', async () => {
		const guard = {
			beforeHandle: ({ status }: any) => status(401, 'denied')
		}
		for (const create of [
			(app: Elysia) =>
				app
					.get('/user/:id', () => 'leaked')
					.get('/user/:id?', guard, () => 'ok'),
			(app: Elysia) =>
				app
					.post('/user/:x', () => 'post')
					.get('/user/:id', () => 'leaked')
					.get('/user/:x', guard, () => 'ok'),
			(app: Elysia) =>
				app
					.get('/user/:id', () => 'leaked')
					.get('/user/:id', guard, () => 'ok')
		]) {
			const same = await lanes((config) => create(new Elysia(config)))
			expect(await same('/user/1')).toContain('401')
		}
	})

	// Bun 1.4 closes the connection unanswered once `/*` is in its table
	it('a method Bun has no route key for, next to a catch-all', async () => {
		const same = await lanes((config) =>
			new Elysia(config)
				.get('/:id', echo('/:id'))
				.route('PROPFIND', '/dav/*', echo('PROPFIND /dav/*'))
				.all('/*', echo('ALL /*'))
		)

		expect(await same('/dav/a', 'PROPFIND')).toContain('PROPFIND /dav/*')
		expect(await same('/1', 'PURGE')).toContain('ALL /*')
	})

	it('an HTML bundle keeps the path it shares with a function', () => {
		const routes = nativeRoutes(
			new Elysia()
				.get('/a/:id', index as any)
				.get('/a/:id', () => 'function')
		)!

		expect(routes['/a/:id'].GET).toBe(index)
	})

	// Bun's matcher ignores what follows the 100th segment
	it('a very deep route does not answer for the paths below it', async () => {
		const deep = '/a'.repeat(100)
		const same = await lanes((config) =>
			new Elysia(config)
				.get(deep, () => 'open')
				.all(deep + '/admin', ({ status }) => status(401, 'denied'))
		)

		expect(await same(deep + '/admin')).toContain('401')
		expect(await same(deep + '/other')).toContain('404')
	})

	it('a WebSocket route keeps its upgrades', async () => {
		const app = new Elysia({ precompile: true })
			.use(websocket())
			.get('/chat', () => 'page')
			.get('/room/:id', () => 'page')
			.ws('/chat', { open: (ws) => void ws.send('static') })
			.ws('/room/:id', { open: (ws) => void ws.send('dynamic') })
		const port = await serve(app)

		for (const [path, expected] of [
			['chat', 'static'],
			['room/1', 'dynamic']
		]) {
			const socket = new WebSocket(`ws://127.0.0.1:${port}/${path}`)
			const { promise, resolve, reject } = Promise.withResolvers()
			socket.onmessage = (event) => resolve(event.data)
			socket.onerror = reject

			await expect(promise).resolves.toBe(expected)
			socket.close()

			expect(await raw(port, `/${path}`)).toEndWith('page')
		}
	})
})

describe('native lane: the same context', () => {
	it('`path` reaches a handler that holds the whole context', async () => {
		const leak = (context: object) => Object.keys(context).includes('path')
		const same = await lanes((config) =>
			new Elysia(config)
				.get('/rest/:id', ({ request: _, ...rest }) => rest.path)
				.get('/spread/:id', (context) => ({ ...context }).path)
				.get('/escape/:id', (context) => leak(context))
				.get(
					'/hook/:id',
					{
						beforeHandle: ({ request: _, ...rest }) => rest.path
					},
					() => 'handler'
				)
		)

		expect(await same('/rest/1?q=1')).toEndWith('\n/rest/1')
		expect(await same('/spread/1')).toEndWith('\n/spread/1')
		expect(await same('/escape/1')).toEndWith('\ntrue')
		expect(await same('/hook/1')).toEndWith('\n/hook/1')
	})

	it('`path` can be written, and read after an await', async () => {
		const same = await lanes((config) =>
			new Elysia(config)
				.get('/write/:id', (context) => {
					;(context as { path: string }).path = '/moved'
					return context.path
				})
				.get('/late/:id', async (context) => {
					await Bun.sleep(5)
					return context.path
				})
		)

		expect(await same('/write/1')).toEndWith('\n/moved')
		expect(await same('/late/1')).toEndWith('\n/late/1')
	})

	// Bun drops a url nobody read once the response is sent
	it('`path` and `request.url` outlive the response', async () => {
		const seen: string[] = []
		const app = new Elysia({ precompile: true })
			.get('/defer/:id', ({ defer }) => {
				defer((context) => void seen.push({ ...context }.path))
				return 'defer'
			})
			.get('/timer/:id', (context) => {
				setTimeout(() => seen.push(context.path), 2)
				return 'timer'
			})
			.onAfterResponse(async ({ request }) => {
				await Bun.sleep(2)
				seen.push(new URL(request.url).pathname)
			})
			.get('/hook/:id', () => 'hook')
		const port = await serve(app)

		for (const route of ['defer', 'timer', 'hook'])
			await raw(port, `/${route}/1`)
		await Bun.sleep(10)

		expect(seen.sort()).toEqual(['/defer/1', '/hook/1', '/timer/1'])
	})

	// the later reader never names `request`
	it('a `request` that `derive` kept outlives the response', async () => {
		const seen: string[] = []
		const later = (request: Request) => async () => {
			await Bun.sleep(2)
			seen.push(new URL(request.url).pathname)
		}
		const logger = await serve(
			new Elysia({ precompile: true })
				.derive(({ request }) => ({ log: later(request) }))
				.onAfterResponse(({ log }) => log())
				.get('/logger/:id', () => 'logger')
		)
		const disposable = await serve(
			new Elysia({ precompile: true })
				.derive(({ request }) => ({
					span: { [Symbol.asyncDispose]: later(request) }
				}))
				.get('/dispose/:id', () => 'dispose')
		)

		const named = await serve(
			new Elysia({ precompile: true })
				.derive(({ request }) => ({
					path: 'mine',
					span: { [Symbol.asyncDispose]: later(request) }
				}))
				.get('/named/:id', () => 'named')
		)

		await raw(logger, '/logger/1')
		await raw(disposable, '/dispose/1')
		await raw(named, '/named/1')
		await Bun.sleep(10)

		expect(seen.sort()).toEqual(['/dispose/1', '/logger/1', '/named/1'])
	})

	// Elysia ends these streams itself and doesn't wait for the cleanup
	it('`request.url` reaches a stream cleanup that ends after the response', async () => {
		const seen: string[] = []
		const cleanup = async (request: Request) => {
			await Bun.sleep(2)
			seen.push(new URL(request.url).pathname)
		}
		const port = await serve(
			new Elysia({ precompile: true })
				.get('/status/:id', async function* ({ request, status }) {
					try {
						yield 'a'
						yield status(200, 'b')
					} finally {
						await cleanup(request)
					}
				})
				.get('/refused/:id', async function* ({ request }) {
					try {
						yield { big: 1n }
					} finally {
						await cleanup(request)
					}
				})
				.get('/empty/:id', async function* ({ request, set }) {
					set.status = 204
					try {
						yield 'a'
					} finally {
						await cleanup(request)
					}
				})
				.get('/stream/:id', ({ request, set }) => {
					set.status = 304
					return new ReadableStream({
						pull: (controller) => controller.enqueue('a'),
						cancel: () => cleanup(request)
					})
				})
		)

		const routes = ['empty', 'refused', 'status', 'stream']
		for (const route of routes) await raw(port, `/${route}/1`)
		await Bun.sleep(20)

		expect(seen.sort()).toEqual(routes.map((route) => `/${route}/1`))
	})

	it('`request` reaches every hook, and the end of a stream', async () => {
		const read = (request: Request) =>
			[request.method, request.url, request.headers.get('a')].join(' ')
		const same = await lanes((config) =>
			new Elysia(config)
				.get('/handler/:id', ({ request }) => read(request))
				.get('/await/:id', async ({ request }) => {
					await Bun.sleep(2)
					return read(request)
				})
				.get('/stream/:id', async function* ({ request }) {
					yield 'a '
					await Bun.sleep(2)
					yield read(request)
				})
				.use(
					new Elysia()
						.derive(({ request }) => ({ derived: read(request) }))
						.get('/derive/:id', ({ derived }) => derived)
				)
				.use(
					new Elysia()
						.onBeforeHandle(async ({ request }) => {
							await Bun.sleep(2)
							return read(request)
						})
						.get('/before/:id', () => 'unreachable')
				)
				.use(
					new Elysia()
						.mapResponse(
							({ request }) => new Response(read(request))
						)
						.get('/map/:id', () => 'unreachable')
				)
		)

		for (const route of [
			'handler',
			'await',
			'stream',
			'derive',
			'before',
			'map'
		])
			expect(
				await same(`/${route}/1?b=2`, 'GET', 'a: 1\r\n')
			).toContain(`GET http://localhost/${route}/1?b=2 1`)
	})

	it('a decorator named after an internal field stays out of the query', async () => {
		const same = await lanes((config) =>
			new Elysia(config)
				.decorate('qi', 5)
				.get('/a/:id', ({ query }) => query)
		)

		expect(await same('/a/1?q=1')).toEndWith('{"q":"1"}')
	})

	it('error hooks read params, path and query', async () => {
		const same = await lanes((config) =>
			new Elysia(config)
				.onError(({ params, path, query, code }: any) => ({
					params,
					path,
					query,
					code
				}))
				.get('/sync/:id', () => {
					throw new Error('sync')
				})
				.get('/async/:id', async () => {
					throw new Error('async')
				})
				.get(
					'/invalid/:id',
					{ params: t.Object({ id: t.Number() }) },
					({ params }) => params
				)
		)

		for (const route of ['sync', 'async', 'invalid'])
			expect(await same(`/${route}/x?q=1`)).toContain(
				`"path":"/${route}/x","query":{"q":"1"}`
			)
	})

	it('errors without a hook, defaults, cookies and derived values', async () => {
		let after = 0
		const same = await lanes((config) =>
			new Elysia(config)
				.headers({ 'x-default': '1' })
				.decorate('path', 'decorated')
				.decorate('name', 'elysia')
				.state('count', 1)
				.onAfterResponse(() => {
					after++
				})
				.derive(({ headers }) => ({ agent: headers['x-agent'] }))
				.get('/sync/:id', () => {
					throw new Error('sync')
				})
				.get('/async/:id', async () => {
					throw new Error('async')
				})
				.get('/ok/:id', ({ name, store, agent, path, cookie, set }) => {
					cookie.seen!.value = '1'
					set.headers['x-own'] = '2'
					return { name, store, agent, path }
				})
				.get('/generator', function* () {
					yield 'a'
					yield 'b'
				})
		)

		await same('/sync/1')
		await same('/async/1')
		await same('/generator')

		const ok = await same('/ok/1', 'GET', 'x-agent: bun\r\n')
		for (const part of [
			'x-default: 1',
			'x-own: 2',
			'set-cookie: seen=1',
			'"agent":"bun","path":"/ok/1"'
		])
			expect(ok.toLowerCase()).toContain(part)

		await Bun.sleep(5)
		expect(after).toBe(16)
	})

	// the lane has no index of the `?`: a short host must not hide the query
	it('query behind a host of any length', async () => {
		const same = await lanes((config) =>
			new Elysia(config)
				.get('/', ({ query }) => query)
				.get('/:id', ({ query }) => query)
		)

		for (const host of ['a', '', 'a.b:80', 'some.long.host.test:3000'])
			for (const target of ['/?q=1', '/1?q=1'])
				expect(await same(target, 'GET', '', '', host)).toEndWith(
					'{"q":"1"}'
				)
	})

	it('whatever a handler returns', async () => {
		class Teapot extends Error {
			status = 418
		}
		class Model {
			a = 1
		}
		const circular: any = {}
		circular.self = circular

		const values: Record<string, () => unknown> = {
			string: () => 'a',
			empty: () => '',
			number: () => 0,
			null: () => null,
			undefined: () => undefined,
			object: () => ({ a: 1 }),
			array: () => [1],
			noPrototype: () => Object.assign(Object.create(null), { a: 1 }),
			class: () => new Model(),
			map: () => new Map([[1, 2]]),
			circular: () => circular,
			bigint: () => ({ a: 1n }),
			error: () => new Teapot('returned'),
			thrown: () => {
				throw new Teapot('thrown')
			},
			promise: async () => ({ a: 1 }),
			promiseError: async () => new Teapot('resolved'),
			rejected: () => Promise.reject(new Teapot('rejected')),
			thenable: () => ({ then: (resolve: any) => resolve({ a: 1 }) }),
			badThenable: () => ({
				then() {
					throw new Teapot('then')
				}
			}),
			errorWithThen: () =>
				Object.defineProperty(new Teapot('returned'), 'then', {
					get() {
						throw new Error('read')
					}
				}),
			statefulThenable() {
				let reads = 0
				return Object.defineProperty({}, 'then', {
					get() {
						const read = ++reads
						return (resolve: any) => resolve(`read ${read}`)
					}
				})
			},
			iterator: () => ({ next: () => ({ done: true }) }),
			arrayWithNext: () =>
				Object.defineProperty([1], 'next', {
					get() {
						throw new Error('read')
					}
				}),
			generator: function* () {
				yield 'a'
			},
			response: () => new Response('r', { status: 203 })
		}

		const get = await lanes((config) => {
			const app = new Elysia(config)
			for (const name in values)
				app.get(`/${name}`, values[name] as any)
					.get(
						`/q/${name}`,
						({ query }) => (void query, values[name]!()) as any
					)
					.post(
						`/${name}`,
						({ body }) => (void body, values[name]!()) as any
					)

			return app
		})

		for (const name in values) {
			await get(`/${name}`)
			await get(`/q/${name}?a=1`)
			await get(
				`/${name}`,
				'POST',
				'content-type: application/json\r\n',
				'{"a":1}'
			)
		}

		expect(await get('/error')).toContain('418')
		expect(await get('/badThenable')).toContain('418')
		expect(await get('/thenable')).toEndWith('{"a":1}')
	})

	// the wrapper can be an access check
	it("a macro's handler wrapper", async () => {
		const get = await lanes((config) =>
			new Elysia(config)
				.macro({
					deny: {
						handler: () => () =>
							new Response('denied', { status: 403 })
					}
				})
				.get('/a', { deny: true }, () => 'secret')
				.get('/b/:id', { deny: true }, () => 'secret')
		)

		expect(await get('/a')).toEndWith('denied')
		expect(await get('/b/1')).toEndWith('denied')
	})

	it('a JSON request that says it is empty', async () => {
		const post = await lanes((config) =>
			new Elysia(config).post('/a', ({ body }) => typeof body)
		)

		expect(
			await post(
				'/a',
				'POST',
				'content-type: application/json\r\ncontent-length: 0\r\n'
			)
		).toEndWith('undefined')
	})

	it('a handler that takes no argument, behind a param', async () => {
		const get = await lanes((config) =>
			new Elysia(config)
				.get('/', () => 'home')
				.get('/p/:id', () => 'param')
		)

		for (const target of [
			'/p/1',
			'/p/a%2Fb',
			'/p/%2e%2e',
			'/p/%',
			'/p/%61'
		])
			await get(target)
	})

	it('a handler that takes no argument, next to a socket', async () => {
		const port = await serve(
			new Elysia({ precompile: true })
				.use(websocket())
				.get('/ws', () => 'http')
				.ws('/ws', { open: (ws) => void ws.send('open') })
		)
		for (let i = 0; i < 2; i++)
			expect(await raw(port, '/ws')).toEndWith('http')

		const { promise, resolve, reject } = Promise.withResolvers<unknown>()
		const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`)
		socket.onmessage = ({ data }) => resolve(data)
		socket.onerror = reject
		expect(await promise).toBe('open')
		socket.close()
	})

	it('serves what `.compile()` of a listening app replaced', async () => {
		let compiled = 0
		let guarded = false
		const plain = () => 'plain'
		const echo = ({ params }: any) => params.id
		const echoBody = ({ body }: any) => body
		const json = 'Content-Type: application/json\r\n'
		const app = new Elysia({ precompile: true })
			.macro({
				counted: {
					handler: () => {
						const id = ++compiled
						return () => `compiled ${id}`
					}
				},
				late: {
					handler: (handler: unknown) =>
						guarded ? () => 'guarded' : handler
				}
			} as any)
			.get('/', { counted: true } as any, () => 'plain')
			.get('/p/:id', { counted: true } as any, () => 'plain')
			.get('/late', { late: true } as any, plain)
			.get('/late/:id', { late: true } as any, echo)
			.post('/late', { late: true } as any, echoBody)
		const port = await serve(app)

		for (const expected of ['plain', 'guarded']) {
			for (const path of ['/', '/p/1', '/late', '/', '/p/1', '/late']) {
				const response = await app.handle(path)
				expect(await raw(port, path)).toEndWith(await response.text())
			}
			for (let i = 0; i < 2; i++) {
				expect(await raw(port, '/late')).toEndWith(expected)
				expect(await raw(port, '/late/plain')).toEndWith(expected)
				expect(
					await raw(port, '/late', 'POST', json, '"plain"')
				).toEndWith(expected)
			}

			guarded = true
			app.compile()
		}
	})

	it('a handler that only names its input', async () => {
		const boom = (value: unknown) => {
			throw new Error(JSON.stringify(value))
		}
		const get = await lanes((config) =>
			new Elysia(config)
				.decorate('name', 'app')
				.decorate('params', 'decorated')
				.decorate('body', 'decorated')
				.get('/none', ({ params }) => String(params))
				.get('/empty', ({}) => 'empty')
				.get('/p/:id', ({ params }) => params)
				.get('/p/:id/:b', ({ params: { id } }) => id)
				.get('/q', ({ query }) => query)
				.get('/both', ({ body, query }) => [body, query])
				.get('/q/:id', ({ params: p, query: q }) => ({ p, q }))
				.get('/q/:id/more', ({ params, query, name }: any) => [
					params,
					query,
					name
				])
				.get('/throw/:id', ({ params, query }) => {
					params.id += '!'
					boom([params, query])
				})
				.get('/reject/:id', async ({ query, params }) =>
					boom([params, query])
				)
				.post('/', ({ body }) => body as any)
				.post('/p/:id', ({ body, params }) => [body, params])
				.post('/q', ({ body, query }) => [body, query])
				.post('/throw/:id', ({ body }) => boom(body))
				.post('/reject/:id', async ({ body }) => boom(body))
		)

		for (const path of [
			'/none',
			'/empty',
			'/p/1',
			'/p/a%2Fb',
			'/p/%2e%2e',
			'/p/1/2',
			'/q',
			'/q?a=1&b=%20',
			'/both?a=1',
			'/q/1?a=1',
			'/q/%41?a=1',
			'/q/1/more?a=1',
			'/throw/1?a=1',
			'/reject/1?a=1'
		])
			await get(path)

		const json = 'Content-Type: application/json\r\n'
		for (const path of [
			'/',
			'/p/1',
			'/p/a%2Fb',
			'/q',
			'/throw/1',
			'/reject/1'
		])
			for (const [headers, body] of [
				[json, '{"a":1}'],
				[json, 'null'],
				[json, '{'],
				[json, ''],
				['Content-Type: text/plain\r\n', 'text']
			])
				await get(path, 'POST', headers, body)

		expect(await get('/throw/1?a=1')).toContain(
			JSON.stringify('[{"id":"1!"},{"a":"1"}]')
		)
	})

	it('an error of a handler that takes no argument', async () => {
		const get = await lanes((config) =>
			new Elysia(config)
				.state('version', 1)
				.decorate('name', 'app')
				.onError(
					({ error, path, params, server, store, name, set }) => {
						set.headers['x-error'] = 'handled'

						return {
							message: (error as Error).message,
							path,
							params,
							server: !!server,
							store,
							name
						} as any
					}
				)
				.get('/sync', () => {
					throw new Error('sync')
				})
				.get('/async', async () => {
					throw new Error('async')
				})
				.get('/returned', () => new Error('returned') as any)
				.get('/param/:id', () => {
					throw new Error('param')
				})
		)

		for (const path of ['/sync', '/async', '/returned', '/param/1']) {
			const response = await get(path)
			expect(response).toContain('x-error: handled')
			expect(response).toContain(`"path":"${path}"`)
			expect(response).toContain('"server":true')
		}
	})

	it("an adapter's own response mapper", async () => {
		const get = await lanes((config) =>
			new Elysia({
				...config,
				adapter: {
					...BunAdapter,
					response: {
						...BunAdapter.response,
						compact: (value: unknown) =>
							new Response(`mapped ${value}`)
					}
				} as any
			}).get('/a', () => 'a')
		)

		expect(await get('/a')).toEndWith('mapped a')
	})

	// written on a plain object, that name would set its prototype
	it('a param named `__proto__`', async () => {
		const get = await lanes((config) =>
			new Elysia(config).get('/a/:__proto__', ({ params }) =>
				Response.json(Object.entries(params))
			)
		)

		expect(await get('/a/x')).toEndWith('[["__proto__","x"]]')
	})

	it('`server` is the running server', async () => {
		const app = new Elysia({ precompile: true }).get(
			'/a/:id',
			({ server }) => String(server === app.server)
		)

		expect(nativeRoutes(app)!['/a/:id']).toBeDefined()
		expect(await raw(await serve(app), '/a/1')).toEndWith('true')
	})

	it('query, headers and body', async () => {
		const same = await lanes((config) =>
			new Elysia(config)
				.get('/q', ({ query }) => query)
				.get('/h', ({ headers }) => headers['x-a'] ?? 'none')
				.get('/qh', async ({ query, headers }) => [
					query,
					headers['x-a']
				])
				.post('/b', ({ body }) => ({ body }))
				.post('/all', ({ body, query, headers, set }) => {
					set.status = 201
					return [body, query, headers['x-a']]
				})
				.post('/throw', async ({ body }) => {
					throw new Error(String(body))
				})
		)

		await same('/q?a=1&a=2&b=%20')
		await same('/q')
		await same('/h', 'GET', 'x-a: 1\r\n')
		await same('/qh?a=1', 'GET', 'x-a: 1\r\n')

		for (const path of ['/b', '/all?q=1', '/throw'])
			for (const [type, body] of [
				['application/json', '{"a":1}'],
				['application/json; charset=utf-8', '{"a":1}'],
				['Application/JSON', '{"a":1}'],
				['application/vnd.api+json', '{"a":1}'],
				['application/json', '{'],
				['application/json', ''],
				['application/x-www-form-urlencoded', 'a=1&b=2'],
				['text/plain', 'hi'],
				['application/unknown', 'hi'],
				['', 'hi']
			])
				await same(
					path,
					'POST',
					`x-a: 1\r\n${type ? `Content-Type: ${type}\r\n` : ''}`,
					body
				)
	})
})

describe('native lane: stands down', () => {
	// the exit taken when Bun cannot express a route next to a `:param` bundle
	it('when a table is too wide, next to a bundle that stands down too', () => {
		const app = new Elysia()
			.get('/b/:x', index as any)
			.get('/g/v-:id', () => 'partial')
		for (let i = 0; i < 100; i++) app.get(`/${i}`, () => i)

		expect(nativeRoutes(app)?.['/1']).toBeUndefined()
	})

	// an error hook, or a read of `request`, runs before the response: the
	// url is still there to read
	it('for a route that reads `path`, unless only an error hook does', () => {
		const light = (app: Elysia) => {
			const instance = app.get('/a/:id', () => 'a') as AnyElysia
			void instance.fetch
			return !!instance['compiled']![0]!['~light']
		}
		const create = () => new Elysia({ precompile: true })

		expect(light(create())).toBe(true)
		expect(light(create().onError(({ path }) => path))).toBe(true)
		expect(light(create().onError((context) => context.path))).toBe(true)
		expect(
			light(create().onBeforeHandle(({ request }) => void request))
		).toBe(true)
		expect(light(create().onAfterResponse(() => {}))).toBe(true)
		for (const hook of [
			'onParse',
			'onTransform',
			'derive',
			'onBeforeHandle',
			'onAfterHandle',
			'mapResponse'
		])
			expect([
				hook,
				light((create() as any)[hook](({ path }: any) => void path))
			]).toEqual([hook, false])
		expect(
			light(create().onAfterResponse(({ request }) => void request))
		).toBe(false)
		expect(
			light(
				create()
					.derive(({ request }) => ({ kept: request }))
					.onAfterResponse(() => {})
			)
		).toBe(false)
		expect(light(create().onRequest(() => {}))).toBe(true)
		expect(
			light(create().onRequest(({ request }) => void request))
		).toBe(true)
		expect(light(create().onRequest(({ path }) => void path))).toBe(false)
		expect(
			light(
				create()
					.onRequest(({ request }) => void request)
					.onAfterResponse(() => {})
			)
		).toBe(false)
		expect(
			light(
				create()
					.onError(({ path }) => path)
					.derive((context) => ({ context }))
			)
		).toBe(false)
	})

	it('for a trace or wrap, while keeping onRequest on the function lane', () => {
		const app = () => new Elysia().get('/a/:id', () => 'a')

		expect(nativeRoutes(app())).toBeDefined()
		expect(nativeRoutes(app().onRequest(() => {}))).toBeDefined()
		expect(nativeRoutes(app().wrap((fetch) => fetch))).toBeUndefined()
		expect(
			nativeRoutes(
				new Elysia().use(
					new Elysia()
						.use(trace())
						.trace(() => {})
						.get('/a/:id', () => 'a')
				)
			)
		).toBeUndefined()
		expect(
			nativeRoutes(
				new Elysia({ nativeStaticResponse: false }).get('/a', () => 'a')
			)
		).toBeUndefined()
	})

	// the way out when Bun's router and ours disagree
	it('for `systemRouter: false`, static responses and bundles stay native', async () => {
		const create = () =>
			new Elysia({ precompile: true, systemRouter: false })
				.get('/static', 'static')
				.get('/a/:id', ({ params }) => params.id)
				.get('/a/b', () => 'b')

		const routes = nativeRoutes(create())!
		expect(Object.keys(routes)).toEqual(['/static', '/static/'])
		expect(routes['/static'].GET).toBeInstanceOf(Response)

		const app = create()
			.get('/page/*', index as any)
			.get('/page/api', () => 'api')
		expect(nativeRoutes(app)!['/page/*'].GET).toBe(index)

		const port = await serve(app)
		expect(await raw(port, '/static')).toEndWith('\nstatic')
		expect(await raw(port, '/a/1')).toEndWith('\n1')
		expect(await raw(port, '/a/b')).toEndWith('\nb')
		expect(await raw(port, '/page/api')).toEndWith('\napi')
	})

	it('when one path has too many children', () => {
		const flat = new Elysia()
		const nested = new Elysia()
		for (let i = 0; i < 100; i++) {
			flat.get(`/${i}`, () => i)
			nested.get(`/${i % 10}/${i}`, () => i)
		}

		expect(nativeRoutes(flat)).toBeUndefined()
		expect(nativeRoutes(nested)).toBeDefined()
	})

	it('for `:param` routes only, when Bun cannot express one they shadow', () => {
		const routes = nativeRoutes(
			new Elysia()
				.get('/a', () => 'a')
				.get('/f/:id', () => 'param')
				.get('/f/v-:id', () => 'partial')
		)!

		expect(routes['/a']).toBeDefined()
		expect(routes['/f/:id']).toBeUndefined()

		// a bundle of another method is not shadowed
		const bundled = nativeRoutes(
			new Elysia()
				.get('/b/:x', index as any)
				.post('/v-:id', () => 'partial')
				.post('/a/:id', () => 'param')
		)!
		expect(bundled['/b/:x'].GET).toBe(index)
		expect(bundled['/a/:id']).toBeUndefined()
	})

	it('for an adapter with its own parser, which may read the path', async () => {
		const get = await lanes((config) =>
			new Elysia({
				...config,
				adapter: {
					...BunAdapter,
					parse: {
						...BunAdapter.parse,
						json: (context: any) => context.path
					}
				}
			} as any).post('/parse', ({ body }) => body as string)
		)

		expect(
			await get(
				'/parse',
				'POST',
				'Content-Type: application/json\r\n',
				'{}'
			)
		).toEndWith('/parse')
	})

	it('for a guard that reads the path in a closure above its alias', async () => {
		const get = await lanes((config) =>
			new Elysia(config)
				.onBeforeHandle((c) => {
					const denied = () => x.path === '/admin'
					const x = c
					if (denied()) return x.status(401, 'denied')
				})
				.get('/admin', () => 'secret')
		)

		expect(await get('/admin')).toEndWith('denied')
	})

	it('for a guard that calls a method of the context as a tag', async () => {
		const get = await lanes((config) =>
			new Elysia(config)
				.decorate('is', function (this: any, [path]: any) {
					return this.path === path
				})
				.onBeforeHandle((c: any) => {
					if (c.is`/admin`) return c.status(401, 'denied')
				})
				.get('/admin', () => 'secret')
		)

		expect(await get('/admin')).toEndWith('denied')
	})

	it('for a guard that calls a decorator named after a socket method', async () => {
		const port = await serve(
			new Elysia({ precompile: true })
				.decorate('send', function (this: any) {
					return this.path === '/admin'
				})
				.onBeforeHandle((context: any) =>
					context.send() ? context.status(401) : undefined
				)
				.get('/admin', () => 'secret')
		)

		expect(await raw(port, '/admin')).toContain(' 401 ')
		expect(await raw(port, '/admin')).toContain(' 401 ')
	})

	it('for a guarded route, whatever the prototype says', async () => {
		const get = await lanes((config) =>
			new Elysia(config)
				.onBeforeHandle(({ path, status }) =>
					path === '/admin' ? status(401, 'denied') : undefined
				)
				.get('/admin', () => 'secret')
		)
		const prototype = Object.prototype as any
		prototype['~light'] = true
		try {
			expect(await get('/admin')).toEndWith('denied')
		} finally {
			delete prototype['~light']
		}
	})

	it('matches the JS lane with onRequest (pass-through, set, early return, async, throw, params)', async () => {
		const seenParams: unknown[] = []
		const same = await lanes((config) =>
			new Elysia(config)
				.headers({ 'x-default': '1' })
				.onRequest(async ({ request, set, status }) => {
					const mode = request.headers.get('x-mode')
					if (mode === 'async') await Bun.sleep(1)
					if (mode === 'set') set.headers['x-req'] = 'added'
					if (mode === 'early') return status(401, 'blocked')
					if (mode === 'throw') throw new Error('req-boom')
				})
				.onRequest((context: any) => {
					// params must still be unset during onRequest
					seenParams.push(context.params)
				})
				.get('/ok/:id', ({ params, query }) => ({
					id: params.id,
					q: query.q
				}))
				.get('/static', 'lit')
		)

		expect(await same('/ok/42?q=hi')).toContain('{"id":"42","q":"hi"}')
		expect(await same('/ok/42?q=hi', 'GET', 'x-mode: async\r\n')).toContain(
			'{"id":"42","q":"hi"}'
		)
		const withSet = await same('/ok/42', 'GET', 'x-mode: set\r\n')
		expect(withSet.toLowerCase()).toContain('x-default: 1')
		expect(withSet.toLowerCase()).toContain('x-req: added')
		expect(await same('/ok/42', 'GET', 'x-mode: early\r\n')).toContain(
			'401'
		)
		expect(await same('/ok/42', 'GET', 'x-mode: throw\r\n')).toContain(
			'500'
		)
		expect(await same('/static')).toEndWith('\nlit')
		expect(await same('/missing')).toContain('404')
		// percent-encoded param falls back cleanly without double-running onRequest
		expect(await same('/ok/a%20b')).toContain('"id":"a b"')
		expect(seenParams.every((p) => p === undefined)).toBe(true)
	})

	// the lane leaves `path` unread and default headers frozen for the route,
	// hooks added after it only run for the early answer
	it('matches the JS lane when onRequest answers before hooks added after the route', async () => {
		const seen: unknown[] = []
		const same = await lanes((config) =>
			new Elysia(config)
				.headers({ 'x-default': '1' })
				.onRequest(({ request }) => {
					if (request.headers.has('x-early')) return 'early'
				})
				.get('/a/:id', () => 'a')
				.mapResponse(({ path, set }) => {
					set.headers['x-mapped'] = path
				})
				.onAfterResponse(({ path }) => void seen.push(path))
		)

		expect(await same('/a/1')).toEndWith('\na')

		const early = await same('/a/1?q=1', 'GET', 'x-early: 1\r\n')
		expect(early).toEndWith('\nearly')
		expect(early.toLowerCase()).toContain('x-default: 1')
		expect(early.toLowerCase()).toContain('x-mapped: /a/1')

		await Bun.sleep(1)
		// twice on each lane
		expect(seen).toEqual(['/a/1', '/a/1', '/a/1', '/a/1'])
	})

	it('for an onRequest guard on `path` added after the route', async () => {
		const get = await lanes((config) =>
			new Elysia(config)
				.get('/admin', () => 'secret')
				.onRequest(({ path, status }: any) => {
					if (path === '/admin') return status(401, 'denied')
				})
		)

		expect(await get('/admin')).toEndWith('denied')
	})

	// `bun --hot` reuses the server: without `routes`, a removed one still answers
	it('a server without native routes says so', async () => {
		const serveOf = Bun.serve
		const given: any[] = []
		Bun.serve = ((options: any) => {
			given.push(options)
			return serveOf(options)
		}) as any

		try {
			await serve(
				new Elysia({ systemRouter: false }).get('/', () => 'a')
			)
		} finally {
			Bun.serve = serveOf
		}

		expect(given.map(({ routes }) => routes)).toEqual([{}])
	})

	it('when `listen` was given its own `routes`', async () => {
		const app = new Elysia().get('/a', () => 'elysia')
		app.listen({
			port: 0,
			hostname: '127.0.0.1',
			routes: { '/own': new Response('own') }
		} as any)
		running.push(app)
		await app.modules
		await Bun.sleep(1)

		expect(await raw(app.server!.port!, '/a')).toEndWith('elysia')
		expect(await raw(app.server!.port!, '/own')).toEndWith('own')
	})
})
