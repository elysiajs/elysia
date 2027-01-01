import { describe, expect, it } from 'bun:test'

import { Elysia, t } from '../../src'

describe('array query parameters', () => {
	const app = new Elysia().get(
		'/x',
		{ query: t.Object({ ids: t.Array(t.String()) }) },
		({ query }) => query.ids
	)
	const run = (query: string) =>
		app.handle(`/x?${query}`).then((response) => response.json())

	it('keeps an encoded comma inside one array element', async () => {
		await expect(run('ids=a%2Cb')).resolves.toEqual(['a,b'])
		await expect(run('ids=[a%2Cb]')).resolves.toEqual(['a,b'])
	})

	it('splits raw commas and separators from a fully encoded array literal', async () => {
		await expect(run('ids=a,b')).resolves.toEqual(['a', 'b'])
		await expect(run('ids=[a,b]')).resolves.toEqual(['a', 'b'])
		await expect(
			run('ids=' + encodeURIComponent('[a,b]'))
		).resolves.toEqual(['a', 'b'])
	})

	// only the first value was split, so a later `3,4` reached the schema as
	// one item: a numeric array answered 422
	it('splits raw commas of every repeated value', async () => {
		await expect(run('ids=a&ids=b,c')).resolves.toEqual(['a', 'b', 'c'])
		await expect(run('ids=a,b&ids=c,d')).resolves.toEqual([
			'a',
			'b',
			'c',
			'd'
		])
		await expect(run('ids=[a,b]&ids=c,d')).resolves.toEqual([
			'a',
			'b',
			'c',
			'd'
		])

		// an encoded comma is still part of its item
		await expect(run('ids=a&ids=b%2Cc,d')).resolves.toEqual([
			'a',
			'b,c',
			'd'
		])

		const numeric = new Elysia().get(
			'/x',
			{ query: t.Object({ ids: t.Array(t.Numeric()) }) },
			({ query }) => query.ids
		)
		const response = await numeric.handle('/x?ids=[1,2]&ids=3,4')
		expect(await response.json()).toEqual([1, 2, 3, 4])
	})

	it('keeps the commas of a repeated JSON item', async () => {
		const points = new Elysia().get(
			'/x',
			{
				query: t.Object({
					at: t.Array(t.Object({ x: t.Number(), y: t.Number() }))
				})
			},
			({ query }) => query.at
		)
		const response = await points.handle(
			'/x?at={"x":1,"y":2}&at={"x":3,"y":4}'
		)
		expect(await response.json()).toEqual([
			{ x: 1, y: 2 },
			{ x: 3, y: 4 }
		])
	})

	it('preserves the rows of a JSON array of arrays', async () => {
		const grid = new Elysia().get(
			'/',
			{ query: t.Object({ rows: t.Array(t.Array(t.Number())) }) },
			({ query }) => query.rows
		)
		const rows = [[1, 2], [], [3, 4]]
		const params = new URLSearchParams({ rows: JSON.stringify(rows) })
		const response = await grid.handle(`/?${params}`)

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual(rows)
		expect((await grid.handle('/?rows=[[1,"bad"]]')).status).toBe(422)
	})

	const point = t.Intersect([
		t.Object({ x: t.Number() }),
		t.Object({ y: t.Number() })
	])

	it('parses JSON objects when the array item is an intersection', async () => {
		const points = new Elysia().get(
			'/',
			{ query: t.Object({ at: t.Array(point) }) },
			({ query }) => query.at
		)
		const response = await points.handle(
			'/?at={"x":1,"y":2}&at={"x":3,"y":4}'
		)

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual([
			{ x: 1, y: 2 },
			{ x: 3, y: 4 }
		])
	})

	it('keeps comma splitting when a union accepts scalar items', async () => {
		const numbers = t.Array(t.Number())
		const matrix = t.Array(numbers)
		const cases = [
			t.Object({ ids: t.Array(t.Union([t.Number(), numbers])) }),
			t.Object({ ids: t.Union([matrix, numbers]) }),
			t.Object({ ids: t.Union([t.Array(point), numbers]) }),
			t.Union([t.Object({ ids: matrix }), t.Object({ ids: numbers })])
		]

		for (const query of cases) {
			const app = new Elysia().get(
				'/',
				{ query },
				({ query }) => query.ids
			)
			const response = await app.handle('/?ids=1&ids=2,3')
			expect(response.status).toBe(200)
			expect(await response.json()).toEqual([1, 2, 3])
		}

		const app = new Elysia().get(
			'/',
			{
				query: t.Object({ ids: t.Union([matrix, t.Array(t.String())]) })
			},
			({ query }) => query.ids
		)
		const response = await app.handle('/?ids=a,b')
		expect(await response.json()).toEqual(['a', 'b'])
	})

	it('splits scalar items when intersected unions also accept objects', async () => {
		const item = t.Intersect([
			t.Union([t.String(), t.Object({ x: t.Number() })]),
			t.Union([t.String(), t.Object({ y: t.Number() })])
		])
		const app = new Elysia().get(
			'/',
			{ query: t.Object({ ids: t.Array(item) }) },
			({ query }) => query.ids
		)

		const repeated = await app.handle('/?ids=a&ids=b,c')
		expect(await repeated.json()).toEqual(['a', 'b', 'c'])

		const encoded = await app.handle('/?ids=a&ids=b%2Cc,d')
		expect(await encoded.json()).toEqual(['a', 'b,c', 'd'])
	})

	it('treats an empty array literal as an empty array', async () => {
		await expect(run('ids=[]')).resolves.toEqual([])
	})
})
