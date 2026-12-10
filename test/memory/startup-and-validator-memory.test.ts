import { describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'

import { Elysia, t } from '../../src'
import { RouteValidator } from '../../src/validator/route'
import { TypeBoxValidatorCache } from '../../src/type/validator/validator-cache'
import { coerceQuery } from '../../src/type/coerce'
import { settle } from './_settle'

const distEntry = resolve(import.meta.dir, '../../dist/index.mjs')
const distBridge = resolve(import.meta.dir, '../../dist/type/bridge.mjs')
const distHandlerUtils = resolve(
	import.meta.dir,
	'../../dist/handler/utils.mjs'
)

function run(script: string) {
	const proc = Bun.spawnSync({
		cmd: [process.execPath, '-e', script],
		cwd: resolve(import.meta.dir, '../..'),
		stdout: 'pipe',
		stderr: 'pipe'
	})

	if (proc.exitCode !== 0)
		throw new Error(
			`child exited ${proc.exitCode}\n${proc.stderr.toString()}`
		)

	return proc.stdout.toString().trim()
}

describe('startup and validator memory regressions', () => {
	// Cold-start RSS and heap depend on keeping TypeBox behind its lazy shims. Any
	// stray static import drags its whole graph into every cold start. Elysia's own
	// type/* modules stay eager: see src/type/lazy-require.ts.
	it('keeps TypeBox out of the eager dist import graph', () => {
		const out = JSON.parse(
			run(`
				const { heapStats } = require('bun:jsc')
				Bun.gc(true)
				const before = heapStats().heapSize
				await import(${JSON.stringify(distEntry)})
				Bun.gc(true)
				const heapDelta = heapStats().heapSize - before
				const loaded = Object.keys(require.cache).map((k) => k.replace(/\\\\/g, '/'))
				console.log(JSON.stringify({ heapDelta, loaded }))
			`)
		) as { heapDelta: number; loaded: string[] }

		const forbidden: [string, RegExp][] = [
			['typebox', /\/node_modules\/typebox\//],
			['type/typebox-value-ops', /\/dist\/type\/typebox-value-ops\./],
			['type/typebox-system-lite', /\/dist\/type\/typebox-system-lite\./]
		]

		const leaked = forbidden
			.filter(([, pattern]) => out.loaded.some((k) => pattern.test(k)))
			.map(([name]) => name)

		expect(leaked).toEqual([])
		expect(out.heapDelta).toBeGreaterThan(0)
		// fcebd51f measured 653 KB; this diff 670 KB (eager `Cookie` import)
		expect(out.heapDelta).toBeLessThan(700_000)
	})

	// Registering typed routes leaves TypeBox cold. Reading `app.fetch` warms it so
	// the first validated request does not pay the load (see core/typebox-build-warm).
	it('defers TypeBox past schema registration until build', () => {
		const out = JSON.parse(
			run(`
				const { Elysia, t } = await import(${JSON.stringify(distEntry)})
				const { isBridgeLive } = await import(${JSON.stringify(distBridge)})

				const app = new Elysia().post(
					'/u',
					{
						body: t.Object({ name: t.String(), age: t.Number() }),
						response: t.Object({ name: t.String(), age: t.Number() })
					},
					({ body }) => body
				)

				const loadedBefore = Object.keys(require.cache).map((k) =>
					k.replace(/\\\\/g, '/')
				)
				const bridgeBefore = isBridgeLive()
				const typeboxBefore = loadedBefore.filter((k) =>
					k.includes('/node_modules/typebox/')
				).length

				void app.fetch
				const bridgeAfterBuild = isBridgeLive()

				const post = (payload) =>
					app.handle(
						new Request('http://localhost/u', {
							method: 'POST',
							headers: { 'content-type': 'application/json' },
							body: JSON.stringify(payload)
						})
					)

				const ok = await post({ name: 'a', age: 1 })
				const okBody = await ok.json()
				const bad = await post({ name: 'a', age: 'nope' })

				console.log(
					JSON.stringify({
						bridgeBefore,
						typeboxBefore,
						bridgeAfterBuild,
						okStatus: ok.status,
						okBody,
						badStatus: bad.status
					})
				)
			`)
		)

		expect(out).toEqual({
			bridgeBefore: false,
			typeboxBefore: 0,
			bridgeAfterBuild: true,
			okStatus: 200,
			okBody: { name: 'a', age: 1 },
			badStatus: 422
		})
	})

	// Plain body/response schemas have no body coercion differences, so sharing one
	// TypeBoxValidator avoids duplicate compilation. Guards with Integer still need
	// coercion and codecs (Date) must still decode body / encode response.
	it('shares one TypeBoxValidator for plain body and response while preserving guard coercion and codecs', async () => {
		const schema = t.Object({ name: t.String(), age: t.Number() })
		const rv = new RouteValidator({
			body: schema,
			response: { 200: schema }
		})

		expect(rv.body).toBeDefined()
		expect(rv.body).toBe(rv.response?.get(200) as any)

		const guardApp = new Elysia()
			.guard({
				schema: 'merge',
				body: t.Object({ count: t.Integer() })
			})
			.post(
				'/coerce',
				{ body: t.Object({ name: t.String() }) },
				({ body }) => body
			)

		const guardRes = await guardApp.handle(
			new Request('http://localhost/coerce', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ name: 'ok', count: '42' })
			})
		)
		expect(guardRes.status).toBe(200)
		expect(await guardRes.json()).toEqual({ name: 'ok', count: 42 })

		const iso = '2025-01-02T03:04:05.000Z'
		const dateSchema = t.Object({ at: t.Date() })
		let sawDateInstance = false
		const codecApp = new Elysia().post(
			'/date',
			{ body: dateSchema, response: dateSchema },
			({ body }) => {
				sawDateInstance = body.at instanceof Date
				return body
			}
		)

		const codecRes = await codecApp.handle(
			new Request('http://localhost/date', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ at: iso })
			})
		)
		expect(codecRes.status).toBe(200)
		expect(sawDateInstance).toBe(true)
		expect(await codecRes.json()).toEqual({ at: iso })
	})

	// A compiled route that validates both body and response closes over the
	// individual response validators directly; retaining `va.response` would leak
	// one Map per route.
	it('leaks zero va.response Maps for compiled routes with both body and response', async () => {
		const N = 200
		const keep: Elysia<any, any, any, any, any, any, any, any>[] = []
		const schema = t.Object({ name: t.String(), age: t.Number() })
		const payload = JSON.stringify({ name: 'a', age: 1 })

		const buildAndHit = async (tag: string) => {
			const app = new Elysia()
			for (let i = 0; i < N; i++)
				app.post(
					`/${tag}${i}`,
					{ body: schema, response: schema },
					({ body }) => body
				)

			for (let i = 0; i < N; i++) {
				const res = await app.handle(
					new Request(`http://localhost/${tag}${i}`, {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: payload
					})
				)
				if (res.status !== 200)
					throw new Error(`${tag}${i}: ${res.status}`)
			}

			keep.push(app)
			return (await settle()).objectTypeCounts.Map!
		}

		await buildAndHit('w')
		const before = await buildAndHit('a')
		const after = await buildAndHit('b')

		expect((after - before) / N).toBeLessThan(0.5)
	})

	// Single-entry buckets in TypeBoxValidatorCache store `{ k, v }` inline for
	// builtin coercions instead of allocating one WeakMap + one Map per schema.
	it('allocates zero WeakMaps or Maps per single-entry builtin-coercion cache entry', async () => {
		const N = 200
		const coercions = coerceQuery()
		const schemas = Array.from({ length: N }, (_, i) =>
			t.Object({ [`f${i}`]: t.String() })
		)
		const validators = Array.from({ length: N }, () => ({}) as any)
		const cache = new TypeBoxValidatorCache()

		// Warm up static caches/timers before sampling
		cache.set(t.Object({ warm: t.String() }), coercions, {} as any)
		const before = await settle()

		for (let i = 0; i < N; i++)
			cache.set(schemas[i], coercions, validators[i])

		const after = await settle()
		const weakMapDelta =
			after.objectTypeCounts.WeakMap! - before.objectTypeCounts.WeakMap!
		const mapDelta =
			after.objectTypeCounts.Map! - before.objectTypeCounts.Map!

		// Keep inputs live across the measurement window, then release the timer
		expect(schemas.length + validators.length).toBe(N * 2)
		cache.clear()

		expect(weakMapDelta).toBeLessThan(10)
		expect(mapDelta).toBeLessThan(10)
	})

	// `emptyResponse` must construct its backing Response lazily on first clone so
	// merely importing handler/utils allocates zero Response objects at startup.
	it('does not construct Response on module import for emptyResponse', () => {
		const out = JSON.parse(
			run(`
				const RealResponse = globalThis.Response
				let constructed = 0
				let cloned = 0

				class TrackedResponse extends RealResponse {
					constructor(...args) {
						super(...args)
						constructed++
					}
					clone() {
						cloned++
						return RealResponse.prototype.clone.call(this)
					}
				}
				globalThis.Response = TrackedResponse

				const { emptyResponse } = await import(${JSON.stringify(distHandlerUtils)})
				const onImport = constructed

				const r1 = emptyResponse.clone()
				const afterFirst = { constructed, cloned, ok: r1 instanceof RealResponse }

				const r2 = emptyResponse.clone()
				const afterSecond = { constructed, cloned, ok: r2 instanceof RealResponse }

				console.log(JSON.stringify({ onImport, afterFirst, afterSecond }))
			`)
		)

		expect(out).toEqual({
			onImport: 0,
			afterFirst: { constructed: 1, cloned: 1, ok: true },
			afterSecond: { constructed: 1, cloned: 2, ok: true }
		})
	})

	// `Validator.create` loads the validator through the bridge rather than the
	// lazy-require helper, so `instanceof TypeBoxValidator` must still match
	// without a prior `new TypeBoxValidator(...)`, and reflecting its `prototype`
	// descriptor must satisfy Proxy invariants.
	it('preserves instanceof and prototype descriptor on the lazy TypeBoxValidator proxy', () => {
		const out = JSON.parse(
			run(`
				const { TypeBoxValidator, Validator, t } = await import(${JSON.stringify(distEntry)})

				const v = Validator.create(t.String())
				const isInstance = v instanceof TypeBoxValidator
				const desc = Object.getOwnPropertyDescriptor(TypeBoxValidator, 'prototype')

				console.log(
					JSON.stringify({
						isInstance,
						hasDescriptor: desc !== undefined,
						matchesPrototype: desc?.value === TypeBoxValidator.prototype,
						writable: desc?.writable,
						configurable: desc?.configurable
					})
				)
			`)
		)

		expect(out).toEqual({
			isInstance: true,
			hasDescriptor: true,
			matchesPrototype: true,
			writable: true,
			configurable: false
		})
	})

	// Calling `setupTypebox()` before any `t.*` access initializes the bridge
	// without going through `loadTypeboxType()`, so a subsequent `t.Object(...)`
	// must still propagate `markTypeUsed()` for `preloadTypebox()` to return a Promise.
	it('lets preloadTypebox return a Promise when setupTypebox runs before t.Object', () => {
		const out = JSON.parse(
			run(`
				const { setupTypebox, t } = await import(${JSON.stringify(distEntry)})
				const { preloadTypebox } = await import(${JSON.stringify(distBridge)})

				setupTypebox()
				t.Object({ name: t.String() })

				const pending = preloadTypebox()
				const isPromise = pending instanceof Promise
				await pending

				console.log(JSON.stringify({ isPromise }))
			`)
		)

		expect(out).toEqual({ isPromise: true })
	})
})
