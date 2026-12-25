import { afterAll, describe, expect, it } from 'bun:test'

import { Elysia } from '../../src'
import { websocket } from '../../src/plugin/websocket'
import { newWebsocket, wsClosed, wsMessage, wsOpen } from '../ws/utils'

// `store` is typed `{}` before any `.state()`, and 1.x had an object there
describe('store without .state()', () => {
	const count = ({ store }: any) => (store.count = (store.count ?? 0) + 1)

	for (const [name, make] of [
		['a bare app', () => new Elysia()],
		['an app with a decorator', () => new Elysia().decorate('a', 1)]
	] as const)
		it(`is one object per app for ${name}`, async () => {
			const first = make()
				.onRequest((c) => void count(c))
				.get('/', count)
			const second = make().get('/', count)

			expect(await first.handle('/').then((r) => r.text())).toBe('2')
			expect(await first.handle('/').then((r) => r.text())).toBe('4')
			expect(await second.handle('/').then((r) => r.text())).toBe('1')
		})

	it('reaches an error hook', async () => {
		const app = new Elysia().onError(
			({ store }: any) => store.reason ?? 'none'
		)

		expect(await app.handle('/').then((r) => r.text())).toBe('none')
	})

	const app = new Elysia()
		.use(websocket())
		.get('/', count)
		.ws('/ws', { message: ({ store }: any) => String(store.count) })
	afterAll(() => app.stop(true))

	it('is shared with WebSocket routes', async () => {
		app.listen(0)
		await fetch(app.server!.url)

		const ws = newWebsocket(app.server!)
		await wsOpen(ws)
		const reply = wsMessage(ws)
		ws.send('')

		expect((await reply).data).toBe('1')
		await wsClosed(ws)
	})
})
