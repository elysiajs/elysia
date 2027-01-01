/* eslint-disable @typescript-eslint/no-unused-vars */
import { Elysia, t, status } from '../../src'
import { clearContextCache, createContext } from '../../src/context'

import { describe, expect, it } from 'bun:test'
import { sleep } from 'bun'

import { post } from '../utils'

const asyncPlugin = async (app: Elysia) => app.get('/async', () => 'async')
const lazyPlugin = import('../modules')
const lazyNamed = lazyPlugin.then((x) => x.lazy)

describe('Modules', () => {
	it('inline async', async () => {
		const app = new Elysia().use(async (app) =>
			app.get('/async', () => 'async')
		)

		await app.modules

		const res = await app.handle('/async').then((r) => r.text())

		expect(res).toBe('async')
	})

	it('async', async () => {
		const app = new Elysia().use(asyncPlugin)

		await app.modules

		const res = await app.handle('/async').then((r) => r.text())

		expect(res).toBe('async')
	})

	it('inline import', async () => {
		const app = new Elysia().use(import('../modules'))

		await app.modules

		const res = await app.handle('/lazy').then((r) => r.text())

		expect(res).toBe('lazy')
	})

	it('import', async () => {
		const app = new Elysia().use(lazyPlugin)

		await app.modules

		const res = await app.handle('/lazy').then((r) => r.text())

		expect(res).toBe('lazy')
	})

	it('import non default', async () => {
		const app = new Elysia().use(lazyNamed)

		await app.modules

		const res = await app.handle('/lazy').then((r) => r.text())

		expect(res).toBe('lazy')
	})

	it('inline import non default', async () => {
		const app = new Elysia().use(import('../modules'))

		await app.modules

		const res = await app.handle('/lazy').then((r) => r.text())

		expect(res).toBe('lazy')
	})

	it('register async and lazy path', async () => {
		const app = new Elysia()
			.use(import('../modules'))
			.use(asyncPlugin)
			.get('/', () => 'hi')

		await app.modules

		const res = await app.handle('/async')

		expect(res.status).toEqual(200)
	})

	it('handle other routes while lazy load', async () => {
		const app = new Elysia().use(import('../timeout')).get('/', () => 'hi')

		const res = await app.handle('/').then((r) => r.text())

		expect(res).toBe('hi')
	})

	it('refreshes context after an early request while an async plugin is pending', async () => {
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})

		const app = new Elysia()
			.get('/', (context: any) => ({
				decorated: context.decorated ?? null,
				stated: context.store?.stated ?? null
			}))
			.use(async (app) => {
				await gate

				return app
					.decorate('decorated', 'decorated-value')
					.state('stated', 'stated-value')
					.headers({ 'x-async-default': 'ready' })
			})

		const early = await app.handle('/')
		expect(await early.json()).toEqual({
			decorated: null,
			stated: null
		})
		expect(early.headers.get('x-async-default')).toBeNull()

		release()
		await app.modules

		const ready = await app.handle('/')
		expect(await ready.json()).toEqual({
			decorated: 'decorated-value',
			stated: 'stated-value'
		})
		expect(ready.headers.get('x-async-default')).toBe('ready')
	})

	it('keeps per-app context invalidation separate from global clearing', () => {
		const first = new Elysia().decorate('marker', 'first')
		const second = new Elysia().decorate('marker', 'second')
		const FirstContext = createContext(first)
		const SecondContext = createContext(second)

		clearContextCache(first)
		expect(createContext(first)).not.toBe(FirstContext)
		expect(createContext(second)).toBe(SecondContext)

		clearContextCache()
		expect(createContext(second)).not.toBe(SecondContext)
	})

	it('handle deferred import', async () => {
		const app = new Elysia().use(import('../modules'))

		await app.modules

		const res = await app.handle('/lazy').then((x) => x.text())

		expect(res).toBe('lazy')
	})

	it('re-compile on async plugin', async () => {
		const app = new Elysia().use(async (app) => {
			await new Promise((resolve) => setTimeout(resolve, 1))

			return app.get('/', () => 'hi')
		})

		await app.modules

		const res = await app.handle('/').then((x) => x.text())

		expect(res).toBe('hi')
	})

	it('applies async plugin decorators and state, but not derives, to earlier routes', async () => {
		const app = new Elysia()
			.use(async (app) => {
				await sleep(0)

				return app
					.decorate('decorated', 'decorated-value')
					.state('stated', 'stated-value')
					.derive(() => ({ derived: 'derived-value' }))
			})
			.get('/', (c: any) => ({
				decorated: c.decorated ?? null,
				stated: c.store?.stated ?? null,
				derived: c.derived ?? null
			}))

		await app.modules

		const res = await app.handle('/').then((r) => r.json())

		expect(res).toEqual({
			decorated: 'decorated-value',
			stated: 'stated-value',
			derived: null
		})
	})

	// an app that served before its module settled rebuilds at settle, so
	// the failure of that rebuild is what modules reports
	// A route served while a plugin is pending compiles without that plugin's
	// macro. If the rebuild after the plugin lands fails and a later build
	// succeeds, it must recompile: a stale pre-plugin handler table must never
	// outlive the plugin that replaced it (an auth macro would be skipped)
	it('recompiles after a failed async rebuild instead of reusing pre-plugin handlers', async () => {
		let resolvePlugin!: (plugin: Elysia) => void
		const plugin = new Promise<Elysia>((resolve) => {
			resolvePlugin = resolve
		})
		let calls = 0
		const flaky = new Elysia({ name: 'flaky' }).macro({
			tag: () => {
				if (calls++ === 0) throw new Error('once')

				return { beforeHandle: () => 'tagged' }
			}
		})
		const app = new Elysia()
			.get('/', { tag: true } as any, () => 'plain')
			.use(plugin)

		expect(await app.handle('/').then((r) => r.text())).toBe('plain')

		resolvePlugin(flaky)
		await expect(app.modules).rejects.toThrow('once')

		expect(await app.handle('/').then((r) => r.text())).toBe('tagged')
	})

	it('preserves async router-build failures across modules reads after serving', async () => {
		let resolvePlugin!: (plugin: Elysia) => void
		const plugin = new Promise<Elysia>((resolve) => {
			resolvePlugin = resolve
		})
		const app = new Elysia().use(plugin)

		expect((await app.handle('/')).status).toBe(404)

		const waiting = [app.modules, app.modules]
		resolvePlugin(
			new Elysia().get(
				'/bad',
				{ query: 'MissingAsyncModel' as any },
				() => 'bad'
			)
		)

		const firstReads = await Promise.allSettled(waiting)
		const firstErrors = firstReads.map((result) => {
			expect(result.status).toBe('rejected')
			return result.status === 'rejected' ? result.reason : undefined
		})

		expect((firstErrors[0] as Error).message).toContain('MissingAsyncModel')
		expect(firstErrors[1]).toBe(firstErrors[0])

		const [laterRead] = await Promise.allSettled([app.modules])
		expect(laterRead.status).toBe('rejected')
		expect(
			laterRead.status === 'rejected' ? laterRead.reason : undefined
		).toBe(firstErrors[0])
	})

	it.each([
		['undefined', undefined],
		['null', null]
	] as const)(
		'preserves a %s async router-build failure across modules reads after serving',
		async (_name, failure) => {
			let resolvePlugin!: (plugin: (app: Elysia) => Elysia) => void
			let macroCalls = 0
			const plugin = new Promise<(app: Elysia) => Elysia>((resolve) => {
				resolvePlugin = resolve
			})
			const app = new Elysia()
				.macro({
					lateFailure: (_enabled: boolean) => {
						macroCalls++
						throw failure
					}
				})
				.use(plugin)

			// served before settling, so the failing route arrives with the
			// module and fails the rebuild at settle
			expect((await app.handle('/')).status).toBe(404)
			const waiting = [app.modules, app.modules]

			expect(macroCalls).toBe(0)
			resolvePlugin((app) =>
				app.get('/bad', { lateFailure: true } as any, () => 'bad')
			)

			for (const result of await Promise.allSettled(waiting)) {
				expect(result.status).toBe('rejected')
				if (result.status === 'rejected')
					expect(result.reason).toBe(failure)
			}
			expect(macroCalls).toBe(1)

			const [later] = await Promise.allSettled([app.modules])
			expect(later.status).toBe('rejected')
			if (later.status === 'rejected') expect(later.reason).toBe(failure)
		}
	)

	// Nothing is built while a plugin is pending, so a captured early fetch
	// cannot keep serving a stale compiled slot. An app that has not served
	// does not build at settle either: modules resolves and the failure
	// surfaces on every request, the same as a sync app with the same route
	it('fails a captured early fetch loud when the deferred first build fails', async () => {
		let resolvePlugin!: (plugin: (app: Elysia) => Elysia) => void
		const plugin = new Promise<(app: Elysia) => Elysia>((resolve) => {
			resolvePlugin = resolve
		})
		const app = new Elysia()
			.get(
				'/stable/:id',
				{ lateSchema: true } as any,
				({ params }) => params.id
			)
			.use(plugin)

		const captured = app.fetch
		const early = Promise.resolve(
			captured(new Request('http://e.ly/stable/1'))
		)

		resolvePlugin((app) =>
			app.macro({
				lateSchema: () => ({ query: 'MissingLateModel' as any })
			})
		)
		const [modules] = await Promise.allSettled([app.modules])
		expect(modules.status).toBe('fulfilled')

		await expect(early).rejects.toThrow('MissingLateModel')
		await expect(
			Promise.resolve().then(() =>
				captured(new Request('http://e.ly/stable/2'))
			)
		).rejects.toThrow('MissingLateModel')
		await expect(app.handle('/stable/3')).rejects.toThrow(
			'MissingLateModel'
		)
	})

	// A consumed plugin is built by its parent. Built on its own at settle it
	// lacked the parent's models (and, under AOT, the manifest), so its
	// modules rejected and the parent dropped its routes
	it('does not build a consumed async plugin on its own', async () => {
		const routes = new Elysia().post(
			'/state',
			{ body: 'body' } as any,
			({ body }) => body
		)
		const app = new Elysia()
			.model({ body: t.Object({ theme: t.String() }) })
			.use(new Elysia({ name: 'api' }).use(Promise.resolve(routes)))

		await app.modules

		const ok = await app.handle(post('/state', { theme: 'x' }))
		expect(ok.status).toBe(200)
		expect(await ok.json()).toEqual({ theme: 'x' })
		expect((await app.handle(post('/state', { theme: 1 }))).status).toBe(
			422
		)
	})

	it('do not duplicate functional async plugin lifecycle', async () => {
		const plugin = async (app: Elysia) => app.get('/', () => 'yay')

		let fired = 0

		const app = new Elysia()
			.use(plugin)
			.onRequest(() => {
				fired++
			})
			.compile()

		await app.modules
		await app.handle('/')

		expect(fired).toBe(1)
	})

	it('do not duplicate instance async plugin lifecycle', async () => {
		const plugin = async () => new Elysia().get('/', () => 'yay')

		let fired = 0

		const app = new Elysia()
			.use(plugin())
			.onRequest(() => {
				fired++
			})
			.compile()

		await app.modules
		await app.handle('/')

		expect(fired).toBe(1)
	})

	it('handle nested async plugin', async () => {
		const yay = async () => {
			await Bun.sleep(2)

			return new Elysia({ name: 'yay' }).get('/yay', 'yay')
		}

		const wrapper = new Elysia({ name: 'wrapper' }).use(yay())

		const app = new Elysia().use(wrapper)

		await app.modules

		const response = await app.handle('/yay')

		expect(response.status).toBe(200)
	})

	it('handle recursive nested async plugins', async () => {
		const delay = <T extends (...args: any) => any>(
			callback: T,
			ms = 617
		): Promise<ReturnType<T>> => Bun.sleep(ms).then(() => callback())

		const yay = () => delay(() => new Elysia().get('/nested', 'hi!'), 1)
		const yay2 = () => delay(() => new Elysia().use(yay), 5)
		const yay3 = () => delay(() => new Elysia().use(yay2), 10)
		const wrapper = new Elysia().use(async () => delay(() => yay3(), 6.17))

		const app = new Elysia().use(wrapper)

		await app.modules

		const response = await app.handle('/nested')

		expect(response.status).toBe(200)
	})

	it('register dynamic import routes inside guard', async () => {
		const app = new Elysia().guard({}, (app) =>
			app.use(import('../modules').then((m) => m.lazyInstance))
		)

		await app.modules

		const res = await app.handle('/lazy-instance')

		expect(res.status).toBe(200)
		await expect(res.text()).resolves.toBe('lazy-instance')
	})

	it('register multiple dynamic import routes inside guard', async () => {
		const lazyA = Promise.resolve(new Elysia().get('/a', () => 'a'))
		const lazyB = Promise.resolve(new Elysia().get('/b', () => 'b'))

		let hookCalls = 0

		const app = new Elysia().guard(
			{
				beforeHandle: () => {
					hookCalls++
				}
			},
			(app) => app.use(lazyA).use(lazyB)
		)

		await app.modules

		expect((await app.handle('/a')).status).toBe(200)
		expect((await app.handle('/b')).status).toBe(200)
		expect(hookCalls).toBe(2)
	})

	it('register dynamic import routes inside guard with hook', async () => {
		let called = false

		const app = new Elysia().guard(
			{
				beforeHandle: () => {
					called = true
				}
			},
			(app) => app.use(import('../modules').then((m) => m.lazyInstance))
		)

		await app.modules

		await app.handle('/lazy-instance')

		expect(called).toBe(true)
	})
})

