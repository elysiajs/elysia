import { describe, expect, it } from 'bun:test'

import { t } from '../../src'
import {
	aotReconstructHandle,
	jitHandle,
	precompileHandle,
	type Define
} from '../differential/lanes'

// Cleaning has two jobs: an undeclared field never leaves the server, a
// declared one always arrives. exact-mirror can do neither for these shapes.

const T = t as any
const date = '2020-01-01T00:00:00.000Z'

type Case = [name: string, define: Define, body: unknown, expected: unknown]

const replies = (schema: unknown, value: unknown): [Define, unknown] => [
	(app: any) => app.post('/', { response: schema }, () => value),
	null
]

const accepts = (schema: unknown, body: unknown): [Define, unknown] => [
	(app: any) => app.post('/', { body: schema }, ({ body }: any) => body),
	body
]

const id = t.Object({ id: t.String() })
const name = t.Object({ name: t.String() })
const user = { id: '1', name: 'a' }

const kinds = t.Union([
	t.Object({ kind: t.Literal('a'), a: t.String() }),
	t.Object({ kind: t.Literal('b'), b: t.String() })
])

const nest = (depth: number): any =>
	depth ? t.Object({ c: nest(depth - 1) }) : id
const nested = (depth: number, value: unknown): unknown =>
	depth ? { c: nested(depth - 1, value) } : value

const optionalTuple = t.Object({
	pair: t.Optional(
		t.Tuple([t.String(), t.Object({ a: t.Optional(t.Number()) })])
	)
})

class Entity {
	#row = 'secret'
	id = '1'
	name = 'a'
	passwordHash = 'x'
	at = new Date(date)

	get label() {
		return `${this.name}#${this.#row && this.id}`
	}
}

