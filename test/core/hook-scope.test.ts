import { describe, expect, it } from 'bun:test'
import { Elysia } from '../../src'

// `test/types/lifecycle/hook-scope-literal.ts` covers unknown scopes: types
// reject them, so nothing checks them at runtime
describe('hook scope', () => {
	for (const scope of [{ as: 'scoped' }, { as: 'global' }])
		it(`guard rejects ${JSON.stringify(scope)}`, () => {
			expect(() =>
				new Elysia().guard(scope as any, { beforeHandle() {} })
			).toThrow(/was removed in 2\.0/)
		})

	it('accepts every 2.0 scope', async () => {
		const plugin = new Elysia()
			.onBeforeHandle('plugin', ({ set }) => {
				set.headers['x-plugin'] = '1'
			})
			.onBeforeHandle('global', ({ set }) => {
				set.headers['x-global'] = '1'
			})
			.onBeforeHandle('local', () => {})

		const app = new Elysia().use(plugin).get('/', () => 'ok')
		const res = await app.handle(new Request('http://localhost/'))

		expect(res.headers.get('x-plugin')).toBe('1')
		expect(res.headers.get('x-global')).toBe('1')
	})

	// `.as()` used to lift every hook into the parent whatever the target, so
	// a 1.x `.as('scoped')`, an `.as('local')` or a typo failed open
	it('rejects an unknown .as() scope', () => {
		for (const scope of ['scoped', 'local', 'Global', undefined])
			expect(() =>
				new Elysia().onBeforeHandle(() => {}).as(scope as any)
			).toThrow('[Elysia] Invalid .as() scope')

		expect(() => new Elysia().as('scoped' as any)).toThrow(
			"1.x 'scoped' is 'plugin'"
		)
	})

	// 1.x `schema: 'standalone'` silently fell back to the override channel,
	// so a guard's own validation stopped running under routes with a schema
	it('rejects an unknown guard schema mode', () => {
		for (const schema of ['standalone', 'Merge'])
			expect(() =>
				new Elysia().guard({ schema: schema as any }, (app) => app)
			).toThrow('[Elysia] Invalid guard schema')

		expect(() =>
			new Elysia().guard({ schema: 'merge' }, (app) => app)
		).not.toThrow()
		expect(() =>
			new Elysia().guard({ schema: 'override' }, (app) => app)
		).not.toThrow()
	})
})

// 1.x plugins passed `{ as: 'scoped' | 'global' | 'local' }`. Silently
// treating an object scope as `'local'` would downgrade a `'scoped'` auth
// hook, so 2.0 rejects it loudly
describe('removed 1.x { as } hook options', () => {
	const removed = '{ as: scope } was removed in 2.0'
	const noop = () => {}

	for (const options of [
		{ as: 'scoped' },
		{ as: 'global' },
		{ as: 'local' },
		{}
	])
		it(`rejects ${JSON.stringify(options)} on hook methods`, () => {
			expect(() =>
				new Elysia().onBeforeHandle(options as any, noop)
			).toThrow(removed)
			expect(() =>
				new Elysia().derive(options as any, () => ({ x: 1 }))
			).toThrow(removed)
			expect(() =>
				new Elysia().mapDerive(options as any, () => ({ x: 1 }))
			).toThrow(removed)
			expect(() => new Elysia().onError(options as any, noop)).toThrow(
				removed
			)
			expect(() =>
				new Elysia().onError(options as any, Error, noop)
			).toThrow(removed)
			expect(() => new Elysia().trace(options as any, noop)).toThrow(
				removed
			)
			expect(() =>
				new Elysia().mapResponse(options as any, noop)
			).toThrow(removed)
			expect(() => new Elysia().onParse(options as any, noop)).toThrow(
				removed
			)
			expect(() =>
				new Elysia().onTransform(options as any, noop)
			).toThrow(removed)
			expect(() =>
				new Elysia().onAfterHandle(options as any, noop)
			).toThrow(removed)
			expect(() =>
				new Elysia().onAfterResponse(options as any, noop)
			).toThrow(removed)
		})

	it('still accepts an array of handlers without a scope', async () => {
		const app = new Elysia()
			.onBeforeHandle([
				({ set }) => {
					set.headers['x-a'] = '1'
				},
				({ set }) => {
					set.headers['x-b'] = '2'
				}
			])
			.get('/', () => 'ok')

		const res = await app.handle(new Request('http://localhost/'))
		expect(res.headers.get('x-a')).toBe('1')
		expect(res.headers.get('x-b')).toBe('2')
	})
})

// 1.x `resolve` is never installed in 2.0, so an auth gate written as
// `resolve` would silently stop guarding. It must throw instead
describe('removed resolve hook key', () => {
	const removed = '"resolve" was removed in 2.0'
	const noop = () => {}

	it('rejects it in an object macro', () => {
		expect(() =>
			new Elysia().macro({ auth: { resolve: noop } as any })
		).toThrow(removed)
	})

	it('rejects it in a route hook', () => {
		expect(() =>
			new Elysia().get('/s', { resolve: noop } as any, () => 'x')
		).toThrow(removed)
	})

	it('rejects it in guard(hook)', () => {
		expect(() => new Elysia().guard({ resolve: noop } as any)).toThrow(
			removed
		)
	})

	it('rejects it in guard(hook, cb)', () => {
		expect(() =>
			new Elysia().guard({ resolve: noop } as any, (app) => app)
		).toThrow(removed)
	})

	it('rejects it in group(prefix, hook, cb)', () => {
		expect(() =>
			(new Elysia() as any).group('/g', { resolve: noop }, (app: any) => app)
		).toThrow(removed)
	})

	it('fails closed for a function macro', async () => {
		const app = new Elysia()
			.macro({ auth: () => ({ resolve: noop }) } as any)
			.get('/s', { auth: true } as any, () => 'secret')

		const result = await app
			.handle(new Request('http://localhost/s'))
			.then(
				(r) => r.status,
				() => 500
			)

		expect(result).toBe(500)
	})

	it('keeps a user macro named resolve working', async () => {
		const app = new Elysia()
			.macro({ resolve: { beforeHandle: () => 'gated' } } as any)
			.get('/s', { resolve: true } as any, () => 'x')

		const res = await app.handle(new Request('http://localhost/s'))
		expect(res.status).toBe(200)
		expect(await res.text()).toBe('gated')
	})

	it('accepts resolve: undefined', () => {
		expect(() =>
			new Elysia().get('/s', { resolve: undefined } as any, () => 'x')
		).not.toThrow()
	})

	it('keeps a resolve macro defined after the route working', async () => {
		const app = (new Elysia() as any)
			.get('/s', { resolve: true }, () => 'x')
			.macro({ resolve: { beforeHandle: () => 'gated' } })

		const res = await app.handle(new Request('http://localhost/s'))
		expect(res.status).toBe(200)
		expect(await res.text()).toBe('gated')
	})

	it('keeps a parent resolve macro used by a plugin route working', async () => {
		const app = (new Elysia() as any)
			.macro({ resolve: { beforeHandle: () => 'gated' } })
			.use((new Elysia() as any).get('/s', { resolve: true }, () => 'x'))

		const res = await app.handle(new Request('http://localhost/s'))
		expect(res.status).toBe(200)
		expect(await res.text()).toBe('gated')
	})

	it('rejects an array value like a function', () => {
		expect(() =>
			new Elysia().get('/s', { resolve: [noop] } as any, () => 'x')
		).toThrow(removed)
	})
})
