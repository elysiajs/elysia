import { describe, expect, it } from 'bun:test'
import { Elysia, ElysiaCustomStatusResponse, file, status } from '../../src'
import { req } from '../utils'

const deny = () => status(401, 'denied')

describe.each([true, false])('lifecycle bypass (aot: %s)', (aot) => {
	// A route opts out of one macro and into another. Skipping the disabled one
	// must not skip the ones listed after it, or the route loses its guard.
	describe('macro listed after a disabled macro', () => {
		const guarded = (app: Elysia<any, any, any, any, any, any, any>) =>
			app.macro({
				cache: {
					beforeHandle({ set }: any) {
						set.headers['x-cache'] = 'HIT'
					}
				},
				optional(enabled: boolean) {
					if (!enabled) return

					return {
						beforeHandle({ set }: any) {
							set.headers['x-optional'] = 'on'
						}
					}
				},
				auth: {
					beforeHandle({ headers }: any) {
						if (!headers.authorization) return deny()
					}
				}
			})

		it('still applies after an object macro set to false', async () => {
			const app = guarded(new Elysia({ aot })).get('/', () => 'secret', {
				cache: false,
				auth: true
			} as any)

			const denied = await app.handle(req('/'))
			expect(denied.status).toBe(401)
			expect(denied.headers.get('x-cache')).toBeNull()

			const allowed = await app.handle(
				req('/', { headers: { authorization: 'a' } })
			)
			expect(await allowed.text()).toBe('secret')
		})

		it('still applies after a function macro that returns nothing', async () => {
			const app = guarded(new Elysia({ aot })).get('/', () => 'secret', {
				optional: false,
				auth: true
			} as any)

			expect((await app.handle(req('/'))).status).toBe(401)
		})

		it('still applies inside a guard', async () => {
			const app = guarded(new Elysia({ aot })).guard(
				{ cache: false, auth: true } as any,
				(app) => app.get('/', () => 'secret')
			)

			expect((await app.handle(req('/'))).status).toBe(401)
		})
	})

	// The compiler reads a hook's source to decide whether to keep its return
	// value and whether to await it. A bound function or a Proxy has no source,
	// so the answer must be "it may return, it may be async".
	describe('hook without readable source', () => {
		const wrappers = {
			bind: <T extends Function>(fn: T) => fn.bind(null) as T,
			proxy: <T extends Function>(fn: T) => new Proxy(fn, {}) as T
		}

		for (const [name, wrap] of Object.entries(wrappers)) {
			it(`${name}: onRequest denial stops the request`, async () => {
				let called = 0

				const app = new Elysia({ aot })
					.onRequest(wrap(deny))
					.get('/', () => {
						called++
						return 'secret'
					})

				const response = await app.handle(req('/'))

				expect(response.status).toBe(401)
				expect(called).toBe(0)
			})

			it(`${name}: onRequest denial returned as a promise stops the request`, async () => {
				let called = 0

				const app = new Elysia({ aot })
					.onRequest(wrap(() => Promise.resolve(deny())))
					.get('/', () => {
						called++
						return 'secret'
					})

				const response = await app.handle(req('/'))

				expect(response.status).toBe(401)
				expect(called).toBe(0)
			})

			it(`${name}: onRequest that resolves to nothing lets the request through`, async () => {
				const app = new Elysia({ aot })
					.onRequest(wrap(() => Promise.resolve()))
					.get('/', () => 'public')

				const response = await app.handle(req('/'))

				expect(response.status).toBe(200)
				expect(await response.text()).toBe('public')
			})

			it(`${name}: afterHandle replacement is used`, async () => {
				const app = new Elysia({ aot })
					.onAfterHandle(wrap(() => 'redacted'))
					.get('/', () => 'password')

				expect(await app.handle(req('/')).then((x) => x.text())).toBe(
					'redacted'
				)
			})

			it(`${name}: route afterHandle replacement is used`, async () => {
				const app = new Elysia({ aot }).get('/', () => 'password', {
					afterHandle: wrap(() => 'redacted')
				})

				expect(await app.handle(req('/')).then((x) => x.text())).toBe(
					'redacted'
				)
			})

			it(`${name}: global onError response is used for NOT_FOUND`, async () => {
				const app = new Elysia({ aot })
					.onError(
						wrap(() => new Response('custom', { status: 418 }))
					)
					.get('/', () => 'ok')

				const response = await app.handle(req('/missing'))

				expect(response.status).toBe(418)
				expect(await response.text()).toBe('custom')
			})
		}
	})

	// derive/resolve results are merged into the context. A promise merged as
	// is contributes nothing and the request carries on, so an authorization
	// result returned from a plain function must be awaited whatever the
	// function's source looks like.
	describe('derive / resolve that returns a promise from a plain function', () => {
		const authorize = ({ request }: { request: Request }) =>
			request.headers.has('authorization') ? { user: 'saltyaom' } : deny()

		const shapes: Record<string, (c: any) => any> = {
			'local variable'(c) {
				const decision = Promise.resolve(authorize(c))
				if (c.request.headers.has('x-audit')) c.set.headers.audit = '1'

				return decision
			},
			ternary(c) {
				return c.request.headers.has('authorization')
					? Promise.resolve({ user: 'saltyaom' })
					: Promise.resolve(deny())
			},
			'new Promise'(c) {
				return new Promise((resolve) => resolve(authorize(c)))
			},
			'try / catch'(c) {
				let decision

				try {
					decision = Promise.resolve(authorize(c))
				} catch {
					decision = undefined
				}

				return decision
			},
			bound: ((c: any) => Promise.resolve(authorize(c))).bind(null)
		}

		for (const hook of ['derive', 'resolve'] as const)
			for (const [shape, fn] of Object.entries(shapes)) {
				it(`${hook}, ${shape}: denial is honoured and the value is merged`, async () => {
					let called = 0

					const app = (new Elysia({ aot }) as any)
						[hook](fn)
						.get('/', ({ user }: any) => {
							called++
							return `user:${user}`
						})

					const denied = await app.handle(req('/'))
					expect(denied.status).toBe(401)
					expect(called).toBe(0)

					const allowed = await app.handle(
						req('/', { headers: { authorization: 'a' } })
					)
					expect(await allowed.text()).toBe('user:saltyaom')
				})

				// only resolve exists as a route-level hook
				if (hook === 'resolve')
					it(`${hook}, ${shape}: route-level hook behaves the same`, async () => {
						const app = new Elysia({ aot }).get(
							'/',
							({ user }: any) => `user:${user}`,
							{ resolve: fn }
						)

						expect((await app.handle(req('/'))).status).toBe(401)
					})
			}

		// Node keeps a function as written, where Bun reprints a TypeScript
		// one. `new Function` keeps the source as written on both.
		describe('source kept as written', () => {
			const sources = [
				'return c => (c.ok ? verify(c) : verify(c))',
				'return c => c.ok ? verify(c) : verify(c)',
				'return c => verify(c)',
				'return c => { const p = verify(c)\n return p }',
				'return (c) => ({}) && verify(c) || ({})',
				'return (c) => ({ a: 1 } && verify(c) || {})',
				'return function (c) { const p = verify(c)\n return p }'
			]

			const verify = ({ request }: { request: Request }) =>
				Promise.resolve(
					request.headers.has('authorization')
						? { user: 'allowed' }
						: status(401, 'denied')
				)

			for (const source of sources)
				for (const kind of ['resolve', 'derive'] as const)
					it(`${kind}: ${source.slice(7)}`, async () => {
						const app = (new Elysia({ aot }) as any)
							[kind](new Function('verify', source)(verify))
							.get('/', ({ user }: any) => `private:${user}`)

						const denied = await app.handle(req('/'))
						expect(denied.status).toBe(401)

						const allowed = await app.handle(
							req('/', { headers: { authorization: 'x' } })
						)
						expect(await allowed.text()).toBe('private:allowed')
					})
		})

		// Awaiting is only needed when the result may be a promise. A hook
		// that visibly returns an object literal must not turn a synchronous
		// route into an asynchronous one.
		it('a derive that returns an object literal stays synchronous', async () => {
			const app = new Elysia({ aot })
				.derive(({ headers }) => ({ token: headers.authorization }))
				.resolve(({ headers }) => {
					const token = headers.authorization
					if (!token) return

					return { again: token }
				})
				.get('/', ({ token, again }) => `${token}:${again}`)

			const response = app.fetch(
				req('/', { headers: { authorization: 'a' } })
			)

			if (aot) expect(response).toBeInstanceOf(Response)
			expect(await (await response).text()).toBe('a:a')
		})
	})

	// A constant handler is a shortcut for a handler that returns it. It must
	// not be a shortcut around the hooks that guard the route.
	describe('constant handler behind every kind of hook', () => {
		const handlers = {
			string: 'secret',
			object: { secret: true },
			response: new Response('secret'),
			file: file('test/images/aris-yuzu.jpg')
		}

		for (const [name, handler] of Object.entries(handlers))
			it(`${name}: beforeHandle still guards it`, async () => {
				const calls = { transform: 0, beforeHandle: 0, afterHandle: 0 }

				const app = new Elysia({ aot })
					.onParse(() => {})
					.onTransform(() => {
						calls.transform++
					})
					.onBeforeHandle(({ headers }) => {
						calls.beforeHandle++

						if (!headers.authorization) return deny()
					})
					.onAfterHandle(() => {
						calls.afterHandle++
					})
					.get('/', handler)

				const denied = await app.handle(req('/'))
				expect(denied.status).toBe(401)
				expect(await denied.text()).toBe('denied')

				const allowed = await app.handle(
					req('/', { headers: { authorization: 'a' } })
				)
				expect(allowed.status).toBe(200)

				expect(calls.transform).toBe(2)
				expect(calls.beforeHandle).toBe(2)
				// compiled mode also runs afterHandle for a beforeHandle response
				expect(calls.afterHandle).toBeGreaterThan(0)
			})
	})
	// mapResponse is the last say on what leaves the server, eg. to redact
	// or wrap a value. It has to see every response a route produces.
	describe('mapResponse sees every response', () => {
		const redact = ({ response }: { response: unknown }) =>
			typeof response === 'string' && response.includes('secret')
				? new Response('[redacted]')
				: undefined

		const routes = {
			'handler value': (app: Elysia) => app.get('/', () => 'secret'),
			'async handler value': (app: Elysia) =>
				app.get('/', async () => 'secret'),
			'beforeHandle value': (app: Elysia) =>
				app.get('/', () => 'never', { beforeHandle: () => 'secret' }),
			'afterHandle value': (app: Elysia) =>
				app.get('/', () => 'public', { afterHandle: () => 'secret' }),
			'value with headers set': (app: Elysia) =>
				app.get('/', ({ set }) => {
					set.headers['x-request-id'] = '1'

					return 'secret'
				})
		}

		for (const [name, route] of Object.entries(routes)) {
			it(`global hook: ${name}`, async () => {
				const app = route(new Elysia({ aot }).mapResponse(redact))

				const response = await app.handle(req('/'))

				expect(await response.text()).toBe('[redacted]')
			})

			it(`async global hook: ${name}`, async () => {
				const app = route(
					new Elysia({ aot }).mapResponse(async (c) => redact(c))
				)

				const response = await app.handle(req('/'))

				expect(await response.text()).toBe('[redacted]')
			})
		}

		it('route hook', async () => {
			const app = new Elysia({ aot })
				.get('/', () => 'secret', { mapResponse: redact })
				.get('/other', () => 'secret')

			expect(await app.handle(req('/')).then((x) => x.text())).toBe(
				'[redacted]'
			)
			expect(await app.handle(req('/other')).then((x) => x.text())).toBe(
				'secret'
			)
		})

		it('a hook that returns nothing leaves the response as is', async () => {
			const app = new Elysia({ aot })
				.mapResponse(() => {})
				.get('/', () => ({ hello: 'world' }))

			const response = await app.handle(req('/'))

			expect(await response.json()).toEqual({ hello: 'world' })
		})

		it('the first hook that returns a value decides', async () => {
			const app = new Elysia({ aot })
				.mapResponse(() => {})
				.mapResponse(() => 'first')
				.mapResponse(() => 'second')
				.get('/', () => 'handler')

			const response = await app.handle(req('/'))

			expect(await response.text()).toBe('first')
		})

		it('sees a status returned from beforeHandle', async () => {
			const app = new Elysia({ aot })
				.mapResponse(({ response }) =>
					response instanceof ElysiaCustomStatusResponse
						? new Response('[redacted]', { status: response.code })
						: undefined
				)
				.get('/', () => 'never', {
					beforeHandle: () => status(401, 'secret')
				})

			const response = await app.handle(req('/'))

			expect(response.status).toBe(401)
			expect(await response.text()).toBe('[redacted]')
		})
	})

	// A name is data. Whatever a parser or a decorator is called, it is
	// looked up by that name and never becomes part of the handler's code.
	describe('names are not compiled as code', () => {
		const names = [
			`x'];globalThis.__injected=true;var _=parser['x`,
			`x'](c);globalThis.__injected=true;//`,
			`a'b"c\\d\ne`,
			'with space',
			'content-type/x'
		]

		for (const name of names) {
			it(`parser ${JSON.stringify(name)}`, async () => {
				// @ts-ignore
				delete globalThis.__injected

				const post = () =>
					new Request('http://localhost/', {
						method: 'POST',
						headers: { 'content-type': 'application/custom' },
						body: 'hello'
					})

				const named = new Elysia({ aot })
					.parser(name, ({ request }) => request.text())
					.post('/', ({ body }) => body, {
						// dynamic mode reads the body again for the next parser
						parse: aot ? [name, 'json'] : [name]
					})

				expect(await named.handle(post()).then((x) => x.text())).toBe(
					'hello'
				)

				const single = new Elysia({ aot })
					.parser(name, ({ request }) => request.text())
					.post('/', ({ body }) => body, { parse: name })

				expect(await single.handle(post()).then((x) => x.text())).toBe(
					'hello'
				)

				// @ts-ignore
				expect(globalThis.__injected).toBeUndefined()
			})

			it(`traced hook ${JSON.stringify(name)}`, async () => {
				// @ts-ignore
				delete globalThis.__injected

				const hook = () => {}
				Object.defineProperty(hook, 'name', { value: name })

				const app = new Elysia({ aot })
					.trace(() => {})
					.get('/', () => 'ok', { beforeHandle: hook })

				expect(await app.handle(req('/')).then((x) => x.text())).toBe(
					'ok'
				)

				// @ts-ignore
				expect(globalThis.__injected).toBeUndefined()
			})

			it(`decorator ${JSON.stringify(name)}`, async () => {
				// @ts-ignore
				delete globalThis.__injected

				const app = new Elysia({ aot })
					.decorate(name, 'value')
					.get('/', (context: any) => context[name])
					.get('/id/:id', (context: any) => context[name])

				for (const path of ['/', '/id/1'])
					expect(
						await app.handle(req(path)).then((x) => x.text())
					).toBe('value')

				// @ts-ignore
				expect(globalThis.__injected).toBeUndefined()
			})
		}
	})
})
