import { describe, expect, it, spyOn } from 'bun:test'
import { Elysia, ParseError, status, t } from '../../src'
import { collectNativeRoutes } from '../../src/adapter/bun'
import { defaultAdapter } from '../../src/adapter/constants'
import { WebStandardAdapter } from '../../src/adapter/web-standard'
import { createContext } from '../../src/context'
import { Compiled, createAotFingerprint } from '../../src/compile/aot'
import {
	endHandlerCapture,
	endValidatorCapture
} from '../../src/compile/aot-capture'
import {
	replayHandler,
	routeShape
} from '../../src/compile/handler/route-shape'
import { Validator } from '../../src/validator'
import {
	materialise,
	materialiseHandlers,
	registerManifest
} from '../aot/_manifest'

const syncStandard = <T>(
	fn: (v: unknown) => { value: T } | { issues: { message: string }[] }
) => ({
	'~standard': {
		version: 1 as const,
		vendor: 'test',
		validate: fn
	}
})

describe('LeanContext, onError, default headers, and widened tail regressions', () => {
	it('keeps LeanContext active with global onError and materializes set lazily on error', async () => {
		const compactApp = new Elysia()
			.onError(({ error, set }) => {
				set.status = 418
				set.headers['x-error'] = 'caught'
				return { caught: (error as Error).message }
			})
			.get('/ok/:id', ({ params }) => ({ id: params.id }))
			.get('/boom/:id', ({ params }) => {
				if (params.id === '0') throw new Error('bad-id')
				return { id: params.id }
			})
			.listen({ port: 0, hostname: '127.0.0.1' })

		try {
			const base = `http://127.0.0.1:${compactApp.server!.port}`

			const ok1 = await fetch(`${base}/ok/42`)
			expect(ok1.status).toBe(200)
			expect(ok1.headers.get('x-error')).toBeNull()
			expect(await ok1.json()).toEqual({ id: '42' })
			expect((compactApp['compiled']?.[0] as any)?.['~lean']).toBe(true)

			const boom = await fetch(`${base}/boom/0`)
			expect(boom.status).toBe(418)
			expect(boom.headers.get('x-error')).toBe('caught')
			expect(await boom.json()).toEqual({ caught: 'bad-id' })
			expect((compactApp['compiled']?.[1] as any)?.['~lean']).toBe(true)

			const ok2 = await fetch(`${base}/boom/7`)
			expect(ok2.status).toBe(200)
			expect(ok2.headers.get('x-error')).toBeNull()
			expect(await ok2.json()).toEqual({ id: '7' })
		} finally {
			await compactApp.stop(true)
		}

		// With app-level default headers + global onError, error hooks still get
		// mutable headers and never leak into subsequent happy requests
		const hdrApp = new Elysia()
			.headers({ 'x-default': 'base' })
			.onError(({ error, set }) => {
				set.status = 418
				set.headers['x-error'] = 'caught'
				return { caught: (error as Error).message }
			})
			.get('/boom/:id', ({ params }) => {
				if (params.id === '0') throw new Error('bad-id')
				return { id: params.id }
			})
			.listen({ port: 0, hostname: '127.0.0.1' })

		try {
			const base = `http://127.0.0.1:${hdrApp.server!.port}`

			const boom = await fetch(`${base}/boom/0`)
			expect(boom.status).toBe(418)
			expect(boom.headers.get('x-default')).toBe('base')
			expect(boom.headers.get('x-error')).toBe('caught')
			expect(await boom.json()).toEqual({ caught: 'bad-id' })

			const ok = await fetch(`${base}/boom/7`)
			expect(ok.status).toBe(200)
			expect(ok.headers.get('x-default')).toBe('base')
			expect(ok.headers.get('x-error')).toBeNull()
			expect(await ok.json()).toEqual({ id: '7' })
		} finally {
			await hdrApp.stop(true)
		}
	})

	it('keeps compact signed-cookie routes working on Bun native lane', async () => {
		const app = new Elysia({
			cookie: { secrets: 'k', sign: ['session'] }
		})
			.get('/user/:id', ({ params }) => params.id)
			.listen({ port: 0, hostname: '127.0.0.1' })

		try {
			const res = await fetch(
				`http://127.0.0.1:${app.server!.port}/user/42`
			)
			expect(res.status).toBe(200)
			expect(await res.text()).toBe('42')
		} finally {
			await app.stop(true)
		}
	})

	it('keeps constructor non-enumerable on Context prototype', async () => {
		let seenKeys: string[] = []
		const app = new Elysia()
			.headers({ 'x-frame-options': 'DENY' })
			.get('/keys', (c) => {
				seenKeys = []
				for (const k in c) seenKeys.push(k)
				return 'ok'
			})

		const res = await app.handle(new Request('http://e.ly/keys'))
		expect(res.status).toBe(200)
		expect(seenKeys).not.toContain('constructor')
	})

	it('awaits status(200, promise) with sync Standard Schema query and TypeBox response validator', async () => {
		const qSchema = syncStandard((v: any) => ({
			value: { n: Number(v?.n ?? 0) }
		}))
		const app = new Elysia().get(
			'/s',
			{
				query: qSchema as any,
				response: { 200: t.Object({ n: t.Number() }) }
			},
			({ query }: any) => status(200, Promise.resolve({ n: query.n }))
		)

		const res = await app.handle(new Request('http://e.ly/s?n=7'))
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ n: 7 })
	})

	it('handles async inline routes, returned Errors, rejections, and default headers on Bun native lane', async () => {
		const app = new Elysia()
			.headers({ 'x-def': '1' })
			.get('/str', async () => 'async-ok')
			.get('/json/:id', async ({ params, query }) => ({
				id: params.id,
				q: query.q
			}))
			.get('/ret-err', async () => new Error('boom-ret'))
			.get('/rej', async () => {
				throw new Error('boom-rej')
			})
			.get('/st', async () => status(201, { created: true }))
			.listen({ port: 0, hostname: '127.0.0.1' })

		try {
			const base = `http://127.0.0.1:${app.server!.port}`

			const rStr = await fetch(`${base}/str`)
			expect(rStr.status).toBe(200)
			expect(rStr.headers.get('x-def')).toBe('1')
			expect(await rStr.text()).toBe('async-ok')

			const rJson = await fetch(`${base}/json/9?q=hi`)
			expect(rJson.status).toBe(200)
			expect(rJson.headers.get('x-def')).toBe('1')
			expect(await rJson.json()).toEqual({ id: '9', q: 'hi' })

			const rRetErr = await fetch(`${base}/ret-err`)
			expect(rRetErr.status).toBe(500)

			const rRej = await fetch(`${base}/rej`)
			expect(rRej.status).toBe(500)

			const rSt = await fetch(`${base}/st`)
			expect(rSt.status).toBe(201)
			expect(rSt.headers.get('x-def')).toBe('1')
			expect(await rSt.json()).toEqual({ created: true })
		} finally {
			await app.stop(true)
		}
	})

	it('preserves ParseError, handler errors, and abort short-circuit on inline body and onError routes', async () => {
		const controller = new AbortController()
		let secondHookCalled = false
		let handlerCalled = false

		const app = new Elysia()
			.onError(({ error }) => {
				if ((error as Error).message === 'abort-in-err') {
					controller.abort()
					return undefined
				}
				if (error instanceof ParseError) return 'parse-caught'
			})
			.onError(({ error }) => {
				secondHookCalled = true
				return 'second:' + (error as Error).message
			})
			.post('/echo', ({ body }) => {
				handlerCalled = true
				if ((body as any)?.fail) throw new Error('handler-fail')
				return body
			})
			.get('/abort-sync', () => {
				controller.abort()
				return 'should-not-send'
			})
			.get('/abort-err', () => {
				throw new Error('abort-in-err')
			})

		// invalid JSON reaches ParseError (not swallowed)
		const badJson = await app.handle(
			new Request('http://e.ly/echo', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{bad'
			})
		)
		expect(badJson.status).toBe(400)
		expect(await badJson.text()).toBe('parse-caught')
		expect(handlerCalled).toBe(false)

		// valid JSON reaches handler, handler throw is NOT wrapped in ParseError
		const handlerFail = await app.handle(
			new Request('http://e.ly/echo', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ fail: true })
			})
		)
		expect(handlerFail.status).toBe(500)
		expect(await handlerFail.text()).toBe('second:handler-fail')
		expect(handlerCalled).toBe(true)

		// self-abort in handler on inline onError route short-circuits like codegen
		const syncAbort = await app.handle(
			new Request('http://e.ly/abort-sync', {
				signal: controller.signal
			})
		)
		expect(syncAbort.status).toBe(200)
		expect(await syncAbort.text()).toBe('')

		// abort inside first onError hook stops the second onError hook
		const controller2 = new AbortController()
		secondHookCalled = false
		const app2 = new Elysia()
			.onError(() => {
				controller2.abort()
			})
			.onError(() => {
				secondHookCalled = true
				return 'second'
			})
			.get('/err', () => {
				throw new Error('boom')
			})
		const errAbort = await app2.handle(
			new Request('http://e.ly/err', { signal: controller2.signal })
		)
		expect(secondHookCalled).toBe(false)
		expect(errAbort.status).toBe(200)
		expect(await errAbort.text()).toBe('')

		// async onError stays on inline wrapErrorHandler (no AsyncFunction on happy path)
		// and rejects in the hook are still masked to 500
		const app3 = new Elysia({ precompile: true })
			.onError(async ({ error }) => {
				await Promise.resolve()
				if ((error as Error).message === 'throw-hook')
					throw new Error('hook-boom')
				return 'async-caught:' + (error as Error).message
			})
			.get('/a', () => {
				throw new Error('e1')
			})
			.get('/b', () => {
				throw new Error('throw-hook')
			})

		expect(await (await app3.handle('http://e.ly/a')).text()).toBe(
			'async-caught:e1'
		)
		expect((await app3.handle('http://e.ly/b')).status).toBe(500)
		expect(app3['compiled']?.[0]?.constructor.name).toBe('Function')
	})

	it('stamps ~noAbort and ~lean on AOT-replayed handlers when eligible', () => {
		const prev = Compiled.routeShape
		Compiled.routeShape = routeShape
		try {
			const app = new Elysia().get('/ok', () => 'ok')
			const handler = () => 'ok'
			const shape = routeShape(undefined, handler, app as any)!
			const stub = () => (() => new Response('ok')) as any

			const compact = replayHandler(
				{ k: shape, a: ['rt', 'fre', 'rc'], f: stub, l: true },
				{} as any,
				app as any,
				'GET',
				'/ok',
				handler,
				undefined,
				defaultAdapter,
				() => undefined,
				() => {
					throw new Error('unexpected live compile')
				},
				() => {}
			)
			expect(compact['~light']).toBe(true)
			expect(compact['~noAbort']).toBe(true)
			expect(compact['~lean']).toBe(true)

			const asyncStub = () => (async () => new Response('ok')) as any
			const abortableAndSigned = replayHandler(
				{
					k: shape,
					a: ['rt', 'fre', 'emp', 'ea', 'rc', 'scv'],
					f: asyncStub,
					l: true
				},
				{} as any,
				app as any,
				'GET',
				'/ok',
				handler,
				undefined,
				defaultAdapter,
				() => undefined,
				() => {
					throw new Error('unexpected live compile')
				},
				() => {}
			)
			expect(abortableAndSigned['~light']).toBe(true)
			expect(abortableAndSigned['~noAbort']).toBeUndefined()
			expect(abortableAndSigned['~lean']).toBeUndefined()
		} finally {
			Compiled.routeShape = prev
		}
	})

	// the native lane calls a `~settled` handler with no `try` and no `.catch()`:
	// an error that escapes one reaches Bun instead of the app's error handling
	it.each(['jit', 'aot'])(
		'answers every failure of a ~settled route (%s)',
		async (lane) => {
			const boom = (): any => {
				throw new Error('boom')
			}
			const reject = async (): Promise<any> => {
				await Promise.resolve()
				throw new Error('boom')
			}

			const handlers: Record<string, (context: any) => unknown> = {
				throws: boom,
				rejects: reject,
				'returns-rejection': () => Promise.reject(new Error('boom')),
				'then-getter': () => ({
					get then() {
						return boom()
					}
				}),
				'to-json': () => ({ toJSON: boom }),
				'bad-status': ({ set }) => {
					set.status = 9999
					return 'ok'
				}
			}
			const hooks: Record<string, object> = {
				bare: {},
				before: { beforeHandle() {} },
				'before-throws': { beforeHandle: boom },
				'before-rejects': { beforeHandle: reject },
				'map-rejects': { mapResponse: reject },
				'parse-throws': { parse: boom },
				'parse-rejects': { parse: reject },
				error: { error: () => 'caught' },
				'error-throws': { error: boom },
				'error-rejects': { error: reject }
			}

			const makeApp = () => {
				const app: any = new Elysia({ precompile: true })
				for (const hook in hooks)
					for (const name in handlers)
						app.get(
							`/${hook}/${name}`,
							hooks[hook],
							handlers[name]
						).post(`/${hook}/${name}`, hooks[hook], handlers[name])

				return app
			}

			const logged = spyOn(console, 'error').mockImplementation(() => {})
			const prevEnv = process.env.ELYSIA_AOT_BUILD
			try {
				if (lane === 'aot') {
					process.env.ELYSIA_AOT_BUILD = '1'
					endHandlerCapture()
					endValidatorCapture()
					makeApp().compile()
					const captured = endHandlerCapture()
					endValidatorCapture()

					delete process.env.ELYSIA_AOT_BUILD
					Compiled.clear()
					Validator.clear()
					registerManifest({
						handlers: materialiseHandlers(captured)
					})
				}

				const app = makeApp()
				app.compile()

				const Context = createContext(app) as any
				const unstamped: string[] = []
				const escaped: string[] = []

				for (const [i, { method, path }] of app.routes.entries()) {
					const handler = app.compiled[i]
					if (!handler['~settled'])
						unstamped.push(`${method} ${path}`)

					for (const abort of [false, true]) {
						const controller = new AbortController()
						const context = new (
							handler['~lean'] ? Context['~lean'] : Context
						)(
							new Request(`http://e.ly${path}`, {
								method,
								signal: controller.signal,
								headers: { 'content-type': 'application/json' },
								body: method === 'POST' ? '{}' : undefined
							}),
							null
						)

						try {
							const response = handler(context)
							if (abort) controller.abort()
							expect(await response).toBeInstanceOf(Response)
						} catch {
							escaped.push(`${method} ${path}`)
						}
					}
				}

				// only a live bare route has no catch of its own: a hook that can
				// abort is no reason to lose the flag, in either lane
				expect(unstamped).toEqual(
					lane === 'jit'
						? Object.keys(handlers).flatMap((name) => [
								`GET /bare/${name}`,
								`POST /bare/${name}`
							])
						: []
				)
				// the unstamped ones do let errors out, so this can see an escape
				expect([...new Set(escaped)]).toEqual(unstamped)
			} finally {
				logged.mockRestore()
				if (prevEnv === undefined) delete process.env.ELYSIA_AOT_BUILD
				else process.env.ELYSIA_AOT_BUILD = prevEnv
				Compiled.clear()
				Validator.clear()
			}
		}
	)

	it('settles bare POST JSON ParseError, sync/async handler throws, and empty-body rejections on native lane', async () => {
		const app = new Elysia()
			.post('/sync', ({ body, query }: any) => {
				if (body?.fail) throw new Error('sync-boom')
				return { name: body?.name, q: query?.q }
			})
			.post('/async', async ({ body }: any) => {
				await Promise.resolve()
				if (body?.fail) throw new Error('async-boom')
				if (!body) throw new Error('empty-boom')
				return { ok: true, name: body.name }
			})
			.listen({ port: 0, hostname: '127.0.0.1' })

		try {
			const base = `http://127.0.0.1:${app.server!.port}`

			const ok = await fetch(`${base}/sync?q=1`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ name: 'Ada' })
			})
			expect(ok.status).toBe(200)
			expect(await ok.json()).toEqual({ name: 'Ada', q: '1' })
			expect((app['compiled']?.[0] as any)?.['~settled']).toBe(true)

			const badJson = await fetch(`${base}/sync`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{bad'
			})
			expect(badJson.status).toBe(400)

			const syncFail = await fetch(`${base}/sync`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ fail: true })
			})
			expect(syncFail.status).toBe(500)

			const asyncFail = await fetch(`${base}/async`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ fail: true })
			})
			expect(asyncFail.status).toBe(500)
			expect((app['compiled']?.[1] as any)?.['~settled']).toBe(true)

			const emptyFail = await fetch(`${base}/async`, {
				method: 'POST'
			})
			expect(emptyFail.status).toBe(500)
		} finally {
			await app.stop(true)
		}
	})

	it('keeps codegen happy path sync while hoisting async _ce for async onError hooks', async () => {
		const app = new Elysia({ precompile: true })
			.onError(async ({ error, set }) => {
				await Promise.resolve()
				if ((error as Error).message === 'hook-fail')
					throw new Error('masked-boom')
				set.status = 418
				return 'async-ce:' + (error as Error).message
			})
			.get(
				'/sync',
				{ query: t.Object({ mode: t.Optional(t.String()) }) },
				({ query }) => {
					if (query.mode === 'throw') throw new Error('sync-err')
					if (query.mode === 'reject')
						return Promise.reject(new Error('rej-err')) as any
					if (query.mode === 'hook-fail') throw new Error('hook-fail')
					return { ok: true }
				}
			)

		const ok = await app.handle('/sync')
		expect(ok.status).toBe(200)
		expect(await ok.json()).toEqual({ ok: true })
		expect(app['compiled']?.[0]?.constructor.name).toBe('Function')

		const syncErr = await app.handle('/sync?mode=throw')
		expect(syncErr.status).toBe(418)
		expect(await syncErr.text()).toBe('async-ce:sync-err')

		const rejErr = await app.handle('/sync?mode=reject')
		expect(rejErr.status).toBe(418)
		expect(await rejErr.text()).toBe('async-ce:rej-err')

		const hookFail = await app.handle('/sync?mode=hook-fail')
		expect(hookFail.status).toBe(500)
	})

	it('emits direct .then() plain Function for AOT bare POST routes with full error, abort, query, headers, and set parity', async () => {
		const prevEnv = process.env.ELYSIA_AOT_BUILD
		let errHandlerHits = 0
		const makeApp = () =>
			new Elysia()
				.post('/bare', ({ body }: any) => {
					if (body?.mode === 'throw') throw new Error('sync-throw')
					if (body?.mode === 'return-err')
						return new Error('returned-err')
					if (body?.mode === 'thenable-err') {
						const err: any = new Error('thenable-err')
						err.then = (resolve: (v: unknown) => void) =>
							resolve({ settled: true })
						return err
					}
					if (body?.mode === 'async-ok')
						return Promise.resolve({ async: body.name })
					if (body?.mode === 'async-err')
						return Promise.reject(new Error('async-reject'))
					return { ok: true, body: body ?? null }
				})
				.post('/full', ({ body, query, headers, set }: any) => {
					set.headers['x-echo'] = headers['x-in'] ?? 'none'
					return { q: query.q, body }
				})

		const makeErrApp = () =>
			new Elysia()
				.onError(async ({ error, set }) => {
					await Promise.resolve()
					set.status = error instanceof ParseError ? 400 : 418
					return `err:${error.constructor.name}:${(error as Error).message}`
				})
				.post('/err', ({ body }: any) => {
					errHandlerHits++
					if (body?.fail) throw new Error('route-fail')
					return { ok: true, name: body?.name }
				})

		try {
			process.env.ELYSIA_AOT_BUILD = '1'
			endHandlerCapture()
			endValidatorCapture()
			;(makeApp() as any).compile()
			const bareHandlers = endHandlerCapture()
			endValidatorCapture()

			const barePost = bareHandlers.find((h) => h.path === '/bare')!
			expect(barePost.code).not.toContain('async function route')
			expect(barePost.alias.split(',')).not.toContain('hb')
			expect(barePost.alias.split(',')).toContain('rc')

			delete process.env.ELYSIA_AOT_BUILD
			Compiled.clear()
			Validator.clear()
			registerManifest({ handlers: materialiseHandlers(bareHandlers) })

			const replayed = makeApp()
			;(replayed as any).compile()
			const compiledBare = replayed['compiled']![0]!
			expect(compiledBare.constructor.name).toBe('Function')
			expect(compiledBare['~light']).toBe(true)
			expect(compiledBare['~noAbort']).toBe(true)
			expect(compiledBare['~lean']).toBe(true)
			expect(compiledBare['~settled']).toBe(true)

			const ok = await replayed.handle('/bare', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ name: 'Ada' })
			})
			expect(ok.status).toBe(200)
			expect(await ok.json()).toEqual({ ok: true, body: { name: 'Ada' } })

			const charset = await replayed.handle('/bare', {
				method: 'POST',
				headers: {
					'content-type': 'application/problem+json; charset=utf-8'
				},
				body: JSON.stringify({ n: 7 })
			})
			expect(charset.status).toBe(200)
			expect(await charset.json()).toEqual({ ok: true, body: { n: 7 } })

			const textRes = await replayed.handle('/bare', {
				method: 'POST',
				headers: { 'content-type': 'text/plain' },
				body: 'hello'
			})
			expect(textRes.status).toBe(200)
			expect(await textRes.json()).toEqual({ ok: true, body: 'hello' })

			const empty = await replayed.handle('/bare', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'content-length': '0'
				}
			})
			expect(empty.status).toBe(200)
			expect(await empty.json()).toEqual({ ok: true, body: null })

			const badJson = await replayed.handle('/bare', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{bad'
			})
			expect(badJson.status).toBe(400)

			const syncThrow = await replayed.handle('/bare', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ mode: 'throw' })
			})
			expect(syncThrow.status).toBe(500)

			const retErr = await replayed.handle('/bare', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ mode: 'return-err' })
			})
			expect(retErr.status).toBe(500)

			const thenableErr = await replayed.handle('/bare', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ mode: 'thenable-err' })
			})
			expect(thenableErr.status).toBe(200)
			expect(await thenableErr.json()).toEqual({ settled: true })

			const asyncOk = await replayed.handle('/bare', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ mode: 'async-ok', name: 'Grace' })
			})
			expect(asyncOk.status).toBe(200)
			expect(await asyncOk.json()).toEqual({ async: 'Grace' })

			const asyncErr = await replayed.handle('/bare', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ mode: 'async-err' })
			})
			expect(asyncErr.status).toBe(500)

			const full = await replayed.handle('/full?q=42', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'x-in': 'abc'
				},
				body: JSON.stringify({ ok: 1 })
			})
			expect(full.status).toBe(200)
			expect(full.headers.get('x-echo')).toBe('abc')
			expect(await full.json()).toEqual({ q: '42', body: { ok: 1 } })

			// Bare POST with async onError: plain Function, ~settled, abort short-circuit
			process.env.ELYSIA_AOT_BUILD = '1'
			Compiled.clear()
			Validator.clear()
			endHandlerCapture()
			endValidatorCapture()
			;(makeErrApp() as any).compile()
			const errHandlers = endHandlerCapture()
			endValidatorCapture()

			const errPost = errHandlers.find((h) => h.path === '/err')!
			expect(errPost.code).not.toContain('async function route')
			expect(errPost.alias.split(',')).not.toContain('hb')
			expect(errPost.alias.split(',')).not.toContain('er')
			expect(errPost.alias.split(',')).not.toContain('aes')
			expect(errPost.alias.split(',')).toContain('ea')

			delete process.env.ELYSIA_AOT_BUILD
			Compiled.clear()
			Validator.clear()
			registerManifest({ handlers: materialiseHandlers(errHandlers) })

			const replayedErr = makeErrApp()
			;(replayedErr as any).compile()
			const compiledErr = replayedErr['compiled']![0]!
			expect(compiledErr.constructor.name).toBe('Function')
			expect(compiledErr['~noAbort']).toBeUndefined()
			expect(compiledErr['~settled']).toBe(true)

			const errOk = await replayedErr.handle('/err', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ name: 'Ada' })
			})
			expect(errOk.status).toBe(200)
			expect(await errOk.json()).toEqual({ ok: true, name: 'Ada' })

			const errParse = await replayedErr.handle('/err', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{bad'
			})
			expect(errParse.status).toBe(400)
			expect(await errParse.text()).toContain('err:ParseError:')

			const errThrow = await replayedErr.handle('/err', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ fail: true })
			})
			expect(errThrow.status).toBe(418)
			expect(await errThrow.text()).toBe('err:Error:route-fail')

			const hitsBeforeAbort = errHandlerHits
			const ac = new AbortController()
			ac.abort()
			const aborted = await replayedErr.handle(
				new Request('http://e.ly/err', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ name: 'Never' }),
					signal: ac.signal
				})
			)
			expect(aborted.status).toBe(200)
			expect(await aborted.text()).toBe('')
			expect(errHandlerHits).toBe(hitsBeforeAbort)
		} finally {
			if (prevEnv === undefined) delete process.env.ELYSIA_AOT_BUILD
			else process.env.ELYSIA_AOT_BUILD = prevEnv
			Compiled.clear()
			Validator.clear()
		}
	})

	it('uses direct native-lane closures for AOT listen() without triggering lazy validator groups and reloads on compile()', async () => {
		const prevEnv = process.env.ELYSIA_AOT_BUILD
		let phase = 'v1'
		const makeApp = () =>
			new Elysia()
				.macro({
					swap: {
						handler: () => {
							// read when the route is built, so only a rebuild changes it
							const built = phase
							return () => built
						}
					}
				} as any)
				.get('/plaintext', () => 'Hello, World!')
				.get('/users/:id', ({ params, query }) => ({
					id: params.id,
					name: query.name
				}))
				.post('/users', ({ body }: any) => ({
					ok: true,
					name: body.name
				}))
				.get(
					'/validated',
					{ query: t.Object({ q: t.String() }) },
					({ query }) => query.q
				)
				.get('/swap', { swap: true } as any, () => 'unused')

		try {
			process.env.ELYSIA_AOT_BUILD = '1'
			endHandlerCapture()
			endValidatorCapture()
			;(makeApp() as any).compile()
			const handlers = endHandlerCapture()
			const validators = endValidatorCapture()

			delete process.env.ELYSIA_AOT_BUILD
			Compiled.clear()
			Validator.clear()

			let lazyGroupCalls = 0
			const matVals = materialise(validators)
			Compiled.register({
				fingerprint: createAotFingerprint(),
				handlers: materialiseHandlers(handlers),
				lazyGroups: [
					() => {
						lazyGroupCalls++
						return matVals
					}
				],
				lazyGroupOf: { GET: { '/validated': 0 } }
			} as any)

			const app = makeApp().listen({ port: 0, hostname: '127.0.0.1' })
			try {
				// wait for publish() microtask to finish
				const base = `http://127.0.0.1:${app.server!.port}`
				const pt = await fetch(`${base}/plaintext`)
				expect(await pt.text()).toBe('Hello, World!')

				// validator-free light routes were eagerly replayed; lazy validator group was NOT
				expect((app as any)['compiled']?.[0]).toBeDefined()
				expect((app as any)['compiled']?.[1]).toBeDefined()
				expect((app as any)['compiled']?.[2]).toBeDefined()
				expect((app as any)['compiled']?.[3]).toBeUndefined()
				expect(lazyGroupCalls).toBe(0)

				// direct native-lane closures omit compiled-table & flags checks
				const directRoutes = collectNativeRoutes(
					app as any,
					app.fetch as any,
					true,
					'all'
				)!
				expect(
					(directRoutes['/plaintext']!.GET as Function).toString()
				).not.toContain('compiled')
				expect(
					(directRoutes['/users/:id']!.GET as Function).toString()
				).not.toContain('compiled')

				const paramOk = await fetch(`${base}/users/42?name=ada`)
				expect(await paramOk.json()).toEqual({ id: '42', name: 'ada' })

				const paramEncoded = await fetch(`${base}/users/a%2Fb?name=ada`)
				expect(await paramEncoded.json()).toEqual({
					id: 'a%2Fb',
					name: 'ada'
				})

				const postOk = await fetch(`${base}/users`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ name: 'Ada' })
				})
				expect(await postOk.json()).toEqual({ ok: true, name: 'Ada' })

				// lazy validator group still materializes on first request
				const valOk = await fetch(`${base}/validated?q=hi`)
				expect(await valOk.text()).toBe('hi')
				expect(lazyGroupCalls).toBe(1)

				// app.compile() reloads live server routes
				expect(await (await fetch(`${base}/swap`)).text()).toBe('v1')
				phase = 'v2'
				app.compile()
				expect(await (await fetch(`${base}/swap`)).text()).toBe('v2')
			} finally {
				await app.stop(true)
			}
		} finally {
			if (prevEnv === undefined) delete process.env.ELYSIA_AOT_BUILD
			else process.env.ELYSIA_AOT_BUILD = prevEnv
			Compiled.clear()
			Validator.clear()
		}
	})

	// a custom mapper runs after the route's own catch, so `~settled` must not
	// drop the outer one: `app.handle` rejected
	it.each(['jit', 'aot'])(
		'answers 500 when a custom mapper returns a rejecting Response (%s)',
		async (lane) => {
			const map = () =>
				Object.assign(new Response('ok'), {
					then(_: unknown, reject: (error: Error) => void) {
						reject(new Error('map rejected'))
					}
				})
			const makeApp = () =>
				new Elysia({
					precompile: true,
					adapter: {
						...WebStandardAdapter,
						response: {
							...WebStandardAdapter.response,
							map,
							compact: map
						}
					} as any
				})
					.get('/async', async () => 'ok')
					.post('/bare', ({ body }) => body)
					.post(
						'/schema',
						{ body: t.Object({ a: t.Number() }) },
						({ body }) => body
					)

			const prevEnv = process.env.ELYSIA_AOT_BUILD
			try {
				if (lane === 'aot') {
					process.env.ELYSIA_AOT_BUILD = '1'
					endHandlerCapture()
					endValidatorCapture()
					;(makeApp() as any).compile()
					const handlers = endHandlerCapture()
					const validators = materialise(endValidatorCapture())

					delete process.env.ELYSIA_AOT_BUILD
					Compiled.clear()
					Validator.clear()
					registerManifest({
						handlers: materialiseHandlers(handlers),
						validators
					})
				}

				const app = makeApp()
				const post = {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: '{"a":1}'
				}

				expect((await app.handle('/async')).status).toBe(500)
				expect((await app.handle('/bare', post)).status).toBe(500)
				expect((await app.handle('/schema', post)).status).toBe(500)
			} finally {
				if (prevEnv === undefined) delete process.env.ELYSIA_AOT_BUILD
				else process.env.ELYSIA_AOT_BUILD = prevEnv
				Compiled.clear()
				Validator.clear()
			}
		}
	)

	it('runs the next onError when an async one answers nothing', async () => {
		const app = new Elysia({ precompile: true })
			.onError(async () => {})
			.onError(() => 'second')
			// a hook of its own keeps the route on the generated error path
			.onBeforeHandle(() => {})
			.get('/', () => {
				throw new Error('boom')
			})

		const response = await app.handle('/')
		expect(response.status).toBe(500)
		expect(await response.text()).toBe('second')
	})

	it('serves a precompiled app directly and swaps routes on compile()', async () => {
		let phase = 'v1'
		const app = new Elysia({ precompile: true })
			.macro({
				swap: {
					handler: () => {
						// read when the route is built, so only a rebuild changes it
						const built = phase
						return () => built
					}
				}
			} as any)
			.onError(({ error }) => 'caught:' + (error as Error).message)
			.get('/swap', { swap: true } as any, () => 'unused')
			.get('/users/:id', ({ params }) => params.id)
			.get('/throw', () => {
				throw new Error('boom')
			})
			.listen({ port: 0, hostname: '127.0.0.1' })

		try {
			const text = async (path: string) =>
				(
					await fetch(`http://127.0.0.1:${app.server!.port}${path}`)
				).text()

			expect(await text('/swap')).toBe('v1')
			expect(await text('/users/42')).toBe('42')
			// an encoded param leaves the direct lane for the full one
			expect(await text('/users/a%2Fb')).toBe('a%2Fb')
			expect(await text('/throw')).toBe('caught:boom')

			const routes = collectNativeRoutes(
				app as any,
				app.fetch as any,
				true,
				'all'
			)!
			// a closure that never reads the table again needs the reload below
			expect(
				(routes['/users/:id']!.GET as Function).toString()
			).not.toContain('compiled')

			phase = 'v2'
			app.compile()
			expect(await text('/swap')).toBe('v2')
		} finally {
			await app.stop(true)
		}
	})
})
