import { describe, expect, it } from 'bun:test'
import * as v from 'valibot'
import { type } from 'arktype'
import { z } from 'zod'

import { Elysia, t } from '../../src'
import {
	aotReconstructHandle,
	jitHandle,
	precompileHandle,
	type Define
} from '../differential/lanes'

// `schema: 'merge'` promises that a request passes the guard's schema and the
// route's own. Anything a merged validator accepts that one of them rejects is
// a hole in the guard.

const T = t as any
const closed = { additionalProperties: false }
const day = '2026-01-01T00:00:00.000Z'

const post = (body: unknown, path = '/') =>
	new Request(`http://localhost${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	})

const get = (path = '/') => new Request(`http://localhost${path}`)

type Expected = [status: number, body?: unknown]

const merged =
	(slot: string, guard: unknown, own: unknown, handler: any): Define =>
	(app: any) =>
		app
			.guard({ schema: 'merge', [slot]: guard })
			[slot === 'body' ? 'post' : 'get']('/', { [slot]: own }, handler)

const body = (guard: unknown, own: unknown) =>
	merged('body', guard, own, ({ body }: any) => ({ body }))

const bodyCases: [string, Define, unknown, Expected][] = [
	[
		'a bound of the guard on a key the route narrows to an integer',
		body(
			t.Object({ n: t.Number({ maximum: 5 }) }),
			t.Object({ n: t.Integer() })
		),
		{ n: 9 },
		[422]
	],
	[
		'an integer of the guard on a key the route takes as a number',
		body(t.Object({ n: t.Integer() }), t.Object({ n: t.Number() })),
		{ n: 1.5 },
		[422]
	],
	[
		'a format of the route on a key the guard takes as any string',
		body(
			t.Object({ id: t.String() }),
			t.Object({ id: t.String({ format: 'uuid' }) })
		),
		{ id: 'nope' },
		[422]
	],
	[
		'the bounds of both sides on one key, too long',
		body(
			t.Object({ s: t.String({ maxLength: 3 }) }),
			t.Object({ s: t.String({ minLength: 2 }) })
		),
		{ s: 'abcd' },
		[422]
	],
	[
		'the bounds of both sides on one key, too short',
		body(
			t.Object({ s: t.String({ maxLength: 3 }) }),
			t.Object({ s: t.String({ minLength: 2 }) })
		),
		{ s: 'a' },
		[422]
	],
	[
		'two patterns on one key',
		body(
			t.Object({ s: t.String({ pattern: '^a' }) }),
			t.Object({ s: t.String({ pattern: 'z$' }) })
		),
		{ s: 'ab' },
		[422]
	],
	[
		'two patterns on one key, the other one broken',
		body(
			t.Object({ s: t.String({ pattern: '^a' }) }),
			t.Object({ s: t.String({ pattern: 'z$' }) })
		),
		{ s: 'bz' },
		[422]
	],
	[
		't.Any() with a keyword still checks it',
		body(
			t.Any({ not: { required: ['blocked'] } }),
			t.Object({ a: t.String() })
		),
		{ a: '1', blocked: 1 },
		[422]
	],
	[
		'an object of the guard next to t.Any()',
		body(t.Object({ user: t.Object({ n: t.String() }) }), t.Any()),
		{ user: { n: 5 } },
		[422]
	],
	// `A & any` has every field, `A & unknown` only those of A
	[
		'undeclared keys next to t.Any()',
		body(
			t.Object({
				user: t.Object({ n: t.String({ default: 'd' }) })
			}),
			t.Any()
		),
		{ user: { y: 2 }, x: 1 },
		[200, { body: { user: { n: 'd', y: 2 }, x: 1 } }]
	],
	[
		'undeclared keys next to t.Unknown()',
		body(t.Unknown(), t.Object({ user: t.Object({ n: t.String() }) })),
		{ user: { n: 'a', y: 2 }, x: 1 },
		[200, { body: { user: { n: 'a' } } }]
	],
	[
		'undeclared keys next to t.Any() when the object is closed',
		body(t.Object({ a: t.String() }, closed), t.Any()),
		{ a: '1', x: 1 },
		[200, { body: { a: '1' } }]
	],
	// a guard may only check, the handler gets what its own schema declares
	[
		'a guard that returns nothing of use',
		body(
			z.object({ role: z.string() }).transform(() => null),
			t.Object({ role: t.String() })
		),
		{ role: 'user' },
		[200, { body: { role: 'user' } }]
	],
	[
		'a route that returns something else than the guard',
		body(
			t.Object({ role: t.String() }),
			z.object({ role: z.string() }).transform((v) => v.role)
		),
		{ role: 'user' },
		[200, { body: 'user' }]
	],
	[
		'unknown keys when one side allows them',
		body(
			t.Object({ a: t.String() }),
			t.Object({ b: t.String() }, { additionalProperties: true })
		),
		{ a: '1', b: '2', c: '3' },
		[200, { body: { a: '1', b: '2', c: '3' } }]
	],
	[
		'unknown keys when no side mentions them',
		body(t.Object({ a: t.String() }), t.Object({ b: t.String() })),
		{ a: '1', b: '2', c: '3' },
		[200, { body: { a: '1', b: '2' } }]
	],
	[
		'unknown keys when one side allows them and the other forbids them',
		body(
			t.Object({ a: t.String() }, closed),
			t.Object({ b: t.String() }, { additionalProperties: true })
		),
		{ a: '1', b: '2', c: '3' },
		[200, { body: { a: '1', b: '2' } }]
	],
	[
		'a list both sides describe',
		body(
			t.Object({ list: t.Array(t.Object({ a: t.String() })) }),
			t.Object({ list: t.Array(t.Object({ b: t.String() })) })
		),
		{ list: [{ a: '1', b: '2', c: '3' }] },
		[200, { body: { list: [{ a: '1', b: '2' }] } }]
	],
	[
		'a nested key of the guard next to a nested key of the route',
		body(
			t.Object({ user: t.Object({ id: t.String() }) }),
			t.Object({ user: t.Object({ name: t.String() }) })
		),
		{ user: { name: 'a' } },
		[422]
	],
	[
		'minProperties of the guard',
		body(
			t.Object({ a: t.Optional(t.String()) }, { minProperties: 2 }),
			t.Object({ b: t.String() })
		),
		{ b: 'x' },
		[422]
	],
	[
		'maxProperties of the guard',
		body(
			t.Object({ a: t.Optional(t.String()) }, { maxProperties: 1 }),
			t.Object({ b: t.Optional(t.String()) })
		),
		{ a: 'x', b: 'x' },
		[422]
	],
	[
		'a refinement of the guard on a key it takes as anything',
		body(
			t.Object({ s: T.Refine(t.Any(), (v: any) => v !== 'bad') }),
			t.Object({ s: t.String() })
		),
		{ s: 'bad' },
		[422]
	],
	[
		'a refinement of the guard, no key shared',
		body(
			T.Refine(
				t.Object({ password: t.String(), confirm: t.String() }),
				(v: any) => v.password === v.confirm
			),
			t.Object({ name: t.String() })
		),
		{ password: 'a', confirm: 'b', name: 'c' },
		[422]
	],
	[
		'a refinement of the guard on a shared key',
		body(
			t.Object({ s: T.Refine(t.String(), (v: string) => v !== 'bad') }),
			t.Object({ s: t.String() })
		),
		{ s: 'bad' },
		[422]
	],
	[
		'a required key of the guard the route has as optional',
		body(
			t.Object({ a: t.String() }),
			t.Object({ a: t.Optional(t.String()) })
		),
		{},
		[422]
	],
	[
		'both schemas on a valid value, unknown keys stripped',
		body(
			t.Object({ user: t.Object({ id: t.String() }), n: t.Number() }),
			t.Object({ user: t.Object({ name: t.String() }), n: t.Integer() })
		),
		{ user: { id: '1', name: 'a', x: 1 }, n: 1, x: 1 },
		[200, { body: { user: { id: '1', name: 'a' }, n: 1 } }]
	],
	[
		'a closed guard next to a key only the route has',
		body(t.Object({ a: t.String() }, closed), t.Object({ b: t.String() })),
		{ a: '1', b: '2', c: '3' },
		[200, { body: { a: '1', b: '2' } }]
	],
	// a type merged with itself used to reject what it accepts alone
	[
		'the same t.Date on both sides',
		body(t.Object({ d: t.Date() }), t.Object({ d: t.Date() })),
		{ d: '2020-01-01T00:00:00.000Z' },
		[200, { body: { d: '2020-01-01T00:00:00.000Z' } }]
	],
	[
		'the same t.Tuple on both sides',
		body(
			t.Object({ p: t.Tuple([t.String(), t.Number()]) }),
			t.Object({ p: t.Tuple([t.String(), t.Number()]) })
		),
		{ p: ['a', 1] },
		[200, { body: { p: ['a', 1] } }]
	],
	// a guard must not make the route's own schema convert what it rejects
	[
		'a TypeBox codec under a Standard Schema guard, wrong type',
		body(
			z.object({ a: z.string().optional() }),
			t.Object({ paid: t.Boolean(), at: t.Date() })
		),
		{ paid: 'false', at: '2020-01-01T00:00:00.000Z' },
		[422]
	],
	[
		'a TypeBox codec under a Standard Schema guard, null for a number',
		body(
			z.object({ a: z.string().optional() }),
			t.Object({ n: t.Integer() })
		),
		{ n: null },
		[422]
	],
	[
		'two Standard Schemas with keys below one object',
		body(
			z.object({ user: z.object({ id: z.string() }) }),
			z.object({ user: z.object({ name: z.string() }) })
		),
		{ user: { id: '1', name: 'a' } },
		[200, { body: { user: { id: '1', name: 'a' } } }]
	],
	[
		'two Standard Schemas of a list',
		body(
			z.array(z.object({ id: z.string() })),
			z.array(z.object({ name: z.string() }))
		),
		[{ id: '1', name: 'a' }],
		[200, { body: [{ id: '1', name: 'a' }] }]
	],
	[
		'two Standard Schemas of a string',
		body(z.string(), z.string()),
		'abc',
		[200, { body: 'abc' }]
	],
	[
		'two Standard Schemas of null',
		body(z.string().nullable(), z.string().nullable()),
		null,
		[200, { body: null }]
	],
	// A group is merged member by member: joined as a whole, the keys only one
	// side declares were dropped, or a codec of one side never ran
	[
		'an object of the guard and a union of the route',
		body(
			t.Object({ at: t.Date() }),
			t.Union([
				t.Object({ kind: t.Literal('a'), a: t.String() }),
				t.Object({ kind: t.Literal('b'), b: t.String() })
			])
		),
		{ at: day, kind: 'b', b: 'x', secret: 1 },
		[200, { body: { at: day, kind: 'b', b: 'x' } }]
	],
	[
		'an intersection of the guard and an object of the route',
		body(
			t.Intersect([
				t.Object({ at: t.Date() }),
				t.Object({ id: t.String() })
			]),
			t.Object({ at: t.Date(), name: t.String() })
		),
		{ at: day, id: '1', name: 'a', secret: 1 },
		[200, { body: { at: day, id: '1', name: 'a' } }]
	],
	[
		'a union of the guard that the body matches no member of',
		body(
			t.Union([
				t.Object({ user: t.String() }),
				t.Object({ team: t.String() })
			]),
			t.Object({ name: t.String() })
		),
		{ name: 'a' },
		[422]
	],
	[
		'a record of the guard with a codec',
		body(
			t.Record(t.String(), t.Object({ at: t.Date() })),
			t.Object({ a: t.Object({ n: t.Number() }) })
		),
		{ a: { at: day, n: 1, secret: 1 }, b: { at: day, secret: 1 } },
		[200, { body: { a: { at: day, n: 1 }, b: { at: day } } }]
	],
	[
		'the default of an object both sides declare',
		body(
			t.Object({
				page: t.Object({ size: t.Number() }, { default: { size: 10 } })
			}),
			t.Object({ page: t.Object({ size: t.Number() }) })
		),
		{},
		[200, { body: { page: { size: 10 } } }]
	]
]

const user = t.Object({ id: t.String() })
const enc = t
	.Codec(t.String())
	.Decode((value) => value.length)
	.Encode((value) => 'enc:' + value)

const reply = (value: unknown, status = 200) =>
	status === 200
		? () => value
		: ({ status: respond }: any) => respond(status, value)

const mask = z.object({
	card: z.string().transform((card) => '****' + card.slice(-4))
})
const card = t.Object({ card: t.String() })
const number = '4242424242424242'

const responseCases: [string, Define, Expected][] = [
	// the side that sends a field as it is must not undo what the other hides
	[
		'a field the guard masks, sent as it is by the route',
		merged('response', mask, card, reply({ card: number })),
		[200, { card: '****4242' }]
	],
	[
		'a field the route masks, sent as it is by the guard',
		merged('response', card, mask, reply({ card: number })),
		[200, { card: '****4242' }]
	],
	[
		'a status only the guard declares, unknown key',
		merged(
			'response',
			{ 404: user },
			{ 200: user },
			reply({ id: '1', secret: 1 }, 404)
		),
		[404, { id: '1' }]
	],
	[
		'a status only the guard declares, wrong type',
		merged('response', { 404: user }, { 200: user }, reply({ id: 1 }, 404)),
		[500]
	],
	[
		'a plain guard schema next to a route that declares only 404',
		merged('response', user, { 404: user }, reply({ id: '1', secret: 1 })),
		[200, { id: '1' }]
	],
	[
		'a Standard Schema guard for a status only it declares',
		merged(
			'response',
			{ 404: z.object({ id: z.string() }) },
			{ 200: user },
			reply({ id: '1', secret: 1 }, 404)
		),
		[404, { id: '1' }]
	],
	[
		'a codec under a Standard Schema guard is encoded',
		merged(
			'response',
			z.object({ a: z.string() }),
			t.Object({ d: enc }),
			reply({ a: 'x', d: 5 })
		),
		[200, { a: 'x', d: 'enc:5' }]
	]
]

const list = z.array(z.string())
const query = (schema: unknown): Define =>
	((app: any) =>
		app.get('/', { query: schema }, ({ query }: any) => query)) as Define

// the parser keeps the last of a repeated key unless it is told otherwise, and
// a Standard Schema has no keys to read
const queryCases: [string, Define, string, Expected][] = [
	[
		'zod',
		query(z.object({ a: list })),
		'/?a=1&a=2',
		[200, { a: ['1', '2'] }]
	],
	[
		'valibot',
		query(v.object({ a: v.array(v.string()) })),
		'/?a=1&a=2',
		[200, { a: ['1', '2'] }]
	],
	[
		'arktype',
		query(type({ a: 'string[]' })),
		'/?a=1&a=2',
		[200, { a: ['1', '2'] }]
	],
	[
		'zod, a comma is part of the value',
		query(z.object({ a: z.string() })),
		'/?a=1,2',
		[200, { a: '1,2' }]
	],
	[
		'a TypeBox list of the route under a zod guard',
		merged(
			'query',
			z.object({ q: z.string().optional() }),
			t.Object({ ids: t.Array(t.Number()) }),
			({ query }: any) => query
		),
		'/?ids=1&ids=2',
		[200, { ids: [1, 2] }]
	],
	[
		'a TypeBox list of one item under a zod guard',
		merged(
			'query',
			z.object({ q: z.string().optional() }),
			t.Object({ ids: t.Array(t.Number()) }),
			({ query }: any) => query
		),
		'/?ids=1',
		[200, { ids: [1] }]
	]
]

const session = t.Object({ token: t.String() })
const cookie = (guard: unknown, own: unknown) =>
	merged(
		'cookie',
		guard,
		own,
		({ cookie }: any) => cookie.token?.value ?? '-'
	)

// sending no cookie passed a guard that sending an unrelated one fails
const cookieCases: [string, Define, string | undefined, Expected][] = [
	[
		'a guard that requires one, optional on the route, none sent',
		cookie(session, t.Optional(t.Object({ theme: t.String() }))),
		undefined,
		[422]
	],
	[
		'a guard that requires one, optional on the route, both sent',
		cookie(session, t.Optional(t.Object({ theme: t.String() }))),
		'token=a; theme=b',
		[200]
	],
	[
		'optional on both sides, none sent',
		cookie(
			t.Optional(session),
			t.Optional(t.Object({ theme: t.String() }))
		),
		undefined,
		[200]
	]
]

const cases: [string, Define, () => Request, Expected][] = [
	...cookieCases.map(
		([name, define, cookie, expected]) =>
			[
				`cookie: ${name}`,
				define,
				() =>
					new Request('http://localhost/', {
						headers: cookie ? { cookie } : {}
					}),
				expected
			] as any
	),
	...bodyCases.map(
		([name, define, value, expected]) =>
			[`body: ${name}`, define, () => post(value), expected] as any
	),
	...responseCases.map(
		([name, define, expected]) =>
			[`response: ${name}`, define, () => get(), expected] as any
	),
	...queryCases.map(
		([name, define, path, expected]) =>
			[`query: ${name}`, define, () => get(path), expected] as any
	)
]

for (const factory of [jitHandle, precompileHandle, aotReconstructHandle])
	describe(`merged schemas (${factory.id})`, () => {
		for (const [name, define, request, [status, expected]] of cases)
			it(name, async () => {
				const lane = await factory.make(define)

				try {
					const response = await lane.handle(request())

					expect(response.status).toBe(status)
					if (expected !== undefined)
						expect(await response.json()).toEqual(expected as any)
				} finally {
					await lane.dispose()
				}
			})
	})

describe('a merge of two results', () => {
	// `__proto__` can be a declared key, assigning it would drop the value
	it('keeps a record key named __proto__', async () => {
		const key = t.String({ pattern: '__proto__' })
		const app = new Elysia()
			.guard({
				schema: 'merge',
				body: t.Record(key, t.String({ minLength: 2 }))
			})
			.post(
				'/',
				{ body: t.Record(key, t.String({ maxLength: 3 })) },
				({ body }) => body
			)

		const send = (body: string) =>
			app.handle(
				new Request('http://localhost/', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body
				})
			)

		expect((await send('{"__proto__":"a"}')).status).toBe(422)
		expect((await send('{"__proto__":"abcd"}')).status).toBe(422)

		const kept = await send('{"__proto__":"ab"}')
		expect(kept.status).toBe(200)
		expect(await kept.text()).toBe('{"__proto__":"ab"}')
	})

	it('compares two results that repeat in another rhythm', async () => {
		const loop = (length: number) => {
			const first: any = {}
			let last = first
			for (let i = 1; i < length; i++) last = last.next = {}
			last.next = first

			return first
		}

		const answer = (value: () => unknown) =>
			z.any().transform(() => ({ data: value() })) as any
		const app = new Elysia()
			.guard({ schema: 'merge', response: answer(() => loop(1)) })
			.get('/', { response: answer(() => 'masked') }, () => ({
				data: loop(2)
			}))

		const response = await app.handle(new Request('http://localhost/'))
		expect(await response.json()).toEqual({ data: 'masked' })
	})

	// a graph has fewer objects than paths through it
	it('compares shared and cyclic results once per object', async () => {
		let reads = 0
		const graph = (depth: number) => {
			const root: any = {}
			let node: any = { root }
			for (let i = 0; i < depth; i++) {
				const child = node
				node = Object.defineProperties(
					{},
					{
						left: {
							enumerable: true,
							get: () => (reads++, child)
						},
						right: {
							enumerable: true,
							get: () => (reads++, child)
						}
					}
				)
			}
			root.tree = node

			return root
		}

		const depth = 16
		const app = new Elysia()
			.guard({
				schema: 'merge',
				response: z.any().transform(() => ({ data: graph(depth) }))
			})
			.get(
				'/',
				{
					response: z
						.any()
						.transform(() => ({ data: 'masked' })) as any
				},
				() => ({ data: graph(depth) })
			)

		const response = await app.handle(new Request('http://localhost/'))
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ data: 'masked' })
		expect(reads).toBeLessThan(depth * 20)
	})
})

