import { describe, it, expect } from 'bun:test'
import { Elysia, t } from '../../src'
import { newWebsocket, wsOpen, wsClose, wsClosed } from './utils'
import { req } from '../utils'

describe('WebSocket connection', () => {
	it('should connect and close', async () => {
		const app = new Elysia()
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
			.ws('/ws', {
				message(ws) {
					ws.close()
				}
			})
			.listen(0)

		const ws = newWebsocket(app.server!)

		await wsOpen(ws)

		ws.send('close me!')

		const { wasClean, code } = await wsClose(ws)
		// ws.close() performs the closing handshake, so the closure is clean
		expect(wasClean).toBe(true)
		expect(code).toBe(1000) // normal closure -> https://www.rfc-editor.org/rfc/rfc6455.html#section-7.4.1

		app.stop()
	})

	it('should terminate by server', async () => {
		const app = new Elysia()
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
			.ws('/ws', {
				message() {}
			})
			.get('/ws', () => 'hi')
			.listen(0)

		const ws = newWebsocket(app.server!)

		await wsOpen(ws)
		await wsClosed(ws)

		const response = await app.handle(req('/ws')).then((x) => x.text())
		expect(response).toBe('hi')

		app.stop()
	})

	it('should separate all from ws', async () => {
		const app = new Elysia()
			.all('/ws', () => 'hi')
			.ws('/ws', {
				message() {}
			})
			.listen(0)

		const ws = newWebsocket(app.server!)

		await wsOpen(ws)
		await wsClosed(ws)

		const response = await app.handle(req('/ws')).then((x) => x.text())
		expect(response).toBe('hi')

		app.stop()
	})

	it('should separate dynamic get from ws', async () => {
		const app = new Elysia()
			.ws('/ws/:id', {
				message() {}
			})
			.get('/ws/:id', () => 'hi')
			.listen(0)

		const ws = newWebsocket(app.server!, '/ws/1')

		await wsOpen(ws)
		await wsClosed(ws)

		const response = await app.handle(req('/ws/1')).then((x) => x.text())
		expect(response).toBe('hi')

		app.stop()
	})

	it('should separate dynamic all from ws', async () => {
		const app = new Elysia()
			.all('/ws/:id', () => 'hi')
			.ws('/ws/:id', {
				message() {}
			})
			.listen(0)

		const ws = newWebsocket(app.server!, '/ws/1')

		await wsOpen(ws)
		await wsClosed(ws)

		const response = await app.handle(req('/ws/1')).then((x) => x.text())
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
			.resolve(() => ({
				getUser() {
					return {
						id: '123',
						name: 'Jane Doe'
					} as const
				}
			}))
			.ws('/ws', {
				open(ws) {
					sessionId = ws.data.sessionId
					user = ws.data.getUser()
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

	it('call ping/pong', async () => {
		let pinged = false
		let ponged = false

		const app = new Elysia()
			.ws('/', {
				ping() {
					pinged = true
				},
				pong() {
					ponged = true
				},
				async message(ws) {
				}
			})
			.listen(0)

		const ws = new WebSocket(`ws://localhost:${app.server?.port}`)

		await new Promise<void>((resolve) => {
			ws.addEventListener('open', () => {
				ws.ping()
				ws.send('df')
				ws.pong()

				resolve()
			}, {
				once: true
			})
		})

		await Bun.sleep(3)

		expect(pinged).toBe(true)
		expect(ponged).toBe(true)
	})

	it('should match Upgrade header case-insensitively on static and dynamic routes', async () => {
		const sendUpgrade = (port: number, path: string, upgrade: string) =>
			new Promise<string>((resolve, reject) => {
				let response = ''
				let settled = false
				const finish = () => {
					if (settled) return
					settled = true
					resolve(response.split('\r\n')[0])
				}

				Bun.connect({
					hostname: '127.0.0.1',
					port,
					socket: {
						open(socket) {
							socket.write(
								`GET ${path} HTTP/1.1\r\n` +
									`Host: 127.0.0.1:${port}\r\n` +
									`Connection: Upgrade\r\n` +
									`Upgrade: ${upgrade}\r\n` +
									`Sec-WebSocket-Version: 13\r\n` +
									`Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`
							)
						},
						data(socket, chunk) {
							response += new TextDecoder().decode(chunk)
							if (response.includes('\r\n')) {
								finish()
								socket.end()
							}
						},
						error(_, error) {
							if (!settled) {
								settled = true
								reject(error)
							}
						},
						close() {
							finish()
						}
					}
				}).catch(reject)
			})

		const app = new Elysia()
			.ws('/ws', {
				message(ws, message) {
					ws.send(message)
				}
			})
			.ws('/ws-with-get', {
				message(ws, message) {
					ws.send(message)
				}
			})
			.get('/ws-with-get', () => 'hi')
			.ws('/ws/:id', {
				message(ws, message) {
					ws.send(message)
				}
			})
			.ws('/ws-with-get/:id', {
				message(ws, message) {
					ws.send(message)
				}
			})
			.get('/ws-with-get/:id', () => 'hi')
			.listen(0)

		try {
			const port = app.server!.port

			for (const path of [
				'/ws',
				'/ws-with-get',
				'/ws/1',
				'/ws-with-get/1'
			]) {
				for (const upgrade of ['websocket', 'WebSocket', 'WEBSOCKET']) {
					expect(await sendUpgrade(port, path, upgrade)).toStartWith(
						'HTTP/1.1 101'
					)
				}
			}

			expect(
				await app.handle(req('/ws-with-get')).then((x) => x.text())
			).toBe('hi')
			expect(
				await app.handle(req('/ws-with-get/1')).then((x) => x.text())
			).toBe('hi')
		} finally {
			await app.stop(true)
		}
	})
})
