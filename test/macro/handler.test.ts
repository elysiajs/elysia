import { describe, it, expect, afterEach } from 'bun:test'
import { Elysia } from '../../src'
import { Validator } from '../../src/validator'
import { Compiled } from '../../src/compile/aot'
import { compileFromFrozenHandler } from '../aot/_manifest'

describe('Macro handler', () => {
	it('wraps the handler and sees the same context', async () => {
		const order: string[] = []
		const seen: unknown[] = []

		const app = new Elysia()
			.macro({
				tap: {
					handler: (handler) => (context) => {
						order.push('wrap in')
						seen.push(context)
						const value = handler(context)
						order.push('wrap out')
						return value
					}
				}
			})
			.get('/', { tap: true }, (context) => {
				order.push('handler')
				seen.push(context)
				return 'ok'
			})

		await expect(app.handle('/').then((x) => x.text())).resolves.toBe('ok')
		expect(order).toEqual(['wrap in', 'handler', 'wrap out'])
		expect(seen[0]).toBe(seen[1])
	})

	it('replaces the handler value before afterHandle', async () => {
		let afterHandleSaw: unknown

		const app = new Elysia()
			.macro({
				replace: {
					handler: (handler) => (context) => {
						handler(context)
						return 'replaced'
					}
				}
			})
			.get(
				'/',
				{
					replace: true,
					afterHandle: ({ responseValue }) => {
						afterHandleSaw = responseValue
					}
				},
				() => 'original'
			)

		await expect(app.handle('/').then((x) => x.text())).resolves.toBe(
			'replaced'
		)
		expect(afterHandleSaw).toBe('replaced')
	})

	it('composes with the macro listed later in the route options outermost', async () => {
		const order: string[] = []
		const wrap = (name: string) => ({
			handler: (handler: Function) => (context: unknown) => {
				order.push(`${name} in`)
				const value = handler(context)
				order.push(`${name} out`)
				return value
			}
		})

		const app = new Elysia()
			.macro({ a: wrap('a'), b: wrap('b') })
			.get('/', { a: true, b: true }, () => {
				order.push('handler')
				return 'ok'
			})

		await app.handle('/')

		expect(order).toEqual(['b in', 'a in', 'handler', 'a out', 'b out'])
	})

	it('runs a shared wrapper once per distinct macro, in nesting order', async () => {
		const bracket = (handler: Function) => (context: unknown) =>
			`[${handler(context)}]`

		// A wrapper must stay a single entry even when concat would spread it.
		Object.assign(bracket, { [Symbol.isConcatSpreadable]: true })

		const app = new Elysia()
			.macro({ inner: { handler: bracket } })
			.macro({
				middle: {
					inner: true,
					handler: (handler) => (context) => `<${handler(context)}>`
				},
				outer: { handler: bracket }
			})
			.get('/pair', { inner: true, outer: true }, () => 'ok')
			.get(
				'/nested',
				{ inner: true, middle: true, outer: true },
				() => 'ok'
			)

		expect(await (await app.handle('/pair')).text()).toBe('[[ok]]')
		// The middle macro also selects inner, which should still run only once.
		expect(await (await app.handle('/nested')).text()).toBe('[<[ok]>]')
	})

	it.each([
		[false, false, 'ok'],
		[true, false, '[ok]'],
		[false, true, '[ok]'],
		[true, true, '[[ok]]']
	] as const)(
		'skips absent wrappers (inner: %s, outer: %s)',
		async (inner, outer, expected) => {
			const bracket = (handler: Function) => (context: unknown) =>
				`[${handler(context)}]`
			const optional = (enabled: boolean) => ({
				handler: enabled ? bracket : undefined
			})

			const app = new Elysia()
				.macro({ inner: optional, outer: optional })
				.get('/', { inner, outer }, () => 'ok')

			expect(await (await app.handle('/')).text()).toBe(expected)
		}
	)

	it('runs lifecycle hooks around the wrapper, a macro without handler is unchanged', async () => {
		const order: string[] = []

		const app = new Elysia()
			.macro({
				plain: {
					beforeHandle: () => {
						order.push('beforeHandle')
					}
				},
				tap: {
					handler: (handler) => (context) => {
						order.push('wrap')
						return handler(context)
					}
				}
			})
			.get(
				'/',
				{
					plain: true,
					tap: true,
					afterHandle: () => {
						order.push('afterHandle')
					}
				},
				() => {
					order.push('handler')
					return 'ok'
				}
			)
			.get('/plain', { plain: true }, () => 'plain')

		await app.handle('/')
		expect(order).toEqual([
			'beforeHandle',
			'wrap',
			'handler',
			'afterHandle'
		])

		await expect(app.handle('/plain').then((x) => x.text())).resolves.toBe(
			'plain'
		)
	})

	it('keeps body parsing and async handlers through the wrapper', async () => {
		const app = new Elysia()
			.macro({
				tap: {
					handler: (handler) => (context) => handler(context)
				}
			})
			.post('/echo', { tap: true }, ({ body }) => body)
			.get('/async', { tap: true }, async () => 'async')

		const echo = await app.handle(
			new Request('http://localhost/echo', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ n: 1 })
			})
		)
		await expect(echo.json()).resolves.toEqual({ n: 1 })
		await expect(app.handle('/async').then((x) => x.text())).resolves.toBe(
			'async'
		)
	})

	it('wraps a route declared inside a nested plugin', async () => {
		const order: string[] = []

		const macro = new Elysia({ name: 'tap' }).macro({
			tap: {
				handler: (handler) => (context) => {
					order.push('wrap')
					return handler(context)
				}
			}
		})

		const nested = new Elysia({ prefix: '/nested' })
			.use(macro)
			.get('/', { tap: true }, () => {
				order.push('handler')
				return 'nested'
			})

		const app = new Elysia().use(nested)

		await expect(app.handle('/nested').then((x) => x.text())).resolves.toBe(
			'nested'
		)
		expect(order).toEqual(['wrap', 'handler'])
	})

	describe('from a guard', () => {
		const tap = (order: string[], name: string) => ({
			handler: (handler: Function) => (context: unknown) => {
				order.push(name)
				return handler(context)
			}
		})

		const reached = (order: string[]) => () => {
			order.push('handler')
			return 'ok'
		}

		it('wraps a route that has its own hook', async () => {
			const order: string[] = []
			const app = new Elysia()
				.macro({ tap: tap(order, 'tap') })
				.guard({ tap: true }, (app) =>
					app.get('/', { afterHandle: () => {} }, reached(order))
				)

			await expect(app.handle('/').then((x) => x.text())).resolves.toBe(
				'ok'
			)
			expect(order).toEqual(['tap', 'handler'])
		})

		it('wraps outside a macro on the route', async () => {
			const order: string[] = []
			const app = new Elysia()
				.macro({ a: tap(order, 'a'), b: tap(order, 'b') })
				.guard({ a: true }, (app) =>
					app.get('/', { b: true }, reached(order))
				)

			await app.handle('/')
			expect(order).toEqual(['a', 'b', 'handler'])
		})

		it('stacks flat guards, the earlier one outermost', async () => {
			const order: string[] = []
			const app = new Elysia()
				.macro({ a: tap(order, 'a'), b: tap(order, 'b') })
				.guard({ a: true })
				.guard({ b: true })
				.get('/', reached(order))

			await app.handle('/')
			expect(order).toEqual(['a', 'b', 'handler'])
		})

		it('wraps once for a named plugin used at two layers', async () => {
			const order: string[] = []
			const audit = new Elysia({ name: 'audit' })
				.macro({ tap: tap(order, 'tap') })
				.guard('global', { tap: true })
			const app = new Elysia()
				.use(audit)
				.use(new Elysia().use(audit).get('/', reached(order)))

			await app.handle('/')
			expect(order).toEqual(['tap', 'handler'])
		})
	})

	describe('AOT', () => {
		afterEach(() => {
			Compiled.clear()
			Validator.clear()
		})

		const build = (order: string[]) =>
			new Elysia()
				.macro({
					tap: {
						handler: (handler) => (context) => {
							order.push('wrap')
							handler(context)
							return 'wrapped'
						}
					}
				})
				.get(
					'/',
					{
						tap: true,
						afterHandle: ({ responseValue }) => {
							order.push(`afterHandle ${responseValue}`)
						}
					},
					() => {
						order.push('handler')
						return 'original'
					}
				)

		it('runs the wrapper from the reconstructed factory', async () => {
			const order: string[] = []
			const frozen = await compileFromFrozenHandler(() => build(order))

			await expect(
				frozen.handle('/').then((x) => x.text())
			).resolves.toBe('wrapped')
			expect(order).toEqual(['wrap', 'handler', 'afterHandle wrapped'])
		})
	})
})
