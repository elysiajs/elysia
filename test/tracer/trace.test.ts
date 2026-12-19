import { describe, expect, it } from 'bun:test'
import {
	Elysia,
	type TraceProcess,
	type TraceEvent,
	type TraceListener
} from '../../src'
import { delay, req } from '../utils'

describe('trace', () => {
	it('inherits plugin', async () => {
		const timeout = setTimeout(() => {
			throw new Error('Trace stuck')
		}, 1000)

		const a = new Elysia().trace({ as: 'global' }, async ({ set }) => {
			set.headers['X-Powered-By'] = 'elysia'
			clearTimeout(timeout)
		})

		const app = new Elysia().use(a).get('/', () => 'hi')

		const response = await app.handle(req('/'))

		expect(response.headers.get('X-Powered-By')).toBe('elysia')
		expect(response.status).toBe(200)
	})

	it('handle scoped instance', async () => {
		const timeout = setTimeout(() => {
			throw new Error('Trace stuck')
		}, 1000)

		const a = new Elysia().trace({ as: 'global' }, async ({ set }) => {
			set.headers['X-Powered-By'] = 'elysia'
			clearTimeout(timeout)
		})

		const b = new Elysia().get('/scoped', () => 'hi')

		const app = new Elysia()
			.use(a)
			.use(b)
			.get('/', () => 'hi')

		const response = await app.handle(req('/scoped'))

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

		const plugin = new Elysia().trace(
			{ as: 'scoped' },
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

		await app.handle(req('/'))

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
			.trace(
				{ as: 'scoped' },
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

		await app.handle(req('/'))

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

		const plugin = new Elysia().trace(() => {
			called = true
		})

		const parent = new Elysia().use(plugin)
		const main = new Elysia().use(parent).get('/', () => 'h')

		await main.handle(req('/'))
		expect(called).toBe(false)

		await parent.handle(req('/'))
		expect(called).toBe(false)

		await plugin.handle(req('/'))
		expect(called).toBe(true)
	})

	it('handle scoped scope', async () => {
		let called = false

		const plugin = new Elysia().trace({ as: 'scoped' }, () => {
			called = true
		})

		const parent = new Elysia().use(plugin)
		const main = new Elysia().use(parent).get('/', () => 'h')

		await main.handle(req('/'))
		expect(called).toBe(false)

		await parent.handle(req('/'))
		expect(called).toBe(true)

		await plugin.handle(req('/'))
		expect(called).toBe(true)
	})

	it('handle global scope', async () => {
		let called = false

		const plugin = new Elysia().trace({ as: 'global' }, () => {
			called = true
		})

		const parent = new Elysia().use(plugin)
		const main = new Elysia().use(parent).get('/', () => 'h')

		await main.handle(req('/'))
		expect(called).toBe(true)

		await parent.handle(req('/'))
		expect(called).toBe(true)

		await plugin.handle(req('/'))
		expect(called).toBe(true)
	})

	it('handle as cast', async () => {
		let called = false

		const plugin = new Elysia().trace({ as: 'scoped' }, () => {
			called = true
		})

		const parent = new Elysia().use(plugin).as('scoped')
		const main = new Elysia().use(parent).get('/', () => 'h')

		await main.handle(req('/'))
		expect(called).toBe(true)

		await parent.handle(req('/'))
		expect(called).toBe(true)

		await plugin.handle(req('/'))
		expect(called).toBe(true)
	})

	it('deduplicate plugin when name is provided', () => {
		const a = new Elysia({ name: 'a' }).trace({ as: 'global' }, () => {})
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
			.get('/', () => 'ok', {
				beforeHandle() {
					throw new Error('A')
				}
			})

		await app.handle(req('/'))

		expect(isCalled).toBeTrue()
	})

	it('report error return in lifecycle event', async () => {
		let isCalled = false

		const app = new Elysia()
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
			.get('/', () => 'ok', {
				beforeHandle() {
					return new Error('A')
				}
			})

		await app.handle(req('/'))

		expect(isCalled).toBeTrue()
	})

	it('report error to parent group', async () => {
		let isCalled = false

		const app = new Elysia()
			.trace(({ onBeforeHandle }) => {
				onBeforeHandle(({ onStop }) => {
					onStop(({ error }) => {
						if (error) isCalled = true
						expect(error).toBeInstanceOf(Error)
					})
				})
			})
			.get('/', () => 'ok', {
				beforeHandle() {
					return new Error('A')
				}
			})

		await app.handle(req('/'))

		expect(isCalled).toBeTrue()
	})

	it('report resolve parent error', async () => {
		let isCalled = false

		const app = new Elysia()
			.trace(({ onBeforeHandle }) => {
				onBeforeHandle(async ({ error: err }) => {
					const error = await err
					if (error) isCalled = true
					expect(error).toBeInstanceOf(Error)
				})
			})
			.get('/', () => 'ok', {
				beforeHandle() {
					return new Error('A')
				}
			})

		await app.handle(req('/'))

		expect(isCalled).toBeTrue()
	})

	it('report error return in lifecycle event', async () => {
		let isCalled = false

		const app = new Elysia()
			.trace(({ onBeforeHandle }) => {
				onBeforeHandle(({ onStop }) => {
					onStop(({ error }) => {
						if (error) isCalled = true
						expect(error).toBeInstanceOf(Error)
					})
				})
			})
			.get('/', () => 'ok', {
				beforeHandle() {
					return new Error('A')
				}
			})

		await app.handle(req('/'))

		expect(isCalled).toBeTrue()
	})

	it('report error throw in handle', async () => {
		let isCalled = false

		const app = new Elysia()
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

		await app.handle(req('/'))

		expect(isCalled).toBeTrue()
	})

	it('report error return in handle', async () => {
		let isCalled = false

		const app = new Elysia()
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

		await app.handle(req('/'))

		expect(isCalled).toBeTrue()
	})

	it('report error throw in handle', async () => {
		let isCalled = false

		const app = new Elysia()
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

		await app.handle(req('/'))

		expect(isCalled).toBeTrue()
	})

	it('report route when using trace', async () => {
		let route: string | undefined

		const app = new Elysia()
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

		await app.handle(req('/id/1'))

		expect(route).toBe('/id/:id')
	})

	it('defers stream for onHandle, and onAfterResponse', async () => {
		const order = <string[]>[]

		const app = new Elysia()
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
					await delay(1)
				}
			})

		expect(order).toEqual([])

		const response = await app.handle(req('/'))
		expect(order).toEqual([])

		await response.text()
		expect(order).toEqual(['HANDLE', 'AFTER'])
	})

	it('runs once per request with all events when served by listen', async () => {
		// A trace pairs events inside one callback, e.g. a timer started in
		// onRequest and stopped in onAfterResponse. If the Bun route handler
		// calls the trace again for later events, that pairing breaks
		const calls: string[][] = []

		const app = new Elysia()
			.trace(
				({ onRequest, onBeforeHandle, onHandle, onAfterResponse }) => {
					const events: string[] = []
					calls.push(events)
					onRequest(() => events.push('request'))
					onBeforeHandle(() => events.push('beforeHandle'))
					onHandle(() => events.push('handle'))
					onAfterResponse(() => events.push('afterResponse'))
				}
			)
			.get('/', () => 'ok', { beforeHandle() {} })
			.listen(0)

		await fetch(`http://localhost:${app.server!.port}/`)
		await delay(50)
		await app.stop()

		expect(calls).toEqual([
			['request', 'beforeHandle', 'handle', 'afterResponse']
		])
	})

	it("gives a plugin's local trace its own route's events", async () => {
		// Each route reuses the trace listeners the app created for the
		// request. A plugin's local trace isn't one of them, so it must not
		// pick up the parent's listener just because it sits at the same index
		const log: string[] = []
		const tracer =
			(name: string) =>
			({ onHandle }: { onHandle: TraceListener }) => {
				onHandle(() => log.push(name))
			}

		const plugin = new Elysia()
			.trace(tracer('plugin'))
			.get('/plugin', () => 'ok')

		const app = new Elysia().use(plugin).trace(tracer('parent')).listen(0)

		await app.handle(req('/plugin'))
		await fetch(`http://localhost:${app.server!.port}/plugin`)
		await app.stop()

		// once from app.handle(), once from listen()
		expect(log).toEqual(['plugin', 'plugin'])
	})

	// I have nothing but my burger and I want nothing more
	it("runs a plugin's local trace once per request", async () => {
		// The app didn't create this trace's listeners, so the route has to
		// keep them for afterResponse. Otherwise handle and afterResponse
		// land in two separate calls and can't be paired
		const calls: string[][] = []

		const plugin = new Elysia()
			.trace(({ onHandle, onAfterResponse }) => {
				const events: string[] = []
				calls.push(events)
				onHandle(() => events.push('handle'))
				onAfterResponse(() => events.push('afterResponse'))
			})
			.get('/plugin', () => 'ok')

		const app = new Elysia().trace(() => {}).use(plugin)

		await app.handle(req('/plugin'))
		await delay(50)

		expect(calls).toEqual([['handle', 'afterResponse']])
	})

	it('gives each copy of a plugin used twice its own trace call', async () => {
		// An unnamed plugin isn't deduplicated, so its global trace is
		// registered twice with the same function. Each copy must get its
		// own listeners, not both write to the first one
		let calls = 0
		const log: number[] = []

		const plugin = new Elysia().trace({ as: 'global' }, ({ onHandle }) => {
			const call = ++calls
			onHandle(() => log.push(call))
		})

		const app = new Elysia()
			.use(plugin)
			.use(plugin)
			.get('/', () => 'ok')

		await app.handle(req('/'))

		expect(log).toEqual([1, 2])
	})
})
