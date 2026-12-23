import { describe, it, expect } from 'bun:test'
import { Elysia } from '../../src'
import { websocket } from '../../src/plugin/websocket'
import { newWebsocket, wsOpen, wsClose, wsClosed, wsMessage } from './utils'

// A plugin that tracks its sockets needs `open` and `close` beside the route's own
const tracking = (log: string[], fail?: 'close') =>
	new Elysia({ name: 'tracking' }).macro({
		tracked: {
			open() {
				log.push('macro.open')
			},
			close() {
				log.push('macro.close')
				if (fail === 'close') throw new Error('macro close failed')
			}
		}
	})

describe('WebSocket lifecycle hooks from a macro and the route', () => {
	it('runs both `open` and both `close`, the macro first', async () => {
		const log: string[] = []
		const app = new Elysia()
			.use(websocket())
			.use(tracking(log))
			.ws('/ws', {
				tracked: true,
				open() {
					log.push('route.open')
				},
				message(ws) {
					ws.send('ok')
				},
				close() {
					log.push('route.close')
				}
			})
			.listen(0)

		const ws = newWebsocket(app.server!)
		const frames: string[] = []
		ws.onmessage = (event) => void frames.push(String(event.data))
		await wsOpen(ws)
		ws.send('hi')
		await Bun.sleep(30)
		await wsClosed(ws)
		await Bun.sleep(30)

		expect(log).toEqual([
			'macro.open',
			'route.open',
			'macro.close',
			'route.close'
		])
		expect(frames).toEqual(['ok'])
		app.stop()
	})

	// A cleanup that throws must not skip another's: a socket registry would leak its entry
	it('runs every `close` though one throws', async () => {
		const log: string[] = []
		const app = new Elysia()
			.use(websocket())
			.use(tracking(log, 'close'))
			.ws('/ws', {
				tracked: true,
				message() {},
				close() {
					log.push('route.close')
				}
			})
			.listen(0)

		const ws = newWebsocket(app.server!)
		await wsOpen(ws)
		await wsClosed(ws)
		await Bun.sleep(30)

		expect(log).toEqual(['macro.open', 'macro.close', 'route.close'])
		app.stop()
	})
})

describe('WebSocket message after close', () => {
	// A check that revokes and closes must not let a message already in flight write after it
	it('does not run the handler of a message still in its hooks when the socket closed', async () => {
		let handled = 0
		let server: any
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				open(ws) {
					server = ws
				},
				async beforeHandle() {
					await Bun.sleep(50)
				},
				message() {
					handled++
				}
			})
			.listen(0)

		const ws = newWebsocket(app.server!)
		await wsOpen(ws)
		const closed = wsClose(ws)
		ws.send('1')
		ws.send('2')
		ws.send('3')
		await Bun.sleep(10)
		server.close(4401, 'revoked')

		expect((await closed).code).toBe(4401)
		await Bun.sleep(150)
		expect(handled).toBe(0)
		app.stop()
	})

	it('does not run the handler of a message still in an async parse when the socket closed', async () => {
		let handled = 0
		let server: any
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				async parse(_, message) {
					await Bun.sleep(50)
					return message
				},
				open(ws) {
					server = ws
				},
				message() {
					handled++
				}
			})
			.listen(0)

		const ws = newWebsocket(app.server!)
		await wsOpen(ws)
		const closed = wsClose(ws)
		ws.send('1')
		await Bun.sleep(10)
		server.close(4401, 'revoked')

		expect((await closed).code).toBe(4401)
		await Bun.sleep(100)
		expect(handled).toBe(0)
		app.stop()
	})

	// the sync path has no closing check: Bun must not deliver a message to a closed socket
	it('does not deliver the rest of a burst after the handler closed the socket', async () => {
		let handled = 0
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				message(ws) {
					handled++
					ws.close(4401, 'revoked')
				}
			})
			.listen(0)

		const ws = newWebsocket(app.server!)
		await wsOpen(ws)
		const closed = wsClose(ws)
		ws.send('1')
		ws.send('2')
		ws.send('3')

		expect((await closed).code).toBe(4401)
		await Bun.sleep(50)
		expect(handled).toBe(1)
		app.stop()
	})

	it('still runs the handler of a message on an open socket', async () => {
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				async beforeHandle() {
					await Bun.sleep(10)
				},
				message: () => 'handled'
			})
			.listen(0)

		const ws = newWebsocket(app.server!)
		await wsOpen(ws)
		const reply = wsMessage(ws)
		ws.send('1')

		expect((await reply).data).toBe('handled')
		await wsClosed(ws)
		app.stop()
	})
})