const cases: Case[] = [
	[
		'strips a list of intersections in a response',
		...replies(t.Array(t.Intersect([id, name])), [
			{ ...user, passwordHash: 'x' }
		]),
		[user]
	],
	// the copy cleaning makes must not turn a hidden field into a visible one
	[
		'keeps a non-enumerable field out of a response',
		...replies(
			t.Object(
				{ list: t.Array(t.Intersect([id, name])) },
				{ additionalProperties: true }
			),
			Object.defineProperty({ list: [user] }, 'secret', { value: 'x' })
		),
		{ list: [user] }
	],
	// without a TypeBox kind Evaluate hands `allOf` back, following it again
	// never ended
	[
		'keeps what a plain JSON schema with allOf describes',
		...accepts(
			t.Object({
				v: t.Unsafe({ allOf: [{ type: 'string' }, { maxLength: 3 }] })
			}),
			{ v: 'ab', x: 1 }
		),
		{ v: 'ab' }
	],
	[
		'fills a default next to a plain JSON schema with allOf',
		...accepts(
			t.Object({
				v: t.Unsafe({ allOf: [{ type: 'string' }, { maxLength: 3 }] }),
				at: T.Date({ default: () => new Date(date) })
			}),
			{ v: 'ab' }
		),
		{ v: 'ab', at: date }
	],
	[
		'strips an intersection of lists in a response',
		...replies(t.Intersect([t.Array(id), t.Array(name, { maxItems: 2 })]), [
			{ ...user, passwordHash: 'x' }
		]),
		[user]
	],
	[
		'strips a list of recursive objects in a response',
		...replies(
			t.Array(
				T.Cyclic(
					{
						Node: t.Object({
							id: t.String(),
							next: t.Optional(t.Ref('Node'))
						})
					},
					'Node'
				)
			),
			[{ id: '1', next: { id: '2', secret: 1 }, secret: 1 }]
		),
		[{ id: '1', next: { id: '2' } }]
	],
	[
		'strips below eight levels',
		...replies(nest(9), nested(9, { id: '1', passwordHash: 'x' })),
		nested(9, { id: '1' })
	],
	[
		'keeps every member of an intersection with a union',
		...accepts(t.Intersect([id, kinds]), {
			id: '1',
			kind: 'a',
			a: 'x',
			secret: 1
		}),
		{ id: '1', kind: 'a', a: 'x' }
	],
	[
		'keeps both halves of a key two members share',
		...accepts(
			t.Intersect([t.Object({ user: id }), t.Object({ user: name })]),
			{ user: { ...user, secret: 1 } }
		),
		{ user }
	],
	[
		'keeps an intersection of scalars',
		...accepts(
			t.Object({
				a: t.Intersect([
					t.String({ minLength: 1 }),
					t.String({ maxLength: 5 })
				])
			}),
			{ a: 'abc' }
		),
		{ a: 'abc' }
	],
	[
		'keeps a codec next to an object with only optional keys',
		...accepts(
			t.Object({
				when: t.Union([
					t.Date(),
					t.Object({ from: t.Optional(t.String()) })
				])
			}),
			{ when: date }
		),
		{ when: date }
	],
	// the value schema ran on the key its pattern refuses, and threw a 500
	[
		'strips a record key that does not match',
		...accepts(t.Record(t.Integer(), name), {
			1: { name: 'a' },
			x: null
		}),
		{ 1: { name: 'a' } }
	],
	[
		'strips a scalar under a record key that does not match',
		...replies(t.Record(t.Integer(), t.String()), {
			1: 'a',
			passwordHash: 'x'
		}),
		{ 1: 'a' }
	],
	// the mirror read an item of a tuple that was not sent
	[
		'accepts an optional tuple the client left out',
		...accepts(optionalTuple, {}),
		{}
	],
	[
		'strips an optional tuple that was sent',
		...accepts(optionalTuple, { pair: ['a', { a: 1, secret: 1 }] }),
		{ pair: ['a', { a: 1 }] }
	],
	// An ORM hands back entities. Their columns are often getters, their own
	// fields often private
	[
		'strips an entity in a list',
		...replies(t.Array(t.Intersect([id, name])), [new Entity()]),
		[user]
	],
	[
		'reads what an entity declares through a getter',
		...replies(
			t.Array(t.Intersect([id, t.Object({ label: t.String() })])),
			[new Entity()]
		),
		[{ id: '1', label: 'a#1' }]
	],
	[
		'reads a getter of an entity beside a codec',
		...replies(
			t.Intersect([
				t.Object({ label: t.String() }),
				t.Object({ at: t.Date() }),
				t.Record(t.String(), t.Any())
			]),
			new Entity()
		),
		{ label: 'a#1', at: date, id: '1', name: 'a', passwordHash: 'x' }
	],
	// Each member says which keys it knows. Collapsed into one schema first,
	// the record and the schema for unknown keys were lost, and their data too
	[
		'keeps the keys a record declares next to an object',
		...replies(
			t.Intersect([
				t.Object({ a: id }),
				t.Record(t.String(), t.Object({ n: t.Number() }))
			]),
			{
				a: { id: '1', n: 1, passwordHash: 'x' },
				b: { n: 2, passwordHash: 'x' }
			}
		),
		{ a: { id: '1', n: 1 }, b: { n: 2 } }
	],
	[
		'keeps the unknown keys one member has a schema for',
		...accepts(
			t.Intersect([
				id,
				t.Object(
					{},
					{
						additionalProperties: t.Union([t.String(), t.Number()])
					}
				)
			]),
			{ id: '1', x: 'x', n: 1 }
		),
		{ id: '1', x: 'x', n: 1 }
	],
	[
		'strips next to a member that takes everything',
		...replies(t.Array(t.Intersect([id, t.Unknown(), t.Any()])), [
			{ id: '1', passwordHash: 'x' }
		]),
		[{ id: '1' }]
	],
	// one member decodes the value, the other only lets it pass
	[
		'keeps what a codec made next to a record that takes any key',
		(app: any) =>
			app.post(
				'/',
				{
					body: t.Intersect([
						t.Object({ at: t.Date() }),
						t.Record(t.String(), t.Any())
					])
				},
				({ body }: any) => ({
					year: body.at.getUTCFullYear(),
					rest: body.rest
				})
			),
		{ at: date, rest: 1 },
		{ year: 2020, rest: 1 }
	]
]

const post = (body: unknown) =>
	new Request('http://localhost/', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	})

