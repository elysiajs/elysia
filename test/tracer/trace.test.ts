import { describe, expect, it } from 'bun:test'
import {
	Elysia,
	type TraceProcess,
	type TraceEvent,
	type TraceHandler
} from '../../src'
import { delay, req } from '../utils'

const createTraceRecorder = () => {
	const calls: { name: string; events: string[] }[] = []

	const tracer =
		(name: string): TraceHandler =>
		({ onRequest, onHandle, onAfterResponse, onError }) => {
			const events: string[] = []
			calls.push({ name, events })

			onRequest(() => {
				events.push('request')
			})
			onHandle(() => {
				events.push('handle')
			})
			onAfterResponse(() => {
				events.push('afterResponse')
			})
			onError(() => {
				events.push('error')
			})
		}

	return { calls, tracer }
}

const createRawTraceRecorder = () => {
	const state = { calls: 0, spans: <string[][]>[] }
	const unused = () => ({
		resolveChild: () => () => {},
		resolve() {}
	})

	const raw: TraceHandler = () => {
		const events: string[] = []
		state.calls++
		state.spans.push(events)

		const record = (name: string) => () => {
			events.push(name)
			return {
				resolveChild: () => () => {},
				resolve() {}
			}
		}

		return {
			request: record('request'),
			parse: unused,
			transform: unused,
			beforeHandle: unused,
			handle: record('handle'),
			afterHandle: unused,
			error: unused,
			mapResponse: unused,
			afterResponse: record('afterResponse')
		}
	}

	return { state, raw }
}

