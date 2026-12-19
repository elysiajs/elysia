import { describe, expect, it } from 'bun:test'

import { Elysia, t } from '../../src'
import { newWebsocket, wsClosed, wsMessage, wsOpen } from './utils'

const exchange = async (
	app: Elysia<any, any, any, any, any, any, any>,
	frame: string
) => {
	const ws = newWebsocket(app.server!)
	await wsOpen(ws)

	const message = wsMessage(ws)
	ws.send(frame)
	const { data } = await message

	await wsClosed(ws)

	return data
}

// A route that declares a string body compares the frame with strings: a
// frame parsed into a number, a boolean or an object can't be told apart from
// the text the client sent
describe('WebSocket string body', () => {
	it.each(['42', 'true', 'null', '{"a":1}', '"quoted"'])(
		'receive %s as it was sent',
		async (frame) => {
			const app = new Elysia()
				.ws('/ws', {
					body: t.String(),
					message(ws, message) {
						ws.send(JSON.stringify([typeof message, message]))
					}
				})
				.listen(0)

			expect(await exchange(app, frame)).toBe(
				JSON.stringify(['string', frame])
			)

			await app.stop()
		}
	)

	it('still parse a frame for other bodies', async () => {
		const app = new Elysia()
			.ws('/ws', {
				body: t.Number(),
				message(ws, message) {
					ws.send(JSON.stringify([typeof message, message]))
				}
			})
			.listen(0)

		expect(await exchange(app, '42')).toBe(JSON.stringify(['number', 42]))

		await app.stop()
	})

	it('still parse a frame without a body schema', async () => {
		const app = new Elysia()
			.ws('/ws', {
				message(ws, message) {
					ws.send(JSON.stringify([typeof message, message]))
				}
			})
			.listen(0)

		expect(await exchange(app, '{"a":1}')).toBe(
			JSON.stringify(['object', { a: 1 }])
		)

		await app.stop()
	})

	it('still run a custom parse', async () => {
		const app = new Elysia()
			.ws('/ws', {
				body: t.String(),
				parse: (_, message) => `parsed:${message}`,
				message(ws, message) {
					ws.send(message)
				}
			})
			.listen(0)

		expect(await exchange(app, '42')).toBe('parsed:42')

		await app.stop()
	})
})