for (const factory of [jitHandle, precompileHandle, aotReconstructHandle])
	describe(`cleaned shapes (${factory.id})`, () => {
		const run = async (
			define: Define,
			requests: unknown[],
			assert: (responses: Response[]) => unknown
		) => {
			const lane = await factory.make(define)

			try {
				const responses: Response[] = []
				for (const body of requests)
					responses.push(await lane.handle(post(body)))

				await assert(responses)
			} finally {
				await lane.dispose()
			}
		}

		for (const [name, define, body, expected] of cases)
			it(name, () =>
				run(define, [body], async ([response]) => {
					expect(response.status).toBe(200)
					expect(await response.json()).toEqual(expected as any)
				})
			)

		// any client could answer itself a 500
		it('answers 422 when a codec refuses a value its schema allows', async () => {
			const [when] = accepts(t.Object({ d: t.Date() }), null)
			await run(when, [{ d: 9e15 }], ([response]) =>
				expect(response.status).toBe(422)
			)

			const [throwing] = accepts(
				t.Object({
					a: t
						.Codec(t.String())
						.Decode((): string => {
							throw new Error('refused')
						})
						.Encode((value) => value)
				}),
				null
			)
			await run(throwing, [{ a: 'x' }], ([response]) =>
				expect(response.status).toBe(422)
			)
		})

		// the 422 is for the client, why it was refused is for the app's log
		it('hands an error hook what a codec threw, never the client', async () => {
			class Refused extends Error {}
			const causes: unknown[] = []

			await run(
				(app: any) =>
					app
						.onError(({ error }: any) => {
							causes.push(error.cause)
						})
						.post(
							'/',
							{
								body: t.Object({
									a: t
										.Codec(t.String())
										.Decode((): string => {
											throw new Refused('sk-live')
										})
										.Encode((value) => value)
								})
							},
							() => 'ok'
						),
				[{ a: 'x' }],
				async ([response]) => {
					expect(response.status).toBe(422)
					expect(await response.text()).not.toContain('sk-live')
				}
			)

			expect(causes).toEqual([expect.any(Refused)])
		})

		// the fill code of one key called a helper that was never emitted, or
		// the helper of another key
		it('fills an object default used by two keys', () => {
			const member = t.Object(
				{ name: t.String(), role: t.Optional(t.String()) },
				{ default: { name: 'anonymous' } }
			)
			const [define] = accepts(
				t.Object({
					first: member,
					staff: t.Object({ role: t.String({ default: 'admin' }) }),
					last: member
				}),
				null
			)

			return run(
				define,
				[{ first: { name: 'a' }, staff: {}, last: { name: 'b' } }],
				async ([response]) => {
					expect(response.status).toBe(200)
					expect(await response.json()).toEqual({
						first: { name: 'a' },
						staff: { role: 'admin' },
						last: { name: 'b' }
					})
				}
			)
		})

		it('accepts one schema with an object default for two keys', () => {
			const address = t.Object(
				{ city: t.String() },
				{ default: { city: 'Bangkok' } }
			)
			const [define] = accepts(
				t.Object({ billing: address, shipping: address }),
				null
			)

			return run(
				define,
				[{}, { billing: { city: 'a' }, shipping: { city: 'b' } }],
				async ([none, both]) => {
					expect(await none.json()).toEqual({
						billing: { city: 'Bangkok' },
						shipping: { city: 'Bangkok' }
					})
					expect(await both.json()).toEqual({
						billing: { city: 'a' },
						shipping: { city: 'b' }
					})
				}
			)
		})

		// a cached entity is returned again on the next request
		it("never writes to the handler's own object", async () => {
			const prefixed = t
				.Codec(t.String())
				.Decode((value) => value.slice(4))
				.Encode((value) => 'enc:' + value)

			const entity = { v: 'a' }
			await run(
				replies(T.NoValidate(t.Object({ v: prefixed })), entity)[0],
				[null, null],
				async ([, second]) =>
					expect(await second.json()).toEqual({ v: 'enc:a' })
			)
			expect(entity).toEqual({ v: 'a' })

			const cached = { id: '1', passwordHash: 'x' }
			await run(
				replies(t.Array(t.Intersect([id, id])), [cached])[0],
				[null],
				async ([response]) =>
					expect(await response.json()).toEqual([{ id: '1' }])
			)
			expect(cached).toEqual({ id: '1', passwordHash: 'x' })
		})
	})