const requestTrace = async (app: any, useServer: boolean) => {
	if (!useServer) {
		const response = await app.handle(req('/'))
		await delay(10)

		return response
	}

	app.listen(0)

	try {
		const response = await fetch(`http://localhost:${app.server.port}/`)
		await delay(10)

		return response
	} finally {
		await app.stop()
	}
}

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

	it('matches cached listeners to their trace handler', async () => {
		for (const precompile of [false, true])
			for (const useServer of [false, true]) {
				const { calls, tracer } = createTraceRecorder()
				const app = new Elysia({ precompile }).use(
					new Elysia()
						.trace(tracer('local'))
						.trace({ as: 'scoped' }, tracer('scoped'))
						.get('/', () => 'ok')
				)

				const response = await requestTrace(app, useServer)

				expect(response.status).toBe(200)
				expect(calls).toEqual([
					{
						name: 'scoped',
						events: ['request', 'handle', 'afterResponse']
					},
					{ name: 'local', events: ['handle', 'afterResponse'] }
				])
			}
	})

	it('reuses raw trace resolvers registered with on', async () => {
		for (const precompile of [false, true])
			for (const useServer of [false, true]) {
				const { state, raw } = createRawTraceRecorder()
				const app = new Elysia({ precompile })
					.on('trace', raw)
					.get('/', () => 'ok')

				const response = await requestTrace(app, useServer)

				expect(response.status).toBe(200)
				expect(state.calls).toBe(1)
				expect(state.spans).toEqual([
					['request', 'handle', 'afterResponse']
				])
			}
	})

	it('separates identical functions in different registrations', async () => {
		for (const precompile of [false, true])
			for (const target of ['plugin', 'route'] as const)
				for (const useServer of [false, true]) {
					const { state, raw } = createRawTraceRecorder()
					let app: any

					if (target === 'plugin') {
						const plugin = new Elysia()
							.on('trace', raw)
							.get('/', () => 'ok')
						app = new Elysia({ precompile })
							.use(plugin)
							.on('trace', raw)
					} else
						app = new Elysia({ precompile })
							.get('/', () => 'ok', { trace: raw } as any)
							.on('trace', raw)

					const response = await requestTrace(app, useServer)

					expect(response.status).toBe(200)
					expect(state.calls).toBe(2)
					expect(state.spans).toEqual([
						['request'],
						['handle', 'afterResponse']
					])
				}
	})

	it('accepts raw trace function entries', async () => {
		for (const precompile of [false, true])
			for (const useServer of [false, true])
				for (const target of ['app', 'route', 'both'] as const) {
					const { raw } = createRawTraceRecorder()
					const app = new Elysia({ precompile }).get('/', () => 'ok')

					if (target !== 'route') app.event.trace = [raw] as any
					if (target !== 'app')
						app.router.history[0].hooks.trace = [raw] as any

					const response = await requestTrace(app, useServer)

					expect(response.status).toBe(200)
				}
	})

	it('reuses listeners when map hooks replace context', async () => {
		for (const precompile of [false, true])
			for (const outcome of ['success', 'error'] as const)
				for (const kind of ['mapDerive', 'mapResolve'] as const)
					for (const useServer of [false, true]) {
						const { calls, tracer } = createTraceRecorder()
						let app: any = new Elysia({ precompile }).trace(
							tracer('trace')
						)

						if (kind === 'mapDerive')
							app = app
								.derive(() => ({ value: 'ok' }))
								.mapDerive((derivatives: object) => ({
									...derivatives
								}))
						else
							app = app
								.resolve(() => ({ value: 'ok' }))
								.mapResolve((resolvers: object) => ({
									...resolvers
								}))

						app = app.get('/', () => {
							if (outcome === 'error') throw new Error('boom')

							return 'ok'
						})

						const response = await requestTrace(app, useServer)

						expect(response.status).toBe(
							outcome === 'error' ? 500 : 200
						)
						expect(calls).toEqual([
							{
								name: 'trace',
								events:
									outcome === 'error'
										? [
												'request',
												'handle',
												'error',
												'afterResponse'
											]
										: ['request', 'handle', 'afterResponse']
							}
						])
					}
	})

	it('inherits context for traces registered after routes', async () => {
		for (const precompile of [false, true])
			for (const kind of ['mapDerive', 'mapResolve'] as const)
				for (const useServer of [false, true]) {
					const { calls, tracer } = createTraceRecorder()
					let app: any = new Elysia({ precompile })

					if (kind === 'mapDerive')
						app = app
							.derive(() => ({ value: 'ok' }))
							.mapDerive((derivatives: object) => ({
								...derivatives
							}))
					else
						app = app
							.resolve(() => ({ value: 'ok' }))
							.mapResolve((resolvers: object) => ({
								...resolvers
							}))

					app = app
						.get('/', () => {
							throw new Error('boom')
						})
						.trace(tracer('late'))

					const response = await requestTrace(app, useServer)

					expect(response.status).toBe(500)
					expect(calls).toEqual([
						{ name: 'late', events: ['request', 'afterResponse'] }
					])
				}
	})

	it('keeps app traces available when a route has fewer traces', async () => {
		for (const precompile of [false, true])
			for (const useServer of [false, true]) {
				const { calls, tracer } = createTraceRecorder()
				const app = new Elysia({ precompile })
					.trace(tracer('A'))
					.use(
						new Elysia().trace(tracer('local')).get('/', () => 'ok')
					)
					.trace(tracer('B'))
					.trace(tracer('C'))

				const response = await requestTrace(app, useServer)

				expect(response.status).toBe(200)
				expect(calls).toEqual([
					{
						name: 'A',
						events: ['request', 'handle', 'afterResponse']
					},
					{ name: 'B', events: ['request'] },
					{ name: 'C', events: ['request'] },
					{ name: 'local', events: ['handle', 'afterResponse'] }
				])
			}
	})

	it('separates local traces from app traces added after compilation', async () => {
		for (const precompile of [false, true])
			for (const useServer of [false, true]) {
				const { calls, tracer } = createTraceRecorder()
				const app = new Elysia({ precompile })
					.use(
						new Elysia().trace(tracer('local')).get('/', () => 'ok')
					)
					.trace(tracer('app'))

				const response = await requestTrace(app, useServer)

				expect(response.status).toBe(200)
				expect(calls).toEqual([
					{ name: 'app', events: ['request'] },
					{ name: 'local', events: ['handle', 'afterResponse'] }
				])
			}
	})

	it('reuses a plugin local listener for afterResponse', async () => {
		for (const useServer of [false, true]) {
			const calls: string[][] = []
			const plugin = new Elysia()
				.trace(({ onHandle, onAfterResponse }) => {
					const events: string[] = []
					calls.push(events)
					onHandle(() => {
						events.push('handle')
					})
					onAfterResponse(() => {
						events.push('afterResponse')
					})
				})
				.get('/', () => 'ok')
			const app = new Elysia().trace(() => {}).use(plugin)

			const response = await requestTrace(app, useServer)

			expect(response.status).toBe(200)
			expect(calls).toEqual([['handle', 'afterResponse']])
		}
	})

	it('gives repeated plugin traces separate listeners', async () => {
		for (const useServer of [false, true]) {
			let listeners = 0
			const calls: number[] = []
			const plugin = new Elysia().trace(
				{ as: 'global' },
				({ onHandle }) => {
					const listener = ++listeners
					onHandle(() => {
						calls.push(listener)
					})
				}
			)
			const app = new Elysia()
				.use(plugin)
				.use(plugin)
				.get('/', () => 'ok')

			const response = await requestTrace(app, useServer)

			expect(response.status).toBe(200)
			expect(calls).toEqual([1, 2])
		}
	})
})