// Workers, Vercel and `export default { fetch: app.fetch }` never call
// listen(), so app.fetch itself must not serve the app half-registered
describe('fetch while async plugins are pending', () => {
	const pendingPlugin = () => {
		const gate = Promise.withResolvers<void>()
		const plugin = gate.promise.then(() =>
			new Elysia()
				.decorate('decorated', 'decorated-value')
				.get('/lazy', ({ decorated }) => decorated)
		)

		return { gate, plugin }
	}

	it('holds a request on the exported fetch until the plugin lands', async () => {
		const { gate, plugin } = pendingPlugin()
		const app = new Elysia().use(plugin).get('/sync', () => 'sync')
		const exported = { fetch: app.fetch }

		let settled = false
		const early = Promise.resolve(
			exported.fetch(new Request('http://e.ly/lazy'))
		).then((response) => {
			settled = true
			return response
		})

		await sleep(0)
		expect(settled).toBe(false)

		gate.resolve()
		const response = await early
		expect(response.status).toBe(200)
		expect(await response.text()).toBe('decorated-value')
	})

	it('serves plugin context through a fetch captured before settle', async () => {
		const { gate, plugin } = pendingPlugin()
		const app = new Elysia()
			.use(plugin)
			.get('/sync', (context: any) => context.decorated ?? null)
		const captured = app.fetch

		gate.resolve()
		await app.modules

		const response = await captured(new Request('http://e.ly/sync'))
		expect(await response.text()).toBe('decorated-value')
	})

	it('waits for nested async plugins', async () => {
		const app = new Elysia().use(async (app) => {
			await sleep(1)

			return app.use(
				sleep(1).then(() => new Elysia().get('/deep', () => 'deep'))
			)
		})

		const response = await app.fetch(new Request('http://e.ly/deep'))
		expect(await response.text()).toBe('deep')
	})

	it('handles a queued rejection immediately but reports failures in plugin order', async () => {
		const first = new Error('slow failure')
		const second = new Error('fast failure')
		const slow = Promise.withResolvers<Elysia>()
		const app = new Elysia()
			.get('/sync', () => 'sync')
			.use(slow.promise)
			.use(Promise.reject(second))
		const modules = app.modules

		// An unhandled rejection would surface before the first plugin settles.
		await sleep(1)

		const errors: unknown[] = []
		const orig = console.error
		console.error = (error: unknown) => errors.push(error)

		try {
			slow.reject(first)
			await expect(modules).rejects.toBe(first)
			expect(errors).toEqual([first, second])
			expect(app.pending).toBe(false)
			const response = await app.fetch(new Request('http://e.ly/sync'))
			expect(response.status).toBe(500)
		} finally {
			console.error = orig
		}
	})

	// the failed plugin may have been the auth gate, so the exported fetch
	// fails closed like listen()
	it('answers 500 once a pending plugin rejects', async () => {
		const errors: unknown[] = []
		const orig = console.error
		console.error = (error: unknown) => errors.push(error)

		try {
			const app = new Elysia()
				.get('/sync', () => 'sync')
				.use(sleep(1).then(() => Promise.reject(new Error('boom'))))

			const response = await app.fetch(new Request('http://e.ly/sync'))
			expect(response.status).toBe(500)
			expect(await response.text()).not.toContain('sync')
			expect(errors.length).toBeGreaterThan(0)
		} finally {
			console.error = orig
		}
	})

	it('keeps answering 500 on later requests and on a fetch captured early', async () => {
		const orig = console.error
		console.error = () => {}

		try {
			const app = new Elysia()
				.get('/sync', () => 'sync')
				.use(sleep(1).then(() => Promise.reject(new Error('boom'))))

			const captured = app.fetch
			const first = await captured(new Request('http://e.ly/sync'))
			const second = await captured(new Request('http://e.ly/sync'))
			const third = await app.fetch(new Request('http://e.ly/sync'))

			expect(first.status).toBe(500)
			expect(second.status).toBe(500)
			expect(third.status).toBe(500)
		} finally {
			console.error = orig
		}
	})

	it('does not serve a protected route when the gate plugin fails', async () => {
		const orig = console.error
		console.error = () => {}

		try {
			const auth = async (app: Elysia) => {
				await sleep(5)
				throw new Error('jwks fetch failed')
				// never reached
				return app.onBeforeHandle('global', () => status(401))
			}
			const app = new Elysia().use(auth).get('/secret', () => 'SECRET')

			const response = await app.fetch(new Request('http://e.ly/secret'))
			expect(response.status).toBe(500)
			expect(await response.text()).not.toContain('SECRET')
		} finally {
			console.error = orig
		}
	})

	it('handle still dispatches after a plugin rejects', async () => {
		const orig = console.error
		console.error = () => {}

		try {
			const app = new Elysia()
				.get('/sync', () => 'sync')
				.use(sleep(1).then(() => Promise.reject(new Error('boom'))))

			await app.modules.catch(() => {})

			expect(await (await app.handle('/sync')).text()).toBe('sync')

			// handle filled the fetch cache, the getter must still fail closed
			const response = await app.fetch(new Request('http://e.ly/sync'))
			expect(response.status).toBe(500)
		} finally {
			console.error = orig
		}
	})

	// a plugin added once the first batch settled starts a new chain: it must
	// not forget the rejection, the gate is still missing
	it('stays closed when an async plugin is added after the gate rejected', async () => {
		const orig = console.error
		console.error = () => {}

		try {
			const app = new Elysia()
				.use(sleep(1).then(() => Promise.reject(new Error('gate'))))
				.get('/secret', () => 'SECRET')

			await app.modules.catch(() => {})

			app.use(
				sleep(1).then(() => new Elysia().get('/late', () => 'late'))
			)

			// held on the new chain, then answered by the failure
			const pending = await app.fetch(new Request('http://e.ly/secret'))
			expect(pending.status).toBe(500)
			expect(await pending.text()).not.toContain('SECRET')

			await expect(app.modules).rejects.toThrow('gate')

			const settled = await app.fetch(new Request('http://e.ly/secret'))
			expect(settled.status).toBe(500)
			expect(await settled.text()).not.toContain('SECRET')
		} finally {
			console.error = orig
		}
	})

	it('serves normally when every async plugin lands', async () => {
		const app = new Elysia()
			.get('/sync', () => 'sync')
			.use(sleep(1).then(() => new Elysia().get('/lazy', () => 'lazy')))

		const response = await app.fetch(new Request('http://e.ly/lazy'))
		expect(await response.text()).toBe('lazy')
	})

	// handle() builds a partial handler while pending; it must not become the
	// cached fetch a deployment exports
	it('keeps an early handle from leaking a partial fetch', async () => {
		const { gate, plugin } = pendingPlugin()
		const app = new Elysia().use(plugin).get('/sync', () => 'sync')

		expect((await app.handle('/lazy')).status).toBe(404)

		const early = Promise.resolve(
			app.fetch(new Request('http://e.ly/lazy'))
		)
		gate.resolve()

		expect((await early).status).toBe(200)
	})

	it('returns the built handler once settled', async () => {
		const { gate, plugin } = pendingPlugin()
		const app = new Elysia().use(plugin)

		gate.resolve()
		await app.modules

		expect(app.fetch).toBe(app.fetch)
	})

	// app.handle keeps partial dispatch: a plugin dispatching to its own app
	// during setup would otherwise wait on app.modules, which waits on it
	it('lets a plugin dispatch through handle after its first await', async () => {
		const app = new Elysia().get('/sync', () => 'sync')
		let seen: string | undefined

		app.use(async (app) => {
			await Promise.resolve()
			seen = await app.handle('/sync').then((r) => r.text())

			return app.get('/late', () => 'late')
		})

		await app.modules
		expect(seen).toBe('sync')
		expect(await app.handle('/late').then((r) => r.text())).toBe('late')
	})

	// Dispatching before the first await seals the app (as in 1.x and every
	// earlier 2.0 build), so the plugin's later registration fails loud
	// instead of hanging
	it('fails loud when a plugin dispatches through handle before its first await', async () => {
		const orig = console.error
		console.error = () => {}

		try {
			const app = new Elysia().get('/sync', () => 'sync')
			let seen: string | undefined

			app.use(async (app) => {
				seen = await app.handle('/sync').then((r) => r.text())

				return app.get('/late', () => 'late')
			})

			await expect(app.modules).rejects.toThrow('sealed')
			expect(seen).toBe('sync')
		} finally {
			console.error = orig
		}
	})
})
