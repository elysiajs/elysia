import { describe, expect, it } from 'bun:test'
import { Elysia, ParseError, status, t } from '../../src'
import { defaultAdapter } from '../../src/adapter/constants'
import { Compiled } from '../../src/compile/aot'
import { replayHandler, routeShape } from '../../src/compile/handler/route-shape'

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

			const abortableAndSigned = replayHandler(
				{
					k: shape,
					a: ['rt', 'fre', 'emp', 'ea', 'rc', 'scv'],
					f: stub,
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
})
