import { describe, it, expect } from 'bun:test'
import { Elysia, t, status } from '../../src'
import { websocket } from '../../src/plugin/websocket'
import { newWebsocket, wsOpen, wsClose, wsClosed, wsMessage } from './utils'

describe('WebSocket connection', () => {
	// Bun refuses the code only after the hook ran: the app cleaned up a socket
	// that stayed open and got no more of its messages
	it.each([
		['sync', () => {}],
		['async', async () => {}]
	])('stays usable after a bad close code, %s hook', async (_, hook) => {
		let closed = 0
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				message(ws, message) {
					if (message !== 'close') return message

					try {
						ws.close('1000' as any)
					} catch (error) {
						return (error as Error).name
					}
				},
				close() {
					closed++

					return hook()
				}
			})
			.listen(0)

		const ws = newWebsocket(app.server!)
		await wsOpen(ws)

		const refused = wsMessage(ws)
		ws.send('close')
		expect((await refused).data).toBe('TypeError')
		expect(closed).toBe(0)

		const echo = wsMessage(ws)
		ws.send('hi')
		expect((await echo).data).toBe('hi')

		await wsClosed(ws)
		await app.stop()
		expect(closed).toBe(1)
	})

	it('should connect and close', async () => {
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				message() {}
			})
			.listen(0)

		const ws = newWebsocket(app.server!)

		await wsOpen(ws)
		await wsClosed(ws)
		app.stop()
	})

	it('should close by server', async () => {
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				message(ws) {
					ws.close()
				}
			})
			.listen(0)

		const ws = newWebsocket(app.server!)

		await wsOpen(ws)

		ws.send('close me!')

		const { code } = await wsClose(ws)
		expect(code).toBe(1000) // normal closure -> https://www.rfc-editor.org/rfc/rfc6455.html#section-7.4.1

		app.stop()
	})

	// a sync close hook must not delay the close: what follows is dropped, as
	// it is on a route without the hook
	for (const [name, hook] of [
		['no close hook', {}],
		['a sync close hook', { close() {} }]
	] as const)
		it(`drops frames after ws.close() with ${name}`, async () => {
			const app = new Elysia()
				.use(websocket())
				.ws('/ws', {
					...hook,
					message(ws) {
						ws.close(4001, 'bye')
						ws.send('sent late')
						return 'returned late'
					}
				})
				.listen(0)

			const ws = newWebsocket(app.server!)
			const frames: unknown[] = []
			ws.addEventListener('message', (e) => frames.push(e.data))

			await wsOpen(ws)
			ws.send('close me!')

			const { code } = await wsClose(ws)
			await app.stop(true)

			expect(code).toBe(4001)
			expect(frames).toEqual([])
		})

	// the hook delays the close, a client kicked meanwhile kept being served
	it('drops messages after ws.close() while an async close hook runs', async () => {
		const handled: unknown[] = []
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				message(ws, message) {
					handled.push(message)
					ws.close(4001, 'bye')
				},
				ping: () => void handled.push('ping'),
				close: () => Bun.sleep(50)
			})
			.listen(0)

		const ws = newWebsocket(app.server!) as any
		await wsOpen(ws)
		ws.send('kick me')
		await Bun.sleep(10)
		ws.send('late')
		ws.ping()

		const { code } = await wsClose(ws)
		await app.stop(true)

		expect(code).toBe(4001)
		expect(handled).toEqual(['kick me'])
	})

	it('should terminate by server', async () => {
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				message(ws) {
					ws.terminate()
				}
			})
			.listen(0)

		const ws = newWebsocket(app.server!)

		await wsOpen(ws)

		ws.send('close me!')

		const { wasClean, code } = await wsClose(ws)
		expect(wasClean).toBe(false)
		expect(code).toBe(1006) // closed abnormally -> https://www.rfc-editor.org/rfc/rfc6455.html#section-7.4.1

		app.stop()
	})

	it('should separate get from ws', async () => {
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				message() {}
			})
			.get('/ws', () => 'hi')
			.listen(0)

		const ws = newWebsocket(app.server!)

		await wsOpen(ws)
		await wsClosed(ws)

		const response = await app.handle('/ws').then((x) => x.text())
		expect(response).toBe('hi')

		app.stop()
	})

	it('should separate all from ws', async () => {
		const app = new Elysia()
			.all('/ws', () => 'hi')
			.use(websocket())
			.ws('/ws', {
				message() {}
			})
			.listen(0)

		const ws = newWebsocket(app.server!)

		await wsOpen(ws)
		await wsClosed(ws)

		const response = await app.handle('/ws').then((x) => x.text())
		expect(response).toBe('hi')

		app.stop()
	})

	it('should separate dynamic get from ws', async () => {
		const app = new Elysia()
			.use(websocket())
			.ws('/ws/:id', {
				message() {}
			})
			.get('/ws/:id', () => 'hi')
			.listen(0)

		const ws = newWebsocket(app.server!, '/ws/1')

		await wsOpen(ws)
		await wsClosed(ws)

		const response = await app.handle('/ws/1').then((x) => x.text())
		expect(response).toBe('hi')

		app.stop()
	})

	it('should separate dynamic all from ws', async () => {
		const app = new Elysia()
			.all('/ws/:id', () => 'hi')
			.use(websocket())
			.ws('/ws/:id', {
				message() {}
			})
			.listen(0)

		const ws = newWebsocket(app.server!, '/ws/1')

		await wsOpen(ws)
		await wsClosed(ws)

		const response = await app.handle('/ws/1').then((x) => x.text())
		expect(response).toBe('hi')

		app.stop()
	})

	it('handle derive, resolve', async () => {
		let sessionId: string | undefined
		let user: { id: '123'; name: 'Jane Doe' } | undefined

		const app = new Elysia()
			.derive(() => ({
				sessionId: '123'
			}))
			.derive(() => ({
				getUser() {
					return {
						id: '123',
						name: 'Jane Doe'
					} as const
				}
			}))
			.use(websocket())
			.ws('/ws', {
				open(ws) {
					sessionId = (ws as any).sessionId
					user = (ws as any).getUser()
				}
			})
			.listen(0)

		const ws = newWebsocket(app.server!, '/ws')

		await wsOpen(ws)
		await wsClosed(ws)

		expect(sessionId).toEqual('123')
		expect(user).toEqual({
			id: '123',
			name: 'Jane Doe'
		})
	})

	it('derive runs once per connection, not per message', async () => {
		let deriveCalls = 0

		const app = new Elysia()
			.derive(() => {
				deriveCalls++
				return { token: `t${deriveCalls}` }
			})
			.use(websocket())
			.ws('/ws', {
				message(ws: any) {
					ws.send(ws.token)
				}
			})
			.listen(0)

		const ws = newWebsocket(app.server!)
		await wsOpen(ws)

		const tokens: string[] = []
		ws.onmessage = (e) => tokens.push(String(e.data))

		ws.send('a')
		ws.send('b')
		ws.send('c')

		await Bun.sleep(50)

		expect(deriveCalls).toBe(1)
		expect(tokens).toEqual(['t1', 't1', 't1'])

		await wsClosed(ws)
		app.stop()
	})

	it('transform runs during upgrade and for each message', async () => {
		let calls = 0

		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				transform() {
					calls++
				},
				message(ws: any) {
					ws.send('ok')
				}
			})
			.listen(0)

		const ws = newWebsocket(app.server!)
		await wsOpen(ws)
		expect(calls).toBe(1)

		const got1 = wsMessage(ws)
		ws.send('a')
		await got1
		expect(calls).toBe(2)

		const got2 = wsMessage(ws)
		ws.send('b')
		await got2
		expect(calls).toBe(3)

		await wsClosed(ws)
		app.stop()
	})

	it('beforeHandle short-circuits the upgrade with HTTP response', async () => {
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				beforeHandle() {
					return new Response('forbidden', { status: 403 })
				},
				message() {}
			})
			.listen(0)

		const upgradeResponse = await fetch(
			`http://${app.server!.hostname}:${app.server!.port}/ws`,
			{
				headers: {
					upgrade: 'websocket',
					connection: 'Upgrade',
					'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
					'sec-websocket-version': '13'
				}
			}
		)

		expect(upgradeResponse.status).toBe(403)
		await expect(upgradeResponse.text()).resolves.toBe('forbidden')

		app.stop()
	})

	it('beforeHandle status response rejects an upgrade with its status and body', async () => {
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				beforeHandle() {
					return status(401, 'no')
				},
				message() {}
			})
			.listen(0)

		const upgradeResponse = await fetch(
			`http://${app.server!.hostname}:${app.server!.port}/ws`,
			{
				headers: {
					upgrade: 'websocket',
					connection: 'Upgrade',
					'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
					'sec-websocket-version': '13'
				}
			}
		)

		expect(upgradeResponse.status).toBe(401)
		await expect(upgradeResponse.text()).resolves.toBe('no')

		app.stop()
	})

	it('beforeHandle upgrade rejection preserves headers, cookies and JSON content type', async () => {
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				beforeHandle({ set }) {
					;(set.headers as any)['x-custom'] = 'yes'
					// jar-shaped cookie so serializeCookie emits `sid=abc`
					;(set as any).cookie = { sid: { value: 'abc' } }
					return status(401, { json: true })
				},
				message() {}
			})
			.listen(0)

		const upgradeResponse = await fetch(
			`http://${app.server!.hostname}:${app.server!.port}/ws`,
			{
				headers: {
					upgrade: 'websocket',
					connection: 'Upgrade',
					'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
					'sec-websocket-version': '13'
				}
			}
		)

		expect(upgradeResponse.status).toBe(401)
		expect(upgradeResponse.headers.get('x-custom')).toBe('yes')
		expect(upgradeResponse.headers.get('set-cookie')).toBe('sid=abc')
		expect(upgradeResponse.headers.get('content-type')).toContain(
			'application/json'
		)
		await expect(upgradeResponse.json()).resolves.toEqual({ json: true })

		app.stop()
	})

	it('call ping/pong', async () => {
		const pinged = Promise.withResolvers<void>()
		const ponged = Promise.withResolvers<void>()

		const app = new Elysia()
			.use(websocket())
			.ws('/', {
				ping() {
					pinged.resolve()
				},
				pong() {
					ponged.resolve()
				},
				async message(ws) {}
			})
			.listen(0)

		const ws = new WebSocket(`ws://localhost:${app.server?.port}`)

		await new Promise<void>((resolve) => {
			ws.addEventListener(
				'open',
				() => {
					ws.ping()
					ws.send('df')
					ws.pong()

					resolve()
				},
				{
					once: true
				}
			)
		})

		// a hook that never runs fails this by timeout
		await Promise.all([pinged.promise, ponged.promise])
	})
})