// each side closed its own objects, so no value could pass both
describe('a strict merge', () => {
	const a = t.Object({ a: t.String() })
	const b = t.Object({ b: t.String() })
	const both = { a: '1', b: '2' }

	const shapes: [
		string,
		(schema: any) => any,
		(value: unknown) => unknown
	][] = [
		['record', (v) => t.Record(t.String(), v), (v) => ({ k: v })],
		['tuple', (v) => t.Tuple([v]), (v) => [v]]
	]

	for (const factory of [jitHandle, precompileHandle, aotReconstructHandle])
		it.each(shapes)(
			`takes a %s of objects both sides describe (${factory.id})`,
			async (_, schema, value) => {
				const lane = await factory.make(() =>
					body(
						t.Object({ o: schema(a) }),
						t.Object({ o: schema(b) })
					)(new Elysia({ normalize: false }))
				)

				try {
					const status = async (v: unknown) =>
						(await lane.handle(post({ o: value(v) }))).status

					expect(await status(both)).toBe(200)
					expect(await status({ a: '1' })).toBe(422)
					expect(await status({ ...both, admin: true })).toBe(422)
				} finally {
					await lane.dispose()
				}
			}
		)
})

it("keeps the custom error of the guard's own object", async () => {
	const lane = await jitHandle.make(
		body(
			t.Object({
				owner: t.Object({ id: t.String() }, { error: 'owner please' })
			}),
			t.Object({
				owner: t.Object({ name: t.Optional(t.String()) })
			})
		)
	)

	const response = await lane.handle(post({ owner: 1 }))

	expect(response.status).toBe(422)
	expect(await response.text()).toContain('owner please')
})
