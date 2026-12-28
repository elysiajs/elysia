import { describe, expect, it } from 'bun:test'

import { Elysia, t } from '../../src'
import { websocket } from '../../src/plugin/websocket'

describe('absorbed plain plugin route owner reparenting', () => {
	it('releases discarded plain child plugin instances after router build', async () => {
		let ref!: WeakRef<object>
		const app = new Elysia()

		;(() => {
			const plugin = new Elysia().get('/reparented', () => 'ok')
			ref = new WeakRef(plugin)
			app.use(plugin)
		})()

		void app.fetch
		for (let i = 0; i < 5; i++) Bun.gc(true)

		expect(ref.deref()).toBeUndefined()
		expect(
			await (await app.handle(new Request('http://localhost/reparented'))).text()
		).toBe('ok')
	})

	it('preserves behavior across nested plain plugins, models, cookies, macros, and later global hooks', async () => {
		const order: string[] = []
		const nested = new Elysia().use(
			new Elysia().get('/nested', () => 'nested')
		)
		const withModel = new Elysia().post(
			'/model',
			{ body: 'user' as any },
			({ body }) => body
		)
		const withCookie = new Elysia({
			cookie: { httpOnly: true }
		}).get('/cookie', ({ cookie: { token } }) => {
			token.value = 'abc'
			return 'ok'
		})
		const withMacro = new Elysia().get(
			'/macro',
			{ tag: true } as any,
			() => 'macro'
		)

		const app = new Elysia()
			.model({
				user: t.Object({ name: t.String() })
			})
			.macro({
				tag: {
					beforeHandle() {
						order.push('macro')
					}
				}
			})
			.use(nested)
			.use(withModel)
			.use(withCookie)
			.use(withMacro)
			.onBeforeHandle('global', () => {
				order.push('later-global')
			})
			.get('/after', () => 'after')

		expect(
			await (await app.handle(new Request('http://localhost/nested'))).text()
		).toBe('nested')

		const modelRes = await app.handle(
			new Request('http://localhost/model', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ name: 'elysia' })
			})
		)
		expect(modelRes.status).toBe(200)
		expect(await modelRes.json()).toEqual({ name: 'elysia' })

		const cookieRes = await app.handle(
			new Request('http://localhost/cookie')
		)
		expect(cookieRes.headers.get('set-cookie')).toContain('HttpOnly')

		order.length = 0
		expect(
			await (await app.handle(new Request('http://localhost/macro'))).text()
		).toBe('macro')
		expect(order).toEqual(['macro'])

		order.length = 0
		expect(
			await (await app.handle(new Request('http://localhost/after'))).text()
		).toBe('after')
		expect(order).toEqual(['later-global'])
	})

	it('keeps plain plugin WebSocket routes working after router build', () => {
		const wsPlugin = new Elysia()
			.use(websocket())
			.ws('/ws', {
				message(ws, message) {
					ws.send(message)
				}
			})

		const app = new Elysia().use(wsPlugin)
		void app.fetch
		expect(typeof (app as any)['~map']?.WS?.['/ws']).toBe('function')
		expect((app as any)['~routeTable']?.owner?.[0]).toBe(app)
	})
})
