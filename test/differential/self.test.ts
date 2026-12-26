// Each test changes one response component and verifies the reported mismatch.

import { describe, it, expect } from 'bun:test'
import { jitHandle, assertPortClosed, type Lane, type Define } from './lanes'
import {
	snapshot,
	compareResponses,
	compareObservations,
	normalizeTransport,
	type ResponseSnapshot
} from './compare'

const ctx = { corpusId: 'self', requestId: 'probe', lanePair: 'self' }

type Skew = (res: Response) => Response
const skewedLane = async (define: Define, skew: Skew): Promise<Lane> => {
	const inner = await jitHandle.make(define)
	return {
		handle: async (req) => skew(await inner.handle(req)),
		dispose: inner.dispose
	}
}

const define: Define = (app) =>
	app.get('/x', ({ cookie }: any) => {
		cookie.a.value = '1'
		cookie.b.value = '2'
		return 'body-bytes'
	})

const run = async (lane: Lane, path = '/x'): Promise<ResponseSnapshot> => {
	const res = await lane.handle(new Request(`http://localhost${path}`))
	return snapshot(res)
}

describe('differential comparator detects injected skew', () => {
	it('returns no mismatch for identical lanes', async () => {
		const a = await jitHandle.make(define)
		const b = await jitHandle.make(define)
		try {
			const m = compareResponses(ctx, await run(a), await run(b))
			expect(m).toBeNull()
		} finally {
			await a.dispose()
			await b.dispose()
		}
	})

	it('reports a body mismatch when one byte changes', async () => {
		const oracle = await jitHandle.make(define)
		const skewed = await skewedLane(define, (res) => {
			return res.text().then(
				(t) =>
					new Response('X' + t.slice(1), {
						status: res.status,
						headers: res.headers
					})
			) as any
		})
		try {
			const oSnap = await run(oracle)
			const skewedRes = await skewed.handle(
				new Request('http://localhost/x')
			)
			const cSnap = await snapshot(skewedRes)
			const m = compareResponses(ctx, oSnap, cSnap)
			expect(m?.component).toBe('body')
			expect(m?.oracle).toContain('body-bytes')
			expect(m?.candidate).toContain('Xody-bytes')
		} finally {
			await oracle.dispose()
			await skewed.dispose()
		}
	})

	it('reports a header mismatch when one header changes', async () => {
		const oracle = await jitHandle.make(define)
		const skewed = await skewedLane(define, (res) => {
			const h = new Headers(res.headers)
			h.set('x-injected', 'skew')
			return new Response(res.body, { status: res.status, headers: h })
		})
		try {
			const m = compareResponses(
				ctx,
				await run(oracle),
				await snapshot(
					await skewed.handle(new Request('http://localhost/x'))
				)
			)
			expect(m?.component).toBe('headers')
			expect(m?.candidate).toContain('x-injected')
		} finally {
			await oracle.dispose()
			await skewed.dispose()
		}
	})

	it('reports a status mismatch when the status changes', async () => {
		const oracle = await jitHandle.make(define)
		const skewed = await skewedLane(
			define,
			(res) =>
				new Response(res.body, { status: 503, headers: res.headers })
		)
		try {
			const m = compareResponses(
				ctx,
				await run(oracle),
				await snapshot(
					await skewed.handle(new Request('http://localhost/x'))
				)
			)
			expect(m?.component).toBe('status')
			expect(m?.oracle).toBe('200')
			expect(m?.candidate).toBe('503')
		} finally {
			await oracle.dispose()
			await skewed.dispose()
		}
	})

	it('reports a cookie mismatch when cookie order changes', async () => {
		const oracle = await jitHandle.make(define)
		const skewed = await skewedLane(define, (res) => {
			const h = new Headers(res.headers)
			const cookies = res.headers.getSetCookie?.() ?? []
			h.delete('set-cookie')
			for (const c of [...cookies].reverse()) h.append('set-cookie', c)
			return new Response(res.body, { status: res.status, headers: h })
		})
		try {
			const oSnap = await run(oracle)
			const cSnap = await snapshot(
				await skewed.handle(new Request('http://localhost/x'))
			)
			expect(oSnap.setCookie.length).toBeGreaterThan(1)
			const m = compareResponses(ctx, oSnap, cSnap)
			expect(m?.component).toBe('set-cookie')
		} finally {
			await oracle.dispose()
			await skewed.dispose()
		}
	})

	it('ignores Date header differences', async () => {
		const oracle = await jitHandle.make(define)
		const skewed = await skewedLane(define, (res) => {
			const h = new Headers(res.headers)
			h.set('date', 'Thu, 01 Jan 1970 00:00:00 GMT')
			return new Response(res.body, { status: res.status, headers: h })
		})
		try {
			const m = compareResponses(
				ctx,
				await run(oracle),
				await snapshot(
					await skewed.handle(new Request('http://localhost/x'))
				)
			)
			expect(m).toBeNull()
		} finally {
			await oracle.dispose()
			await skewed.dispose()
		}
	})

	it('ignores candidate etag only for the native-static lane pair', async () => {
		const oracle = await snapshot(new Response('same'))
		const candidate = await snapshot(
			new Response('same', { headers: { etag: 'bun-native' } })
		)

		expect(
			compareResponses(
				{ ...ctx, lanePair: 'native-static-off-vs-on@listen' },
				oracle,
				candidate
			)
		).toBeNull()
		expect(compareResponses(ctx, oracle, candidate)?.component).toBe(
			'headers'
		)
	})

	describe('between handle and listen', () => {
		const text = 'text/plain;charset=utf-8'
		const res = (
			headers: Record<string, string> = {},
			body = 'same'
		): ResponseSnapshot => ({
			status: 200,
			headers: Object.entries(headers),
			setCookie: [],
			body: new TextEncoder().encode(body)
		})
		const mismatch = (
			handled: ResponseSnapshot,
			served: ResponseSnapshot,
			method = 'GET'
		) =>
			compareResponses(
				ctx,
				...normalizeTransport(method, handled, served)
			)?.component

		it('ignores what the server adds', () => {
			const served = {
				connection: 'keep-alive',
				'content-length': '4',
				'content-type': text,
				etag: 'bun'
			}

			expect(mismatch(res(), res(served))).toBeUndefined()
			expect(mismatch(res(), res(served, ''), 'HEAD')).toBeUndefined()
			expect(mismatch(res(served), res(served))).toBeUndefined()
			expect(
				mismatch(res({ 'transfer-encoding': 'chunked' }), res())
			).toBeUndefined()
		})

		for (const [name, handled, served] of [
			['an unknown header', {}, { 'x-extra': '1' }],
			['another content-type', {}, { 'content-type': 'text/plain' }],
			['a wrong content-length', {}, { 'content-length': '9' }],
			['a changed etag', { etag: 'own' }, { etag: 'bun' }],
			['a lost etag', { etag: 'own' }, {}],
			['a lost content-type', { 'content-type': text }, {}],
			['a lost content-length', { 'content-length': '4' }, {}]
		] as [string, Record<string, string>, Record<string, string>][])
			it(`reports ${name}`, () => {
				expect(mismatch(res(handled), res(served))).toBe('headers')
				expect(mismatch(res(handled), res(served, ''), 'HEAD')).toBe(
					'headers'
				)
			})

		it('reports a lost body unless the request is HEAD', () => {
			expect(mismatch(res(), res({}, ''))).toBe('body')
			expect(mismatch(res(), res({}, ''), 'POST')).toBe('body')
			expect(mismatch(res(), res(), 'HEAD')).toBe('body')
		})
	})

	it('reports a lifecycle observation mismatch', () => {
		const oracleObs = ['transform', 'beforeHandle', 'handler']
		const candidateObs = ['transform', 'handler'] // skipped beforeHandle
		const m = compareObservations(ctx, oracleObs, candidateObs)
		expect(m?.component).toBe('observation')
		expect(m?.oracle).toContain('beforeHandle')
	})

	it('returns no mismatch for identical observations', () => {
		const obs = ['a', 'b', 'c']
		expect(compareObservations(ctx, obs, [...obs])).toBeNull()
	})

	it('treats object key order as insignificant', () => {
		const oracle = { a: 1, b: [1, 2], c: { x: true } }
		const candidate = { c: { x: true }, b: [1, 2], a: 1 }
		expect(compareObservations(ctx, oracle, candidate)).toBeNull()
	})

	it('treats array order as significant', () => {
		const m = compareObservations(ctx, ['a', 'b'], ['b', 'a'])
		expect(m?.component).toBe('observation')
	})
})

