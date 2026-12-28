import { describe, expect, it } from 'bun:test'

import { Elysia, status, t } from '../../src'
import { websocket } from '../../src/plugin/websocket'
import { newWebsocket, wsClosed, wsMessage, wsOpen } from './utils'

// A status frame is validated and redacted by the schema of the status it
// carries: a named code by its number, a numeric string by its number
describe('WebSocket response schema picked by status', () => {
	it('redacts a status frame by the schema of its status', async () => {
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				response: {
					200: t.String(),
					201: t.Object({ a: t.String() }),
					404: t.Object({ a: t.String() })
				},
				message({ body }: any): any {
					const leaky = { a: 'x', leak: 'secret' }

					if (body === 'named') return status('Created', leaky)
					if (body === 'number') return status(404, leaky)
					return status('404' as any, leaky)
				}
			})
			.listen(0)

		const ws = newWebsocket(app.server!)
		await wsOpen(ws)

		try {
			for (const [body, code] of [
				['named', 201],
				['number', 404],
				['string', '404']
			] as const) {
				const m = wsMessage(ws)
				ws.send(body)

				expect(JSON.parse((await m).data as string)).toEqual({
					status: code,
					error: { a: 'x' }
				})
			}
		} finally {
			await wsClosed(ws)
			app.stop()
		}
	})

	const reply = async (route: object) => {
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', route as any)
			.listen(0)
		const ws = newWebsocket(app.server!)
		await wsOpen(ws)

		try {
			const message = wsMessage(ws)
			ws.send('x')

			return JSON.parse((await message).data as string)
		} finally {
			await wsClosed(ws)
			app.stop()
		}
	}

	const failing = {
		error: ({ error }: any) => ({ error: error.message, leak: 'secret' }),
		message() {
			throw new Error('db down')
		}
	}

	// A failure does not have the shape of a normal message: the client got a
	// validation error in place of what the hook answered
	it('sends what an error hook returns, not checked as a 200', async () => {
		expect(
			await reply({ response: t.Object({ ok: t.Boolean() }), ...failing })
		).toEqual({ error: 'db down', leak: 'secret' })
	})

	it('redacts what an error hook returns by the 500 schema', async () => {
		expect(
			await reply({
				response: {
					200: t.Object({ ok: t.Boolean() }),
					500: t.Object({ error: t.String() })
				},
				...failing
			})
		).toEqual({ error: 'db down' })
	})

	// a guard may declare only the 401 its routes share
	it('does not check a message by an error status schema', async () => {
		expect(
			await reply({
				response: { 401: t.Object({ reason: t.String() }) },
				message: () => ({ ok: true })
			})
		).toEqual({ ok: true })
	})
})
