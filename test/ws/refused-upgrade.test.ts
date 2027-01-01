import { describe, it, expect } from 'bun:test'
import { Elysia } from '../../src'
import { websocket } from '../../src/plugin/websocket'

// A refused upgrade is an HTTP answer. An access log in `afterResponse`, an
// error reporter in `onError` and a `derive` that opens a connection must see
// it as they see the same refusal on a GET route
const refuseOn = async (
	kind: 'get' | 'ws',
	app: any,
	beforeHandle: (context: any) => unknown = ({ status }) =>
		status(401, 'nope')
) => {
	if (kind === 'get') app.get('/', { beforeHandle }, () => 'x')
	else app.use(websocket()).ws('/', { beforeHandle, message() {} })

	const response: Response = await app.handle('/', {
		headers: { upgrade: 'websocket' }
	})
	const body = await response.text()
	// `afterResponse` and the release run after the answer
	await Bun.sleep(5)

	return [response.status, body]
}

const withDisposable = (log: string[]) =>
	new Elysia().derive(() => ({
		db: { [Symbol.dispose]: () => void log.push('dispose') }
	}))

describe('refused WebSocket upgrade, same as a GET route', () => {
	for (const kind of ['get', 'ws'] as const) {
		it(`${kind}: runs afterResponse and defer, then releases`, async () => {
			const log: string[] = []
			const app = withDisposable(log).onAfterResponse(({ set }) => {
				log.push(`afterResponse ${set.status}`)
			})

			expect(
				await refuseOn(kind, app, ({ status, defer }) => {
					defer(() => log.push('deferred'))
					return status(401, 'nope')
				})
			).toEqual([401, 'nope'])
			expect(log).toEqual(['afterResponse 401', 'deferred', 'dispose'])
		})

		it(`${kind}: keeps a derived value open for an async mapResponse`, async () => {
			const log: string[] = []
			const app = withDisposable(log).mapResponse(async () => {
				await Bun.sleep(1)
				log.push('mapped')
			})

			await refuseOn(kind, app)

			expect(log).toEqual(['mapped', 'dispose'])
		})

		it(`${kind}: hands a failing mapResponse to onError`, async () => {
			const seen: string[] = []
			const app = new Elysia()
				.onError(({ error }) => {
					seen.push((error as Error).message)
				})
				.mapResponse(async () => {
					if (!seen.length) throw new Error('map failed')
				})

			expect((await refuseOn(kind, app))[0]).toBe(500)
			expect(seen).toEqual(['map failed'])
		})
	}
})

describe('upgrade hook that refuses', () => {
	// it opened the socket, with the fields of the answer as headers
	for (const [name, status, upgrade] of [
		['status()', 401, ({ status }: any) => status(401, 'nope')],
		['async status()', 401, async ({ status }: any) => status(401)],
		['Response', 403, () => new Response('no', { status: 403 })],
		['Error', 500, () => new Error('no')]
	] as const)
		it(`answers a returned ${name}`, async () => {
			const app = new Elysia()
				.use(websocket())
				.ws('/', { upgrade, message() {} })
				.listen(0)

			try {
				const response = await fetch(app.server!.url, {
					headers: {
						upgrade: 'websocket',
						connection: 'Upgrade',
						'sec-websocket-version': '13',
						'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ=='
					}
				})

				expect(response.status).toBe(status)
			} finally {
				await app.stop(true)
			}
		})
})