// The listen lanes call assertPortClosed after stop(true): it must still catch
// a listener this process left open, and must not blame this process for a
// port somebody else holds.
describe('listen lane port check', () => {
	const serve = () => Bun.serve({ port: 0, fetch: () => new Response('ok') })

	it('reports a listener that was never stopped as leaked', async () => {
		const server = serve()
		try {
			await expect(
				assertPortClosed('self', server.hostname!, server.port!, 100)
			).rejects.toThrow('leaked')
		} finally {
			server.stop(true)
		}
	})

	it('passes once the listener is stopped', async () => {
		const server = serve()
		const { hostname, port } = server
		await server.stop(true)

		await assertPortClosed('self', hostname!, port!, 100)
	})

	// macOS can give listen(0) a port another user's socket holds, then refuse
	// an explicit re-bind of it until that socket closes. A second process
	// holding the port models that foreign holder.
	it('does not report a port held by another process as leaked', async () => {
		const server = serve()
		const { hostname, port } = server
		await server.stop(true)

		const holder = Bun.spawn(
			[
				process.execPath,
				'-e',
				`Bun.listen({ hostname: '0.0.0.0', port: ${port}, socket: { data() {} } }); console.log('ready'); setInterval(() => {}, 1000)`
			],
			{ stdout: 'pipe' }
		)
		try {
			await holder.stdout.getReader().read()

			let refused = false
			try {
				Bun.listen({
					hostname: '0.0.0.0',
					port: port!,
					socket: { data() {} }
				}).stop(true)
			} catch (error) {
				refused = (error as any)?.code === 'EADDRINUSE'
			}
			expect(refused).toBe(true)

			await assertPortClosed('self', hostname!, port!, 100)
		} finally {
			holder.kill()
			await holder.exited
		}
	})
})
