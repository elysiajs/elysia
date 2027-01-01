import { describe, expect, it } from 'bun:test'
import { Elysia, type TraceProcess, type TraceEvent } from '../../src'
import { trace } from '../../src/plugin/trace'

describe('trace', () => {
	it('inherits plugin', async () => {
		const timeout = setTimeout(() => {
			throw new Error('Trace stuck')
		}, 1000)

		const a = new Elysia().use(trace()).trace('global', async ({ set }) => {
			set.headers['X-Powered-By'] = 'elysia'
			clearTimeout(timeout)
		})

		const app = new Elysia().use(a).get('/', () => 'hi')

		const response = await app.handle('/')

		expect(response.headers.get('X-Powered-By')).toBe('elysia')
		expect(response.status).toBe(200)
	})

	it('handle scoped instance', async () => {
		const timeout = setTimeout(() => {
			throw new Error('Trace stuck')
		}, 1000)

		const a = new Elysia().use(trace()).trace('global', async ({ set }) => {
			set.headers['X-Powered-By'] = 'elysia'
			clearTimeout(timeout)
		})

		const b = new Elysia().get('/scoped', () => 'hi')

		const app = new Elysia()
			.use(a)
			.use(b)
			.get('/', () => 'hi')

		const response = await app.handle('/scoped')

		expect(response.headers.get('X-Powered-By')).toBe('elysia')
		expect(response.status).toBe(200)
	})

	it('call all trace', async () => {
		const called = <string[]>[]

		const detectEvent =
			(event: TraceEvent) =>
			({ onStop }: TraceProcess<'begin'>) => {
				onStop(() => {
					called.push(event)
				})
			}

		const plugin = new Elysia()
			.use(trace())
			.trace(
				'plugin',
				({
					onRequest,
					onParse,
					onTransform,
					onBeforeHandle,
					onHandle,
					onAfterHandle,
					onMapResponse,
					onAfterResponse
				}) => {
					onRequest(detectEvent('request'))
					onParse(detectEvent('parse'))
					onTransform(detectEvent('transform'))
					onBeforeHandle(detectEvent('beforeHandle'))
					onHandle(detectEvent('handle'))
					onAfterHandle(detectEvent('afterHandle'))
					onMapResponse(detectEvent('mapResponse'))
					onAfterResponse(detectEvent('afterResponse'))

					onAfterResponse(() => {
						expect(called).toEqual([
							'request',
							'parse',
							'transform',
							'beforeHandle',
							'handle',
							'afterHandle',
							'mapResponse'
							// afterResponse is being called so we can't check it yet
						])
					})
				}
			)

		const app = new Elysia().use(plugin).get('/', 'hi')

		await app.handle('/')

		// wait for next tick
		await Bun.sleep(1)

		expect(called).toEqual([
			'request',
			'parse',
			'transform',
			'beforeHandle',
			'handle',
			'afterHandle',
			'mapResponse',
			'afterResponse'
		])
	})

	it("don't crash on composer", async () => {
		const called = <string[]>[]

		const detectEvent =
			(event: TraceEvent) =>
			({ onStop }: TraceProcess<'begin'>) => {
				onStop(() => {
					called.push(event)
				})
			}

		const plugin = new Elysia()
			.onRequest(() => {})
			.onTransform(() => {})
			.onError(() => {})
			.use(trace())
			.trace(
				'plugin',
				({
					onRequest,
					onParse,
					onTransform,
					onBeforeHandle,
					onHandle,
					onAfterHandle,
					onMapResponse,
					onAfterResponse
				}) => {
					onRequest(detectEvent('request'))
					onParse(detectEvent('parse'))
					onTransform(detectEvent('transform'))
					onBeforeHandle(detectEvent('beforeHandle'))
					onHandle(detectEvent('handle'))
					onAfterHandle(detectEvent('afterHandle'))
					onMapResponse(detectEvent('mapResponse'))
					onAfterResponse(detectEvent('afterResponse'))

					onAfterResponse(() => {
						expect(called).toEqual([
							'request',
							'parse',
							'transform',
							'beforeHandle',
							'handle',
							'afterHandle',
							'mapResponse'
							// afterResponse is being called so we can't check it yet
						])
					})
				}
			)

		const app = new Elysia().use(plugin).get('/', 'hi')

		await app.handle('/')

		// wait for next tick
		await Bun.sleep(1)

		expect(called).toEqual([
			'request',
			'parse',
			'transform',
			'beforeHandle',
			'handle',
			'afterHandle',
			'mapResponse',
			'afterResponse'
		])
	})

	it('handle local scope', async () => {
		let called = false

		const plugin = new Elysia().use(trace()).trace(() => {
			called = true
		})

		const parent = new Elysia().use(plugin)
		const main = new Elysia().use(parent).get('/', () => 'h')

		await main.handle('/')
		expect(called).toBe(false)

		await parent.handle('/')
		expect(called).toBe(false)

		await plugin.handle('/')
		expect(called).toBe(true)
	})

	it('handle scoped scope', async () => {
		let called = false

		const plugin = new Elysia().use(trace()).trace('plugin', () => {
			called = true
		})

		const parent = new Elysia().use(plugin)
		const main = new Elysia().use(parent).get('/', () => 'h')

		await main.handle('/')
		expect(called).toBe(false)

		await parent.handle('/')
		expect(called).toBe(true)

		await plugin.handle('/')
		expect(called).toBe(true)
	})

	it('handle global scope', async () => {
		let called = false

		const plugin = new Elysia().use(trace()).trace('global', () => {
			called = true
		})

		const parent = new Elysia().use(plugin)
		const main = new Elysia().use(parent).get('/', () => 'h')

		await main.handle('/')
		expect(called).toBe(true)

		await parent.handle('/')
		expect(called).toBe(true)

		await plugin.handle('/')
		expect(called).toBe(true)
	})

	it('handle as cast', async () => {
		let called = false

		const plugin = new Elysia().use(trace()).trace('plugin', () => {
			called = true
		})

		const parent = new Elysia().use(plugin).as('plugin')
		const main = new Elysia().use(parent).get('/', () => 'h')

		await main.handle('/')
		expect(called).toBe(true)

		await parent.handle('/')
		expect(called).toBe(true)

		await plugin.handle('/')
		expect(called).toBe(true)
	})

	it('deduplicate plugin when name is provided', () => {
		const a = new Elysia({ name: 'a' })
			.use(trace())
			.trace('global', () => {})
		const b = new Elysia().use(a)

		const app = new Elysia()
			.use(a)
			.use(a)
			.use(b)
			.use(b)
			.get('/', () => 'ok')

		expect(app.routes[0].hooks.trace.length).toBe(1)
	})

	it('report error thrown in lifecycle event', async () => {
		let isCalled = false

		const app = new Elysia()
			.use(trace())
			.trace(({ onBeforeHandle }) => {
				onBeforeHandle(({ onEvent }) => {
					onEvent(({ onStop }) => {
						onStop(({ error }) => {
							if (error) isCalled = true
							expect(error).toBeInstanceOf(Error)
						})
					})
				})
			})
			.get(
				'/',
				{
					beforeHandle() {
						throw new Error('A')
					}
				},
				() => 'ok'
			)

		await app.handle('/')

		expect(isCalled).toBeTrue()
	})

	it('report error return in lifecycle event unit', async () => {
		let isCalled = false

		const app = new Elysia()
			.use(trace())
			.trace(({ onBeforeHandle }) => {
				onBeforeHandle(({ onEvent }) => {
					onEvent(({ onStop }) => {
						onStop(({ error }) => {
							if (error) isCalled = true
							expect(error).toBeInstanceOf(Error)
						})
					})
				})
			})
			.get(
				'/',
				{
					beforeHandle() {
						return new Error('A')
					}
				},
				() => 'ok'
			)

		await app.handle('/')

		expect(isCalled).toBeTrue()
	})

	it('report error to parent group', async () => {
		let isCalled = false

		const app = new Elysia()
			.use(trace())
			.trace(({ onBeforeHandle }) => {
				onBeforeHandle(({ onStop }) => {
					onStop(({ error }) => {
						if (error) isCalled = true
						expect(error).toBeInstanceOf(Error)
					})
				})
			})
			.get(
				'/',
				{
					beforeHandle() {
						return new Error('A')
					}
				},
				() => 'ok'
			)

		await app.handle('/')

		expect(isCalled).toBeTrue()
	})

	it('report resolve parent error', async () => {
		let isCalled = false

		const app = new Elysia()
			.use(trace())
			.trace(({ onBeforeHandle }) => {
				onBeforeHandle(async ({ error: err }) => {
					const error = await err
					if (error) isCalled = true
					expect(error).toBeInstanceOf(Error)
				})
			})
			.get(
				'/',
				{
					beforeHandle() {
						return new Error('A')
					}
				},
				() => 'ok'
			)

		await app.handle('/')

		expect(isCalled).toBeTrue()
	})

	it('report error throw in handle', async () => {
		let isCalled = false

		const app = new Elysia()
			.use(trace())
			.trace(({ onHandle }) => {
				onHandle(({ onStop }) => {
					onStop(({ error }) => {
						if (error) isCalled = true
						expect(error).toBeInstanceOf(Error)
					})
				})
			})
			.get('/', () => {
				throw new Error('A')
			})

		await app.handle('/')

		expect(isCalled).toBeTrue()
	})

	it('report error return in handle', async () => {
		let isCalled = false

		const app = new Elysia()
			.use(trace())
			.trace(({ onHandle }) => {
				onHandle(({ onStop }) => {
					onStop(({ error }) => {
						if (error) isCalled = true
						expect(error).toBeInstanceOf(Error)
					})
				})
			})
			.get('/', () => {
				return new Error('A')
			})

		await app.handle('/')

		expect(isCalled).toBeTrue()
	})

	it('report route when using trace', async () => {
		let route: string | undefined

		const app = new Elysia()
			.use(trace())
			.trace(({ onHandle, context }) => {
				onHandle(({ onStop }) => {
					onStop(({ error }) => {
						route = context.route
						expect(error).toBeInstanceOf(Error)
					})
				})
			})
			.get('/id/:id', () => {
				throw new Error('A')
			})

		await app.handle('/id/1')

		expect(route).toBe('/id/:id')
	})

	it('resolve late (await-then-subscribe) event access', async () => {
		const done = Promise.withResolvers<void>()

		let name: string | undefined
		let endsAfterBegin = false
		let resolvedError: Error | null | undefined

		const app = new Elysia()
			.use(trace())
			.trace(async (t) => {
				// Late subscribers read the recorded event after the request finishes.
				await new Promise((resolve) => setTimeout(resolve, 20))

				const handle = await t.onHandle()
				name = handle.name
				endsAfterBegin = (await handle.end) >= handle.begin
				resolvedError = await handle.error

				done.resolve()
			})
			.get('/', function hi() {
				return 'hi'
			})

		const response = await app.handle('/')
		await expect(response.text()).resolves.toBe('hi')

		await done.promise

		expect(name).toBe('hi')
		expect(endsAfterBegin).toBe(true)
		expect(resolvedError).toBeNull()
	})

	it('report late-accessed error of a throwing lifecycle', async () => {
		const done = Promise.withResolvers<void>()

		let resolvedError: Error | null | undefined

		const app = new Elysia()
			.use(trace())
			.trace(async (t) => {
				await new Promise((resolve) => setTimeout(resolve, 20))

				// the error returned by a child lifecycle must still reach a
				// late subscriber through the recorded group error
				resolvedError = await (await t.onBeforeHandle()).error

				done.resolve()
			})
			.get(
				'/',
				{
					beforeHandle() {
						return new Error('A')
					}
				},
				() => 'ok'
			)

		await app.handle('/')
		await done.promise

		expect(resolvedError).toBeInstanceOf(Error)
	})

	it('defers stream for onHandle, and onAfterResponse', async () => {
		const order = <string[]>[]

		const app = new Elysia()
			.use(trace())
			.trace(({ onHandle, onAfterResponse }) => {
				onHandle(({ onStop }) => {
					onStop(({ error }) => {
						order.push('HANDLE')
					})
				})

				onAfterResponse(() => {
					order.push('AFTER')
				})
			})
			.get('/', async function* () {
				for (let i = 0; i < 5; i++) {
					yield `${i}`
					await Bun.sleep(1)
				}
			})

		expect(order).toEqual([])

		const response = await app.handle('/')
		expect(order).toEqual([])

		await response.text()
		expect(order).toEqual(['HANDLE', 'AFTER'])
	})

	it('reports real handle duration for a promise-returning plain handler', async () => {
		const { promise, resolve } = Promise.withResolvers<number>()

		const app = new Elysia()
			.use(trace())
			.trace(({ onHandle }) =>
				onHandle(({ onStop }) =>
					onStop(({ elapsed }) => {
						resolve(elapsed)
					})
				)
			)
			.get('/', () => new Promise((r) => setTimeout(() => r('x'), 25)))

		await app.handle('/')

		await expect(promise).resolves.toBeGreaterThan(5)
	})

	it('fires the onError trace span when a promise-returning plain handler rejects', async () => {
		const { promise, resolve } = Promise.withResolvers<void>()

		let errored = false

		const app = new Elysia()
			.use(trace())
			.trace(({ onError }) =>
				onError(() => {
					errored = true
					resolve()
				})
			)
			.get('/', () => Promise.reject(new Error('boom')))

		await app.handle('/')
		await promise

		expect(errored).toBe(true)
	})

	it('streams async generator when trace + app-level headers are set', async () => {
		const app = new Elysia()
			.use(trace())
			.trace(() => {})
			.headers({ 'x-powered-by': 'elysia' })
			.post('/', async function* () {
				yield '1'
				yield '2'
			})

		const response = await app.handle(
			new Request('http://localhost/', { method: 'POST' })
		)

		const text = await response.text()
		expect(text).toBe('12')
		expect(response.headers.get('content-type')).not.toContain(
			'application/json'
		)
	})

	it('streams async generator when trace + set.headers mutation in handler', async () => {
		const app = new Elysia()
			.use(trace())
			.trace(() => {})
			.post('/', async function* ({ set }) {
				set.headers['x-custom'] = 'yes'
				yield '1'
				yield '2'
			})

		const response = await app.handle(
			new Request('http://localhost/', { method: 'POST' })
		)

		const text = await response.text()
		expect(text).toBe('12')
		expect(response.headers.get('content-type')).not.toContain(
			'application/json'
		)
	})

	it('gives every process the lifecycle request id and its event', async () => {
		// a listener correlates a span with its request through `event.id`, and
		// tells which lifecycle it is in through `event.event`
		const lifecycleIds: string[] = []
		let seen: Record<string, string[]> = {}
		let events: Record<string, string[]> = {}
		let settled!: () => void

		const record = (
			name: string,
			process: { id: string; event: string }
		) => {
			;(seen[name] ??= []).push(process.id)
			;(events[name] ??= []).push(process.event)
		}

		const app = new Elysia()
			.use(trace())
			.trace(
				({
					id,
					onRequest,
					onBeforeHandle,
					onHandle,
					onAfterHandle,
					onAfterResponse,
					onError
				}) => {
					lifecycleIds.push(id)

					onRequest((event) => record('onRequest', event))
					onBeforeHandle((event) => {
						record('onBeforeHandle', event)
						event.onEvent((child) =>
							record('onBeforeHandle child', child)
						)
					})
					onHandle((event) => record('onHandle', event))
					onAfterHandle((event) => record('onAfterHandle', event))
					onError((event) => record('onError', event))
					onAfterResponse((event) => {
						record('onAfterResponse', event)
						settled()
					})
				}
			)
			.onBeforeHandle(function check() {})
			.get('/', () => 'hi')
			.get('/error', () => {
				throw new Error('boom')
			})

		const request = async (path: string) => {
			lifecycleIds.length = 0
			seen = {}
			events = {}

			const done = new Promise<void>((resolve) => (settled = resolve))
			await app.handle(path)
			await done

			return { id: lifecycleIds[0], seen, events }
		}

		const ok = await request('/')
		expect(ok.id).toBeString()
		expect(ok.id).not.toBe('')
		expect(ok.seen).toEqual({
			onRequest: [ok.id],
			onBeforeHandle: [ok.id],
			'onBeforeHandle child': [ok.id],
			onHandle: [ok.id],
			onAfterHandle: [ok.id],
			onAfterResponse: [ok.id]
		})
		// a child reports the event of the group it belongs to
		expect(ok.events).toEqual({
			onRequest: ['request'],
			onBeforeHandle: ['beforeHandle'],
			'onBeforeHandle child': ['beforeHandle'],
			onHandle: ['handle'],
			onAfterHandle: ['afterHandle'],
			onAfterResponse: ['afterResponse']
		})

		const failed = await request('/error')
		expect(failed.id).not.toBe(ok.id)
		expect(failed.seen.onError).toEqual([failed.id])
		expect(failed.seen.onAfterResponse).toEqual([failed.id])
		expect(failed.events.onError).toEqual(['error'])
		expect(failed.events.onAfterResponse).toEqual(['afterResponse'])
	})

	it('closes request trace child and phase when onRequest throws', async () => {
		const events: string[] = []

		const app = new Elysia()
			.use(trace())
			.trace(({ onRequest }) => {
				onRequest(({ onEvent, onStop }) => {
					onEvent((child) => {
						events.push('start')
						child.onStop(({ error }) =>
							events.push('child ' + (error?.message ?? 'ok'))
						)
					})
					onStop(({ error }) =>
						events.push('phase ' + (error?.message ?? 'ok'))
					)
				})
			})
			.onRequest(() => {
				throw new Error('boom')
			})
			.get('/', () => 'ok')

		const response = await app.handle(new Request('http://localhost/'))

		expect(response.status).toBe(500)
		expect(events).toEqual(['start', 'child boom', 'phase boom'])
	})
})
