// @ts-nocheck
// A plugin's global hook that takes the context whole reads as reading everything, which makes every
// route parse headers, query, cookies and body. `~inference` lets that hook say what it reads.
import { describe, expect, it } from 'bun:test'
import { Elysia } from '../../src'

import { sucrose, declaredInference } from '../../src/sucrose'
import { routeShape } from '../../src/compile/handler/route-shape'
import { createErrorEventHandler } from '../../src/utils'

const declare = (fn, inference) => Object.assign(fn, { '~inference': inference })

const malformed = (path = '/items/1') =>
	new Request('http://localhost' + path, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: '{bad'
	})

describe('declared inference', () => {
	it('replaces what the source would infer', () => {
		const whole = (ctx) => ctx

		expect(sucrose(undefined, { beforeHandle: [whole] }).body).toBe(true)
		expect(
			sucrose(undefined, {
				beforeHandle: [declare((ctx) => ctx, { route: true })]
			})
		).toEqual({
			query: false,
			headers: false,
			body: false,
			cookie: false,
			set: false,
			route: true,
			url: true
		})
	})

	it('cannot cancel what another hook or the handler reads', () => {
		const inference = sucrose(({ body }) => body, {
			beforeHandle: [declare((ctx) => ctx, {})]
		})

		expect(inference.body).toBe(true)
	})

	// `url` came later: a hook that spreads the context may not declare it
	it('reads the url unless it says otherwise', () => {
		const declared = (inference) =>
			declaredInference(declare((ctx) => ctx, inference)).url

		expect(declared({ route: true })).toBe(true)
		expect(declared({ url: false })).toBeUndefined()
		expect(declared(Object.create({ url: false }))).toBe(true)
	})

	// what keeps a route off Bun's router, see `~light`
	it('states a read of `request` apart from the url', () => {
		const light = (inference) => {
			const app = new Elysia({ precompile: true })
				.onBeforeHandle(declare((ctx) => void ctx, inference))
				.onAfterResponse(() => {})
				.get('/', () => 'ok')
			void app.fetch

			return !!app['compiled'][0]['~light']
		}

		expect(light({})).toBe(false)
		expect(light({ url: false })).toBe(true)
		expect(light({ url: false, request: true })).toBe(false)
	})

	it('takes only own boolean data fields', () => {
		expect(declaredInference(declare(() => {}, { body: 'yes', query: 1 }))).toEqual({
			query: false,
			headers: false,
			body: false,
			cookie: false,
			set: false,
			route: false,
			url: true
		})

		const getter = (ctx) => ctx
		Object.defineProperty(getter, '~inference', { get: () => ({}) })
		expect(declaredInference(getter)).toBeUndefined()
		expect(sucrose(undefined, { beforeHandle: [getter] }).body).toBe(true)
	})

	// an own `toString` hides the source; a declaration needs no source
	it('wins over an own toString', () => {
		const forged = declare((ctx) => ctx, { query: true })
		forged.toString = () => '() => {}'

		expect(sucrose(undefined, { beforeHandle: [forged] }).query).toBe(true)
		expect(sucrose(undefined, { beforeHandle: [forged] }).body).toBe(false)
	})

	it('stops a global hook from making every route parse its body', async () => {
		// keeps the context itself, as a plugin tracking a request does
		const plugin = (declared) => {
			const seen = new WeakSet()
			const hook = (ctx) => {
				seen.add(ctx)
				return {}
			}
			if (declared) declare(hook, {})

			return new Elysia().derive('global', hook)
		}

		const app = (declared) =>
			new Elysia()
				.use(plugin(declared))
				.post('/items/:id', ({ params }) => params.id)
				.post('/echo', ({ body }) => body)

		expect((await app(false).handle(malformed())).status).toBe(400)
		expect((await app(true).handle(malformed())).status).toBe(200)

		// a route that reads its body still parses it
		expect((await app(true).handle(malformed('/echo'))).status).toBe(400)
	})

	it('carries through an error-class filter', () => {
		class Teapot extends Error {}
		const fn = declare(({ error }) => error, { set: true })

		const filtered = createErrorEventHandler(fn, Teapot)

		expect(declaredInference(filtered)?.set).toBe(true)
		expect(sucrose(undefined, { error: [filtered] }).body).toBe(false)

		// an accessor is no declaration, on the wrapper either
		const getter = ({ error }) => error
		Object.defineProperty(getter, '~inference', { get: () => ({}) })
		expect(declaredInference(createErrorEventHandler(getter, Teapot))).toBeUndefined()
	})

	// an AOT replay is chosen by this fingerprint and skips inference
	it('is part of the route fingerprint', () => {
		const root = new Elysia()
		const hook = (ctx) => ctx
		const declaredHook = declare((ctx) => ctx, { route: true })

		expect(routeShape({ beforeHandle: [hook] }, () => 1, root)).not.toBe(
			routeShape({ beforeHandle: [declaredHook] }, () => 1, root)
		)
	})
})