// A plugin pinned to an older elysia copy registers its own provider, which only
// has the methods below. Core must route, match and serve WS through just these
describe('WebSocket provider from an older copy', () => {
	const legacyWebsocket = (options?: Record<string, unknown>) => {
		const current = (websocket() as any)['~ext'].capability.ws.provider
		const id = current.id + '#legacy'
		const app = new Elysia({ name: 'legacy-websocket', seed: id })
		;(app as any)['~ext'] = {
			capability: {
				ws: {
					provider: {
						id,
						buildWSRoute: current.buildWSRoute,
						buildGlobalWSHandler: current.buildGlobalWSHandler,
						resolveOptions: current.resolveOptions,
						accumulateOptions: current.accumulateOptions,
						declaredOptions: current.declaredOptions
					},
					options: options && [
						{ depth: 0, value: options, origin: id }
					]
				}
			}
		}

		return app
	}

	it('serves static and dynamic WS routes, then stops', async () => {
		const app = new Elysia()
			.use(legacyWebsocket({ idleTimeout: 30 }))
			.ws('/ws', {
				message(ws, message) {
					ws.send('static:' + message)
				}
			})
			.ws('/room/:id', {
				message(ws, message) {
					ws.send(ws.params.id + ':' + message)
				}
			})
			.listen(0)

		const staticWs = newWebsocket(app.server!)
		await wsOpen(staticWs)
		const staticReply = wsMessage(staticWs)
		staticWs.send('hi')
		expect((await staticReply).data).toBe('static:hi')

		const roomWs = newWebsocket(app.server!, '/room/1')
		await wsOpen(roomWs)
		const roomReply = wsMessage(roomWs)
		roomWs.send('hi')
		expect((await roomReply).data).toBe('1:hi')

		await app.stop(true)
	})
})
