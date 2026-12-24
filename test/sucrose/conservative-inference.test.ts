// @ts-nocheck
import { describe, expect, it } from 'bun:test'
import { Elysia } from '../../src'
import { sucrose } from '../../src/sucrose'

const allContextProperties = {
	query: true,
	headers: true,
	body: true,
	cookie: true,
	set: true,
	route: true,
	afterResponse: true,
	url: true,
	request: true
}

const queryOnly = {
	query: true,
	headers: false,
	body: false,
	cookie: false,
	set: false,
	route: false
}

const responseText = async (handler: any, name: string) => {
	const response = await new Elysia()
		.get('/', handler)
		.handle(`/?name=${name}`)

	expect(response.status).toBe(200)
	return response.text()
}

describe('context access that cannot be statically identified', () => {
	it('keeps query available through a computed key', async () => {
		const handler = (context: any) => {
			const key = ['q', 'uery'].join('')
			return context[key].name
		}

		await expect(responseText(handler, 'computed')).resolves.toBe(
			'computed'
		)
	})

	it('keeps query available through a global key', async () => {
		;(globalThis as any).__sucroseContextKey = 'query'
		const handler = (context: any) =>
			context[(globalThis as any).__sucroseContextKey].name

		await expect(responseText(handler, 'global')).resolves.toBe('global')
		delete (globalThis as any).__sucroseContextKey
	})

	it('keeps query available after spreading the context', async () => {
		const handler = (context: any) => {
			const copy = { ...context }
			return copy.query.name
		}

		await expect(responseText(handler, 'spread')).resolves.toBe('spread')
	})

	it('keeps query available through arguments[0]', async () => {
		const handler = function (context: any) {
			return arguments[0].query.name
		}

		await expect(responseText(handler, 'arguments')).resolves.toBe(
			'arguments'
		)
	})

	it('keeps query available with whitespace before the dot', async () => {
		const handler = eval('(context) => context .query.name')

		await expect(responseText(handler, 'before-dot')).resolves.toBe(
			'before-dot'
		)
	})

	it('keeps query available with whitespace after the dot', async () => {
		const handler = eval('(context) => context.  query.name')

		await expect(responseText(handler, 'after-dot')).resolves.toBe(
			'after-dot'
		)
	})

	// Node keeps a pasted NBSP in the source (Bun reprints it): read as an
	// identifier character, `\u00a0context` is not the parameter
	it('keeps query available after a non-breaking space', async () => {
		const handler = new Function(
			'return (context) =>\u00a0context\u00a0.query.name'
		)()

		await expect(responseText(handler, 'nbsp')).resolves.toBe('nbsp')
	})

	// Node keeps `.5` as written (Bun reprints `0.5`): read as a `.`, it made
	// `return` a property name, so the regex after it divided and the last
	// `/` opened a regex that swallowed `context.query`
	it('keeps query available after a line ending in `.5`', async () => {
		const handler = new Function(
			'return (context) => {\n const half = .5\n return /a*/.test("") ? context.query.name.length / 2 : 0\n}'
		)()

		await expect(responseText(handler, 'dot5')).resolves.toBe('2')
	})

	// A regex opens a statement after a line that ended one, or follows
	// `extends`: read as a division, its `//` became a comment that
	// swallowed `context.query`
	for (const [name, body] of [
		['let', 'let x\n/[//]/.test(""); return context.query.name'],
		['var', 'var x\n/[//]/.test(""); return context.query.name'],
		['debugger', 'debugger\n/[//]/.test(""); return context.query.name'],
		[
			'break',
			'a: { if (Math.random() > 2) break a\n/[//]/.test(""); return context.query.name }'
		],
		[
			'extends',
			'new (class extends /[//]/.constructor {})(""); return context.query.name'
		]
	])
		it(`keeps query available after a regex following ${name}`, async () => {
			const handler = new Function(`return (context) => {\n${body}\n}`)()

			await expect(responseText(handler, name)).resolves.toBe(name)
		})

	// Bun AOT, Node and Deno keep the source as written (Bun reprints it with
	// `;`): the identifier opening the next statement read as part of the
	// right-hand side, so the destructure or alias was dropped and query was
	// never parsed
	it('keeps query available after a destructure without a semicolon', async () => {
		const handler = new Function(
			'return (context) => {\n const { query } = context\n return query.name\n}'
		)()

		await expect(responseText(handler, 'asi')).resolves.toBe('asi')
	})

	it('keeps query available after an alias without a semicolon', async () => {
		const handler = new Function(
			'return (context) => {\n const c = context\n return c.query.name\n}'
		)()

		await expect(responseText(handler, 'asi')).resolves.toBe('asi')
	})

	it('keeps query available in a method with a computed name', async () => {
		const handler = new Function(
			'k',
			'return ({ [String(k)](context) { return context.query.name } })[k]'
		)('k')

		await expect(responseText(handler, 'computed')).resolves.toBe(
			'computed'
		)
	})

	it('keeps query available behind a string holding a brace', async () => {
		const handler = new Function(
			`return ({ body = '{', query }) => query.name`
		)()

		await expect(responseText(handler, 'brace')).resolves.toBe('brace')
	})

	it('keeps query available to a method called as a tag or in parentheses', async () => {
		const consume = function (this: any) {
			return this.query?.name ?? 'miss'
		}

		for (const source of ['(c) => c.consume`x`', '(c) => (c.consume)()']) {
			const response = await new Elysia()
				.derive(() => ({ consume }))
				.get('/', new Function(`return ${source}`)())
				.handle(new Request('http://e.ly/?name=hit'))

			expect(await response.text()).toBe('hit')
		}
	})

	it('marks every context property as accessed', () => {
		expect(
			sucrose(function (context: any) {
				return arguments[0].query.name
			}, undefined)
		).toEqual(allContextProperties)

		expect(
			sucrose((context: any) => {
				const key = ['q', 'uery'].join('')
				return context[key].name
			}, undefined)
		).toEqual(allContextProperties)
	})
})

describe('context access that can be statically identified', () => {
	it('infers only query for direct member access', () => {
		expect(sucrose((context: any) => context.query.a, undefined)).toEqual(
			queryOnly
		)
	})

	it('infers only query for a computed query property', () => {
		expect(
			sucrose((context: any) => {
				const key = 'a'
				return context.query[key]
			}, undefined)
		).toEqual(queryOnly)
	})

	it('analyzes a 30 KB handler within 500 ms', () => {
		const filler = 'g('.repeat(15000)
		const handler = new Function(
			'context',
			`var s=${JSON.stringify(filler)}; return context.query.a`
		) as any
		expect(handler.toString().length).toBeGreaterThan(29000)
		expect(handler.toString().length).toBeLessThan(32768)

		const start = performance.now()
		const result = sucrose(handler, undefined)

		expect(performance.now() - start).toBeLessThan(500)
		expect(result.query).toBe(true)
		expect(result.body).toBe(false)
	})
})
