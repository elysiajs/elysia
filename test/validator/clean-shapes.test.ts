import { describe, expect, it } from 'bun:test'

import { Elysia, file, t } from '../../src'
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

const node = () => t.Object({ id: t.String(), next: t.Optional(t.Ref('Node')) })

const withModels = (
	models: Record<string, unknown>,
	[define, body]: [Define, unknown]
): [Define, unknown] => [(app: any) => define(app.model(models)) as any, body]

const id = t.Object({ id: t.String() })
const name = t.Object({ name: t.String() })
const user = { id: '1', name: 'a' }

const kinds = t.Union([
	t.Object({ kind: t.Literal('a'), a: t.String() }),
	t.Object({ kind: t.Literal('b'), b: t.String() })
])

const shout = t
	.Codec(t.String())
	.Decode((v) => v.toUpperCase())
	.Encode((v) => v)

const dayOnly = t
	.Codec(t.String())
	.Decode((v) => new Date(v))
	.Encode((v) => v.toISOString().slice(0, 10))

const csv = t
	.Codec(t.String())
	.Decode((v) => v.split(','))
	.Encode((v) => v.join(','))

const digits = t.Codec(t.String()).Decode(Number).Encode(String)

const mark = t
	.Codec(t.String())
	.Decode((v) => v + ' in')
	.Encode((v) => v + ' out')

const withoutPassword = t
	.Codec(t.Record(t.String(), t.String()))
	.Decode((v) => v)
	.Encode(({ password, ...user }) => user)

const contact = t.Union([
	t.Object({ email: t.String() }, { additionalProperties: false }),
	t.Object({ phone: t.String() }, { additionalProperties: false })
])

const plainAllOf = T.Unsafe({
	allOf: [t.Object({ rawAll: t.String() }), t.Object({ b: t.String() })]
})
const plainRecord = T.Unsafe({
	type: 'object',
	patternProperties: { '^.*$': t.Object({ rawRecord: t.String() }) }
})
const plainMap = T.Unsafe({
	type: 'object',
	additionalProperties: t.Object({ rawMap: t.String() })
})

const closedMap = t.Object(
	{ n: t.Number() },
	{
		additionalProperties: t.Object(
			{ id: t.String() },
			{ additionalProperties: false }
		)
	}
)

const set = (item: any) =>
	t
		.Codec(t.Array(item))
		.Decode((v) => new Set(v))
		.Encode((v) => [...v])

const trimmed = t
	.Codec(t.String())
	.Decode((v) => v)
	.Encode((v) => v.trim())

const joined = t
	.Codec(t.String())
	.Decode((v) => v.split(','))
	.Encode((v) => v.join())

const renamedUser = (key: string, user: any) =>
	t
		.Codec(t.Object({ user }))
		.Decode(({ user }) => ({ [key]: user }) as any)
		.Encode((v) => ({ user: v[key] }))

class Row {
	constructor(fields: object) {
		Object.assign(this, fields)
	}
}

const links = (id: any) =>
	t.Cyclic(
		{ Link: t.Object({ id, next: t.Optional(t.Ref('Link')) }) },
		'Link'
	)

const markedAnyOf = t.Object({ own: mark, both: mark }, {
	additionalProperties: true,
	anyOf: [
		t.Object({ variant: mark, both: mark }, { additionalProperties: true })
	]
} as any)

const nest = (depth: number, leaf: any = id): any =>
	depth ? t.Object({ c: nest(depth - 1, leaf) }) : leaf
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

const wrapped = (schema: any) =>
	t
		.Codec(schema)
		.Decode((value) => ({ decoded: value }))
		.Encode((value: any) => value.decoded)

const slug = t
	.Codec(t.String())
	.Decode((value) => ({ slug: value }))
	.Encode((value) => value.slug)

const pairs = () => t.Array(t.Intersect([id, name]))

const base64 = t
	.Codec(t.String())
	.Decode((value) => Buffer.from(value, 'base64'))
	.Encode((value) => value.toString('base64'))

const day = t.Object({ at: mark }, {
	anyOf: [
		t
			.Codec(t.Object({ at: t.String() }))
			.Decode(({ at }) => at)
			.Encode((at) => ({ at }))
	]
} as any)

const declaring = { type: 'object', properties: { k: id } }
const unevaluated = { allOf: [], unevaluatedProperties: name }

// They take `user` whole, what it may hold is up to the member that says so
const takesAny: Record<string, any> = {
	'a member open to any key': t.Object(
		{ id: t.String() },
		{ additionalProperties: true }
	),
	'an open member of an intersection': t.Intersect([
		t.Object({}, { additionalProperties: true }),
		id
	]),
	'an open choice of a union': t.Union([
		t.Object({ zzz: t.String() }),
		t.Object({}, { additionalProperties: true })
	]),
	'a record of anything': t.Record(t.String(), t.Any()),
	'the same field as t.Any': t.Object({ user: t.Any() }),
	'the same field as t.Unknown': t.Object({ user: t.Unknown() })
}

// none of them names a field, so none can vouch for one
const silent: Record<string, any> = {
	'an object that only requires fields': T.Unsafe({
		type: 'object',
		required: ['id']
	}),
	'a comment': T.Unsafe({ $comment: 'x', required: ['id'] }),
	'a rule for names': T.Unsafe({ propertyNames: { maxLength: 40 } }),
	'a not with fields': T.Unsafe({ not: t.Object({ zzz: t.String() }) }),
	'a choice of required fields': T.Unsafe({
		anyOf: [
			{ type: 'object', required: ['id'] },
			{ type: 'object', required: ['zzz'] }
		]
	}),
	'an if': T.Unsafe({ if: { required: ['id'] }, then: name }),
	'a t.Unknown with options': t.Unknown({ examples: [1] }),
	'a nullable t.Unknown': T.Nullable(t.Unknown()),
	'a union that falls back to t.Unknown': t.Union([
		t.Object({ zzz: t.String() }),
		t.Unknown()
	]),
	'an intersection of t.Unknown': t.Intersect([t.Unknown({ examples: [1] })]),
	'a codec over t.Unknown': t
		.Codec(t.Unknown())
		.Decode((v) => v)
		.Encode((v) => v)
}

const cases: Case[] = [
	[
		'has no field that a codec took out, below a key of an intersection',
		...replies(t.Intersect([id, t.Object({ user: withoutPassword })]), {
			id: '1',
			user: { name: 'a', password: 'x' }
		}),
		{ id: '1', user: { name: 'a' } }
	],
	[
		'has no field that a codec took out, in a list two members describe',
		...replies(
			t.Intersect([
				t.Object({ users: t.Array(t.Any()) }),
				t.Object({ users: t.Array(withoutPassword) })
			]),
			{ users: [{ name: 'a', password: 'x' }] }
		),
		{ users: [{ name: 'a' }] }
	],
	...[replies, accepts].map(
		(send): Case => [
			`picks one closed member for a ${send === replies ? 'response' : 'body'} with the fields of two`,
			...send(t.Intersect([t.Object({ id: t.String(), contact }), id]), {
				id: '1',
				contact: { email: 'a', phone: 'b' }
			}),
			{ id: '1', contact: { email: 'a' } }
		]
	),
	...[replies, accepts].flatMap((send): Case[] => [
		[
			`cleans a plain JSON Schema allOf (${send.name})`,
			...send(t.Object({ value: plainAllOf }), {
				value: { rawAll: 'a', b: 'b', password: 'x' }
			}),
			{ value: { rawAll: 'a', b: 'b' } }
		],
		[
			`cleans a plain JSON Schema record (${send.name})`,
			...send(t.Object({ value: plainRecord }), {
				value: { x: { rawRecord: 'a', password: 'x' } }
			}),
			{ value: { x: { rawRecord: 'a' } } }
		],
		[
			`cleans a plain JSON Schema map (${send.name})`,
			...send(t.Object({ value: plainMap }), {
				value: { x: { rawMap: 'a', password: 'x' } }
			}),
			{ value: { x: { rawMap: 'a' } } }
		]
	]),
	[
		'cleans an object without a type inside a closed one',
		...accepts(
			t.Object(
				{
					user: T.Unsafe({
						required: ['name'],
						properties: { name: t.String() }
					})
				},
				{ additionalProperties: false }
			),
			{ user: { name: 'a', password: 'x' } }
		),
		{ user: { name: 'a' } }
	],
	[
		'keeps what a codec makes of a list of unions',
		(app: any) =>
			app.post(
				'/',
				{
					body: t.Object({
						roles: set(t.Union([t.Literal('a'), t.Literal('b')]))
					})
				},
				({ body }: any) => [...body.roles]
			),
		{ roles: ['a', 'b'] },
		['a', 'b']
	],
	// the text a codec writes also fits the member before
	[
		'keeps every field of the only member that takes a date',
		...replies(
			t.Union([
				t.Object({ at: t.String() }),
				t.Object({ at: dayOnly, seats: t.Number() })
			]),
			{ at: new Date(date), seats: 1, password: 'x' }
		),
		{ at: '2020-01-01', seats: 1 }
	],
	[
		'has no field that only an earlier member lets through',
		...replies(
			t.Union([
				t.Object({ at: t.String(), user: t.Any() }),
				t.Object({ at: dayOnly, user: id })
			]),
			{ at: new Date(date), user: { id: '1', password: 'x' } }
		),
		{ at: '2020-01-01', user: { id: '1' } }
	],
	[
		'has no field that only an earlier member lets through, in an intersection',
		...replies(
			t.Object({
				rows: t.Array(
					t.Intersect([
						name,
						t.Union([
							t.Object({ at: t.String(), user: t.Any() }),
							t.Object({ at: dayOnly, user: id })
						])
					])
				)
			}),
			{
				rows: [
					{
						name: 'a',
						at: new Date(date),
						user: { id: '1', password: 'x' }
					}
				]
			}
		),
		{ rows: [{ name: 'a', at: '2020-01-01', user: { id: '1' } }] }
	],
	[
		'has no field that only an earlier member lets through, a closed one',
		...replies(
			t.Union([
				t.Object({ at: t.String(), user: t.Any() }),
				t.Object(
					{ at: dayOnly, user: id },
					{ additionalProperties: false }
				)
			]),
			{
				at: new Date(date),
				user: { id: '1', password: 'x' },
				password: 'x'
			}
		),
		{ at: '2020-01-01', user: { id: '1' } }
	],
	[
		'has no field of a member that refuses what its own codec wrote',
		...replies(
			t.Union([
				t.Object({
					at: dayOnly,
					user: t.Any(),
					code: t.String({ minLength: 5 })
				}),
				t.Object({ at: t.String(), user: id, code: t.String() })
			]),
			{
				at: new Date(date),
				user: { id: '1', password: 'x' },
				code: 'abc'
			}
		),
		{ at: '2020-01-01', user: { id: '1' }, code: 'abc' }
	],
	[
		'keeps every field of the member whose codec did not throw',
		...replies(
			t.Union([
				t.Object({ tags: csv }),
				t.Object({ tags: dayOnly, seats: t.Number() })
			]),
			{ tags: new Date(date), seats: 1, password: 'x' }
		),
		{ tags: '2020-01-01', seats: 1 }
	],
	[
		'encodes a codec that two members share, next to a tuple',
		...replies(
			t.Array(
				t.Union([
					t.Object({
						kind: t.Literal('a'),
						name: mark,
						pair: t.Tuple([t.String(), t.String()])
					}),
					t.Object({ kind: t.Literal('b'), name: mark })
				])
			),
			[
				{ kind: 'a', name: 'x', pair: ['y', 'z'] },
				{ kind: 'b', name: 'x' }
			]
		),
		[
			{ kind: 'a', name: 'x out', pair: ['y', 'z'] },
			{ kind: 'b', name: 'x out' }
		]
	],
	[
		'encodes with the member that has the literal, not with its neighbour',
		...replies(
			t.Union([
				t.Object({ kind: t.Literal('a'), title: trimmed }),
				t.Object({ kind: t.Literal('b'), tags: joined })
			]),
			{ kind: 'b', tags: ['a', 'b'] }
		),
		{ kind: 'b', tags: 'a,b' }
	],
	...[replies, accepts].flatMap((send): Case[] => [
		[
			`cleans the closed values of a map (${send.name})`,
			...send(closedMap, { n: 1, row: { id: '1', password: 'x' } }),
			{ n: 1, row: { id: '1' } }
		],
		[
			`cleans the closed values of a map in an intersection (${send.name})`,
			...send(t.Intersect([closedMap, t.Object({ m: t.Any() })]), {
				n: 1,
				m: { id: '2' },
				row: { id: '1', password: 'x' }
			}),
			{ n: 1, m: { id: '2' }, row: { id: '1' } }
		]
	]),
	...[[], ['x']].map(
		(tags): Case => [
			`joins a list of ${tags.length} that two members describe`,
			...replies(
				t.Intersect([
					t.Object({ id: t.String(), tags: joined }),
					t.Object({ tags: joined })
				]),
				{ id: '1', tags }
			),
			{ id: '1', tags: tags.join() }
		]
	),
	[
		'keeps an any key that a neighbour renames',
		...accepts(
			t.Intersect([
				t.Object({ id: t.String(), user: t.Any() }),
				renamedUser('owner', name)
			]),
			{ id: '1', user: { name: 'a' } }
		),
		{ id: '1', user: { name: 'a' }, owner: { name: 'a' } }
	],
	// exact-mirror takes the first member a value fits once it is cleaned, and
	// makes a list of a field that is not there
	[
		'answers with the member a value has, two share a codec and no literal',
		...replies(
			t.Array(
				t.Union([
					t.Object({ at: dayOnly, items: t.Array(id) }),
					t.Object({ at: dayOnly, error: t.String() })
				])
			),
			[
				{ at: new Date(date), error: 'x' },
				{ at: new Date(date), items: [user] }
			]
		),
		[
			{ at: '2020-01-01', error: 'x' },
			{ at: '2020-01-01', items: [{ id: '1' }] }
		]
	],
	[
		'drops a field next to an open member that shares a codec',
		...replies(
			t.Union([
				t.Object(
					{ at: dayOnly, items: t.Array(id) },
					{ additionalProperties: true }
				),
				t.Object({ at: dayOnly, error: t.String() })
			]),
			{ at: new Date(date), error: 'x', secret: 'LEAK' }
		),
		{ at: '2020-01-01', error: 'x' }
	],
	[
		'answers with the member a value has, both literals are optional',
		...replies(
			t.Union([
				t.Object({
					k: t.Optional(t.Literal('a')),
					at: dayOnly,
					items: t.Array(id)
				}),
				t.Object({
					k: t.Optional(t.Literal('b')),
					at: dayOnly,
					error: t.String()
				})
			]),
			{ at: new Date(date), error: 'x' }
		),
		{ at: '2020-01-01', error: 'x' }
	],
	[
		'answers next to a member with a tuple, two share a codec',
		...replies(
			t.Union([
				t.Object({
					k: t.Literal('a'),
					at: dayOnly,
					point: t.Tuple([t.Number(), t.Number()])
				}),
				t.Object({ k: t.Literal('b'), at: dayOnly })
			]),
			{ k: 'b', at: new Date(date) }
		),
		{ k: 'b', at: '2020-01-01' }
	],
	[
		'answers without a shared codec its member leaves out',
		...replies(
			t.Union([
				t.Object({ k: t.Literal('a'), at: dayOnly, end: dayOnly }),
				t.Object({
					k: t.Literal('b'),
					at: dayOnly,
					end: t.Optional(dayOnly)
				})
			]),
			{ k: 'b', at: new Date(date) }
		),
		{ k: 'b', at: '2020-01-01' }
	],
	...Object.entries({ Nullable: t.Nullable, MaybeEmpty: t.MaybeEmpty }).map(
		([label, orNull]: [string, any]): Case => [
			`encodes with its own codec inside t.${label}, null stays null`,
			...replies(
				t.Array(
					t.Union([
						t.Object({ k: t.Literal('a'), v: orNull(csv) }),
						t.Object({ k: t.Literal('b'), v: orNull(dayOnly) }),
						t.Object({ k: t.Literal('c'), v: orNull(digits) })
					])
				),
				[
					{ k: 'a', v: ['x', 'y'] },
					{ k: 'b', v: new Date(date) },
					{ k: 'c', v: null }
				]
			),
			[
				{ k: 'a', v: 'x,y' },
				{ k: 'b', v: '2020-01-01' },
				{ k: 'c', v: null }
			]
		]
	),
	[
		'encodes a null that the null next to the codec refuses',
		...replies(
			t.Object({
				v: t.Union([
					t.Refine(t.Null(), () => false),
					t
						.Codec(t.String())
						.Decode((v) => (v === '' ? null : v))
						.Encode((v) => v ?? '')
				])
			}),
			{ v: null }
		),
		{ v: '' }
	],
	[
		'answers with text where another member has a t.Numeric',
		...replies(
			t.Union([
				t.Object({ k: t.Literal('a'), n: t.Numeric(), at: dayOnly }),
				t.Object({ k: t.Literal('b'), n: t.String(), at: dayOnly })
			]),
			{ k: 'b', n: 'five', at: new Date(date) }
		),
		{ k: 'b', n: 'five', at: '2020-01-01' }
	],
	[
		'answers with the text next to a codec that writes text',
		...replies(t.Object({ at: t.Union([dayOnly, t.Literal('never')]) }), {
			at: 'never'
		}),
		{ at: 'never' }
	],
	...['before', 'after'].map((side): Case => {
		const flagged = t.Record(
			t.String(),
			t
				.Codec(t.Any())
				.Decode((v) => ({ ...v, flagged: true }))
				.Encode((v) => v)
		)
		const named = t.Object({ user: name })

		return [
			`runs the codec of a record ${side} a member that names the fields`,
			...accepts(
				t.Intersect(
					side === 'before' ? [flagged, named] : [named, flagged]
				),
				{ user: { name: 'a' } }
			),
			{ user: { name: 'a', flagged: true } }
		]
	}),
	[
		'gives a codec over an open object the keys a neighbour names',
		...accepts(
			t.Intersect([
				t.Object({ user: name }),
				t
					.Codec(
						t.Object(
							{ id: t.String() },
							{ additionalProperties: true }
						)
					)
					.Decode((row) => ({ row }))
					.Encode(({ row }) => row)
			]),
			{ id: '1', user: { name: 'a' } }
		),
		{ user: { name: 'a' }, row: { id: '1', user: { name: 'a' } } }
	],
	[
		'keeps what a codec made of a key the next member only describes',
		...accepts(
			t.Intersect([
				t.Object({
					user: t
						.Codec(t.Object({ id: t.String(), name: t.String() }))
						.Decode((user) => user.id + user.name)
						.Encode(() => user)
				}),
				t.Object({ user: id })
			]),
			{ user }
		),
		{ user: '1a' }
	],
	[
		'renames what a codec in a nullable intersection does',
		...replies(
			t.Object({
				v: t.Nullable(t.Intersect([id, renamedUser('owner', name)]))
			}),
			{ v: { id: '1', owner: { name: 'a' } } }
		),
		{ v: { id: '1', user: { name: 'a' } } }
	],
	[
		'joins the class instances two codecs write to one key',
		...replies(
			t.Intersect([
				renamedUser('owner', t.Intersect([id, name])),
				renamedUser('author', t.Object({ role: t.String() }))
			]),
			{ owner: new Row(user), author: new Row({ role: 'x' }) }
		),
		{ user: { ...user, role: 'x' } }
	],
	[
		'keeps a Date below a key that takes any object',
		...replies(
			t.Intersect([
				t.Object({ at: t.Any() }),
				t.Object({ at: t.Object({}, { additionalProperties: true }) })
			]),
			{ at: new Date(date) }
		),
		{ at: date }
	],
	[
		'never sends what an inherited toJSON adds',
		...replies(
			t.Intersect([id, id]),
			Object.assign(
				Object.create({ toJSON: () => ({ id: '1', hash: 'x' }) }),
				{ id: '1' }
			)
		),
		{ id: '1' }
	],
	...Object.entries(takesAny).flatMap(([label, member]): Case[] => [
		[
			`strips a nested field of a response next to ${label}`,
			...replies(
				t.Intersect([t.Object({ id: t.String(), user: id }), member]),
				{ id: '1', user: { id: '2', passwordHash: 'x' } }
			),
			{ id: '1', user: { id: '2' } }
		],
		[
			`strips a nested field of a body with a codec next to ${label}`,
			...accepts(
				t.Array(
					t.Intersect([
						t.Object({
							id: t.String(),
							user: t.Object({ id: mark })
						}),
						member
					])
				),
				[{ id: '1', user: { id: '2', isAdmin: true } }]
			),
			[{ id: '1', user: { id: '2 in' } }]
		]
	]),
	...Object.entries({
		'a oneOf': { oneOf: [id, { type: 'number' }] },
		'an anyOf next to a type': { type: 'object', anyOf: [id] }
	}).map(
		([label, schema]): Case => [
			`strips a field that ${label} doesn't declare`,
			...replies(t.Object({ user: T.Unsafe(schema) }), {
				user: { id: '1', passwordHash: 'x' }
			}),
			{ user: { id: '1' } }
		]
	),
	[
		'keeps what only a schema open to any key lets through',
		...replies(
			t.Object({
				v: T.Unsafe({ allOf: [{ additionalProperties: true }, id] })
			}),
			{ v: user }
		),
		{ v: user }
	],
	[
		'keeps unevaluated fields an intersection allows',
		...replies(
			t.Intersect([id, t.Object({ at: t.Date() })], {
				unevaluatedProperties: true
			}),
			{ id: '1', at: new Date(date), extra: 'x' }
		),
		{ id: '1', at: date, extra: 'x' }
	],
	...[
		[unevaluated, declaring],
		[declaring, unevaluated]
	].map(
		(allOf): Case => [
			`keeps the unevaluated field the check asks for, ${allOf[0] === declaring ? 'an earlier' : 'a later'} member names the key`,
			...accepts(t.Object({ v: T.Unsafe({ allOf }) }), {
				v: { k: user }
			}),
			{ v: { k: user } }
		]
	),
	[
		'has no unevaluated field under a key named next to it',
		...accepts(
			t.Object({
				v: T.Unsafe({
					...declaring,
					allOf: [t.Object({ at: t.String() })],
					unevaluatedProperties: name
				})
			}),
			{ v: { at: date, k: user } }
		),
		{ v: { at: date, k: { id: '1' } } }
	],
	[
		'keeps the keys of a schema for every key next to an object',
		...replies(
			t.Intersect([id, T.Unsafe({ additionalProperties: t.String() })]),
			user
		),
		user
	],
	[
		'answers when a refinement looks at a key it does not send',
		...replies(
			t.Intersect([
				t.Object({ at: t.Date() }),
				t.Refine(t.Unknown(), (value: any) => value.token === 'x')
			]),
			{ at: new Date(date), token: 'x' }
		),
		{ at: date }
	],
	...Object.entries(silent).flatMap(([label, member]): Case[] => [
		[
			`strips a response next to ${label}`,
			...replies(t.Intersect([id, member]), user),
			{ id: '1' }
		],
		[
			`strips a body with a codec next to ${label}`,
			...accepts(t.Intersect([t.Object({ id: mark }), member]), user),
			{ id: '1 in' }
		],
		[
			`strips a union next to ${label}`,
			...replies(
				t.Union([id, t.Object({ zzz: t.String() })], {
					allOf: [member]
				} as any),
				user
			),
			{ id: '1' }
		]
	]),
	[
		'reads properties without a type next to an object',
		...replies(
			t.Intersect([id, T.Unsafe({ properties: { name: t.String() } })]),
			{ ...user, admin: true }
		),
		user
	],
	[
		'reads the items of a list and those of its allOf',
		...replies(t.Array(id, { allOf: [t.Array(name)] } as any), [
			{ ...user, admin: true }
		]),
		[user]
	],
	[
		'keeps bytes a codec wrote next to a member that takes any key',
		...replies(
			t.Intersect([
				t.Object({ data: base64 }),
				t.Union([
					t.Object({ zzz: t.String() }),
					t.Object({ at: t.Date() }, { additionalProperties: true })
				])
			]),
			{ data: Buffer.from('hi'), at: new Date(date) }
		),
		{ data: 'aGk=', at: date }
	],
	[
		'encodes what a codec over an anyOf member made',
		...replies(t.Object({ day }), { day: date }),
		{ day: { at: date } }
	],
	[
		'encodes a field only an anyOf member declares',
		...replies(
			t.Object({ id: t.String() }, {
				additionalProperties: true,
				anyOf: [
					t.Object({ name: mark }, { additionalProperties: true })
				]
			} as any),
			user
		),
		{ id: '1', name: 'a out' }
	],
	[
		'decodes the members of an intersection next to an anyOf',
		...accepts(
			t.Array(
				t.Intersect([t.Object({ id: mark })], {
					anyOf: [{ required: ['id'] }, { required: ['zzz'] }]
				} as any)
			),
			[user]
		),
		[{ id: '1 in' }]
	],
	[
		'a key declared by a pattern, next to named ones',
		...accepts(
			t.Object(
				{ id: t.String() },
				{
					patternProperties: { '^x-': wrapped(t.String()) },
					additionalProperties: t.Number()
				}
			),
			{ id: '1', 'x-a': 'b', count: 2 }
		),
		{ id: '1', 'x-a': { decoded: 'b' }, count: 2 }
	],
	[
		'a codec next to a member with a tuple',
		...replies(
			t.Object({
				event: t.Union([
					t.Object({
						kind: t.Literal('point'),
						at: t.Tuple([t.Number(), t.Number()])
					}),
					t.Object({ kind: t.Literal('post'), slug })
				])
			}),
			{ event: { kind: 'post', slug: { slug: 'a' }, admin: true } }
		),
		{ event: { kind: 'post', slug: 'a' } }
	],
	[
		'a pattern that matches every key, next to named ones',
		...accepts(
			t.Object(
				{ id: t.String() },
				{ patternProperties: { '^.*$': t.String() } }
			),
			user
		),
		user
	],
	[
		'a key declared by two patterns',
		...accepts(
			t.Object(
				{ id: t.String() },
				{ patternProperties: { '^x': id, y$: name } }
			),
			{ id: '1', xy: { ...user, admin: true } }
		),
		{ id: '1', xy: user }
	],
	// a map of properties is not a schema, whatever its keys are called
	[
		'strips a list of a recursive model under a key named items',
		...withModels(
			{ Node: node() },
			accepts(
				t.Object({ items: t.Array(t.Ref('Node')), total: t.Number() }),
				{ items: [{ id: '1', admin: true }], total: 1 }
			)
		),
		{ items: [{ id: '1' }], total: 1 }
	],
	[
		'accepts a key named $defs next to a model reference',
		...withModels(
			{ Node: node() },
			accepts(t.Object({ $defs: t.String(), node: t.Ref('Node') }), {
				$defs: 'a',
				node: { id: '1', admin: true }
			})
		),
		{ $defs: 'a', node: { id: '1' } }
	],
	[
		'strips lists of two recursive models under one nullable object',
		...withModels(
			{
				Cat: t.Object({ cat: t.String(), more: t.Array(t.Ref('Cat')) }),
				Dog: t.Object({ dog: t.String(), more: t.Array(t.Ref('Dog')) })
			},
			accepts(
				t.Object({
					owner: t.Nullable(
						t.Object({
							cats: t.Array(t.Ref('Cat')),
							dogs: t.Array(t.Ref('Dog'))
						})
					)
				}),
				{
					owner: {
						cats: [{ cat: 'a', more: [], admin: true }],
						dogs: [],
						admin: true
					}
				}
			)
		),
		{ owner: { cats: [{ cat: 'a', more: [] }], dogs: [] } }
	],
	[
		'hands over what a codec on a reference makes in a recursive model',
		...withModels(
			{
				Price: t.Object({ amount: t.Number() }),
				Category: t.Object({
					price: wrapped(t.Ref('Price')),
					parent: t.Optional(t.Ref('Category'))
				})
			},
			accepts(t.Ref('Category'), {
				price: { amount: 5 },
				parent: { price: { amount: 6 } }
			})
		),
		{
			price: { decoded: { amount: 5 } },
			parent: { price: { decoded: { amount: 6 } } }
		}
	],
	[
		'fills a default at every level of a recursive union',
		...withModels(
			{
				Block: t.Union([
					t.Object({
						text: t.String(),
						bold: t.Boolean({ default: false }),
						next: t.Optional(t.Ref('Block'))
					}),
					t.Object({
						image: t.String(),
						width: t.Number({ default: 100 }),
						next: t.Optional(t.Ref('Block'))
					})
				])
			},
			accepts(t.Ref('Block'), { image: 'a', next: { text: 'b' } })
		),
		{ image: 'a', width: 100, next: { text: 'b', bold: false } }
	],
	// two equal objects are not the same object
	[
		'picks the union member whose literal is an object',
		...accepts(
			t.Union([
				t.Object({
					tag: t.Unsafe({ const: { x: 1 } }),
					list: t.Optional(t.Array(t.Intersect([id, name]))),
					a: t.Number()
				}),
				t.Object({
					tag: t.Object({ x: t.Number() }),
					b: t.Optional(t.Number())
				})
			]),
			{ tag: { x: 1 }, a: 1 }
		),
		{ tag: { x: 1 }, a: 1 }
	],
	// a wider member takes the value too, so the default would stay out
	[
		'fills a default in an intersection next to a wider member',
		...accepts(
			t.Union([
				t.Intersect([
					t.Object({ kind: t.Literal('card') }),
					t.Object({ currency: t.String({ default: 'thb' }) })
				]),
				t.Object({ kind: t.String() })
			]),
			{ kind: 'card' }
		),
		{ kind: 'card', currency: 'thb' }
	],
	// the check takes an undefined optional key, so cleaning has to as well
	[
		'strips a response whose optional literal is undefined',
		...replies(
			t.Object({
				list: pairs(),
				payment: t.Union([
					t.Object({
						kind: t.Optional(t.Literal('card')),
						last4: t.String()
					}),
					t.Object({
						kind: t.Optional(t.Literal('bank')),
						iban: t.String()
					})
				])
			}),
			{
				list: [],
				payment: { kind: undefined, last4: '4242', passwordHash: 'x' }
			}
		),
		{ list: [], payment: { last4: '4242' } }
	],
	[
		'keeps what an open member declares after a closed one',
		...accepts(
			t.Object({
				list: pairs(),
				v: t.Union([
					t.Object(
						{ id: t.String() },
						{ additionalProperties: false }
					),
					t.Object({ id: t.String(), name: t.String() })
				])
			}),
			{ list: [], v: { ...user, admin: true } }
		),
		{ list: [], v: user }
	],
	[
		'strips a tuple next to null',
		...accepts(t.Object({ v: t.Nullable(t.Tuple([t.String(), id])) }), {
			v: ['a', { id: '1', admin: true }]
		}),
		{ v: ['a', { id: '1' }] }
	],
	[
		'strips an undeclared key next to a date',
		...replies(t.Object({ at: t.Date(), list: pairs() }), {
			at: new Date(date),
			list: [],
			passwordHash: 'x'
		}),
		{ at: date, list: [] }
	],
	[
		'strips an undeclared key of a closed response',
		...replies(
			t.Object(
				{ at: t.Date(), list: pairs() },
				{ additionalProperties: false }
			),
			{ at: new Date(date), list: [], passwordHash: 'x' }
		),
		{ at: date, list: [] }
	],
	[
		'encodes an intersection that holds a codec over an object',
		...replies(t.Intersect([t.Object({ v: wrapped(id) }), name]), {
			v: { decoded: { id: '1' } },
			name: 'a'
		}),
		{ v: { id: '1' }, name: 'a' }
	],
	[
		'sends null next to a codec over an object',
		...replies(t.Object({ user: t.Nullable(wrapped(id)) }), {
			user: null
		}),
		{ user: null }
	],
	// the other member takes any object, so the encoded value has to be judged
	[
		'encodes a codec next to a member without required keys',
		...replies(
			t.Object({
				v: t.Union([
					t.Object({ slug }),
					t.Object({ note: t.Optional(t.String()) })
				])
			}),
			{ v: { slug: { slug: 'a' } } }
		),
		{ v: { slug: 'a' } }
	],
	[
		'sends an object next to a date as an object',
		...replies(
			t.Object({
				v: t.Union([t.Union([t.Date(), t.String()]), name]),
				list: pairs()
			}),
			{ v: { name: 'a' }, list: [] }
		),
		{ v: { name: 'a' }, list: [] }
	],
	[
		'encodes a codec over a date next to an object',
		...replies(
			t.Object({
				v: t.Union([
					t
						.Codec(t.Date())
						.Decode((value) => ({ year: value.getUTCFullYear() }))
						.Encode(({ year }) => new Date(Date.UTC(year, 0, 1))),
					name
				]),
				list: pairs()
			}),
			{ v: { year: 2020 }, list: [] }
		),
		{ v: date, list: [] }
	],
	[
		'accepts a date next to a record',
		...accepts(
			t.Array(t.Union([t.Date(), t.Record(t.String(), t.String())])),
			[date, { a: 'b' }]
		),
		[date, { a: 'b' }]
	],
	...(
		[
			['an object', id, { id: '1' }],
			['a list', t.Array(id), [{ id: '1' }]],
			['a tuple', t.Tuple([id, t.String()]), [{ id: '1' }, 'a']],
			['a record', t.Record(t.String(), id), { k: { id: '1' } }],
			['an intersection', t.Intersect([id, name]), user],
			['a nullable object', t.Nullable(id), { id: '1' }]
		] as [string, any, unknown][]
	).map(
		([shape, schema, value]): Case => [
			`hands over what a codec makes of ${shape}`,
			...accepts(t.Object({ v: wrapped(schema) }), { v: value }),
			{ v: { decoded: value } }
		]
	),
	[
		'strips what a codec over an object gets, next to a list of intersections',
		...accepts(
			t.Object({
				list: t.Array(t.Intersect([id, name])),
				v: t.Object({ inner: wrapped(id) })
			}),
			{ list: [user], v: { inner: { id: '1', admin: true } } }
		),
		{ list: [user], v: { inner: { decoded: { id: '1' } } } }
	],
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
		'keeps the fields written next to an allOf',
		...accepts(t.Object({ id: t.String() }, { allOf: [name] } as any), {
			...user,
			secret: 1
		}),
		user
	],
	[
		'decodes a field next to an anyOf below eight levels',
		...accepts(
			nest(
				9,
				t.Object({ at: t.Numeric() }, {
					anyOf: [{ required: ['at'] }]
				} as any)
			),
			nested(9, { at: '1', secret: 1 })
		),
		nested(9, { at: 1 })
	],
	[
		'decodes fields next to an anyOf, in it and in both once',
		...accepts(
			nest(9, markedAnyOf),
			nested(9, { own: 'a', variant: 'b', both: 'c' })
		),
		nested(9, { own: 'a in', variant: 'b in', both: 'c in' })
	],
	[
		'encodes fields next to an anyOf, in it and in both once',
		...replies(
			nest(9, markedAnyOf),
			nested(9, { own: 'a', variant: 'b', both: 'c' })
		),
		nested(9, { own: 'a out', variant: 'b out', both: 'c out' })
	],
	[
		'strips next to a member that only lists required fields',
		...replies(
			t.Object({
				v: T.Unsafe({
					allOf: [
						id,
						name,
						{
							anyOf: [
								{ required: ['id'] },
								{ required: ['name'] }
							]
						}
					]
				})
			}),
			{ v: { ...user, secret: 1 } }
		),
		{ v: user }
	],
	[
		'decodes with a member that only has a codec',
		...accepts(
			t.Intersect([
				t.Object({ id: t.String() }),
				t
					.Codec(t.Unknown())
					.Decode((v: any) => ({ ...v, name: 'a' }))
					.Encode((v) => v)
			]),
			{ id: '1' }
		),
		user
	],
	[
		'decodes the second of two recursive types that share a name inside',
		...accepts(
			t.Object({ plain: links(t.String()), marked: links(mark) }),
			{ plain: { id: '1' }, marked: { id: '1', next: { id: '2' } } }
		),
		{ plain: { id: '1' }, marked: { id: '1 in', next: { id: '2 in' } } }
	],
	[
		'decodes a field next to an allOf without codecs',
		...accepts(
			t.Object({ own: mark }, {
				allOf: [t.Object({ id: t.String() })]
			} as any),
			{ own: 'a', id: '1' }
		),
		{ own: 'a in', id: '1' }
	],
	[
		'decodes a field in an anyOf next to fields without codecs',
		...accepts(
			nest(
				9,
				t.Object({ id: t.String() }, {
					additionalProperties: true,
					anyOf: [
						t.Object(
							{ variant: mark },
							{ additionalProperties: true }
						)
					]
				} as any)
			),
			nested(9, { id: '1', variant: 'b' })
		),
		nested(9, { id: '1', variant: 'b in' })
	],
	[
		'keeps what a codec over an anyOf member makes',
		...accepts(
			t.Object({
				v: t.Object({ own: mark }, {
					additionalProperties: true,
					anyOf: [
						t
							.Codec(
								t.Object(
									{ at: t.String() },
									{ additionalProperties: true }
								)
							)
							.Decode(({ at }) => new Date(at))
							.Encode((at) => ({ at: at.toISOString() }))
					]
				} as any)
			}),
			{ v: { own: 'a', at: date } }
		),
		{ v: date }
	],
	[
		'decodes a list in the eighth object',
		...accepts(nest(8, t.Array(shout)), nested(8, ['a'])),
		nested(8, ['A'])
	],
	[
		'strips an object without fields at the ninth level',
		...replies(nest(8, t.Object({})), nested(8, { passwordHash: 'x' })),
		nested(8, {})
	],
	[
		'strips below eight levels of a recursive type',
		...replies(
			T.Cyclic(
				{
					Node: t.Object({
						deep: nest(9),
						next: t.Optional(t.Ref('Node'))
					})
				},
				'Node'
			),
			{
				deep: nested(9, { id: '1', passwordHash: 'x' }),
				next: { deep: nested(9, { id: '2', passwordHash: 'x' }) }
			}
		),
		{
			deep: nested(9, { id: '1' }),
			next: { deep: nested(9, { id: '2' }) }
		}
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
		it('follows a pattern whose schema is a boolean', () =>
			run(
				accepts(
					T.Object(
						{ id: t.String() },
						{ patternProperties: { '^x-': true, '^no-': false } }
					),
					null
				)[0],
				[
					{ id: '1', 'x-a': 1 },
					{ id: '1', 'no-a': {} }
				],
				async ([kept, refused]) => {
					expect(await kept.json()).toEqual({ id: '1', 'x-a': 1 })
					expect(refused.status).toBe(422)
				}
			))

		it('refuses a key its pattern refuses, next to named ones', () =>
			run(
				accepts(
					t.Object(
						{ id: t.String() },
						{
							patternProperties: { '^x-': t.String() },
							additionalProperties: false
						}
					),
					null
				)[0],
				[{ id: '1', 'x-a': 1 }],
				([response]) => expect(response.status).toBe(422)
			))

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

		// a client that trusts the schema would read the wrong type
		it('refuses a response of another type next to a codec', () =>
			run(
				(app: any) =>
					app.post(
						'/',
						{
							response: t.Object({
								at: t.Date(),
								total: t.String(),
								list: t.Array(t.Intersect([id, name]))
							})
						},
						({ body: { total } }: any) => ({
							at: new Date(date),
							total,
							list: [user]
						})
					),
				[{ total: '5' }, { total: 5 }],
				async ([accepted, refused]) => {
					expect(await accepted.json()).toEqual({
						at: date,
						total: '5',
						list: [user]
					})
					expect(refused.status).toBe(500)
				}
			))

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

		describe('cleans an entity as what it is now, not as it was', () => {
			class Order {
				at?: unknown
				seats = 1
				notes = { public: 'p', internal: 'x' }
				org: unknown = 'o'
			}
			const shipped = t.Object({
				at: dayOnly,
				seats: t.Number(),
				notes: t.Object({ public: t.String() })
			})
			const open = t.Intersect([
				t.Object({ at: t.Optional(t.String()) }),
				t.Object({ notes: t.Any() })
			])
			const response = t.Intersect([
				t.Union([shipped, open]),
				t.Object({ org: t.String() })
			])

			const sent = {
				at: '2020-01-01',
				seats: 1,
				notes: { public: 'p' },
				org: 'o'
			}

			// `turns` gives the entity its state and answers with it, once per request
			const inTurn = (...turns: ((order: Order) => unknown)[]) => {
				const order = new Order()

				return run(
					(app: any) =>
						app.post('/', { response }, ({ body }: any) =>
							turns[body.turn]!(order)
						),
					turns.map((_, turn) => ({ turn })),
					async (responses) =>
						expect(await responses.at(-1)!.json()).toEqual(sent)
				)
			}

			const ship = (order: Order) =>
				Object.assign(order, { at: new Date(date), org: 'o' })

			// a chunk is cleaned but never encoded
			const stream = function* (order: Order) {
				yield Object.assign(order, { at: '2020-01-01', org: 'o' })
			}

			it('after another request', () => inTurn((order) => order, ship))

			it('in a stream after another request', () =>
				inTurn((order) => order, stream))

			it('in a stream after a refused response', () =>
				inTurn((order) => Object.assign(order, { org: 1 }), stream))
		})

		it('keeps the member of a value when its codec answers another request', () => {
			let app: any
			const nested = t
				.Codec(t.String())
				.Decode((v) => v)
				.Encode((v) => {
					app.handle(new Request('http://localhost/nested'))
					return v
				})
			const dated = t.Union([
				t.Object({ at: t.String(), user: t.Any() }),
				t.Object({ at: dayOnly, user: t.Object({ id: t.String() }) })
			])
			const row = {
				at: new Date(date),
				user: { id: '1', passwordHash: 'x' }
			}

			return run(
				(elysia: any) =>
					(app = elysia
						.get('/nested', { response: dated }, () => row)
						.post(
							'/',
							{
								response: t.Object({
									before: dated,
									nested,
									after: dated
								})
							},
							() => ({ before: row, nested: 'v', after: row })
						)),
				[null],
				async ([response]) => {
					const sent = { at: '2020-01-01', user: { id: '1' } }

					expect(await response.json()).toEqual({
						before: sent,
						nested: 'v',
						after: sent
					})
				}
			)
		})

		it('sends an instance as its toJSON says, and a file as a file', async () => {
			class Account {
				id = '1'
				passwordHash = 'x'
				toJSON() {
					return { id: this.id }
				}
			}
			const response = t.Object({
				account: t.Union([t.Object({ at: dayOnly }), t.Any()])
			})
			await run(
				replies(response, { account: new Account() })[0],
				[null],
				async ([response]) =>
					expect(await response.json()).toEqual({
						account: { id: '1' }
					})
			)

			const path = import.meta.dir + '/clean-shapes.test.ts'
			await run(
				(app: any) =>
					app.post(
						'/',
						{ response: t.Union([t.Object({ at: dayOnly }), t.Any()]) },
						() => file(path)
					),
				[null],
				async ([response]) =>
					expect(await response.text()).toBe(
						await Bun.file(path).text()
					)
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

			class Post {
				visits = [{ slug: 'a' }]
				passwordHash = 'x'
			}
			const post = new Post()
			await run(
				replies(
					t.Object({
						post: t.Object({ visits: t.Array(slug) }),
						list: pairs()
					}),
					{ post, list: [] }
				)[0],
				[null, null],
				async (responses) => {
					for (const response of responses)
						expect(await response.json()).toEqual({
							post: { visits: ['a'] },
							list: []
						})
				}
			)
			expect(post).toEqual(new Post())

			const rows = new Map([['1', { id: 'a' }]])
			const row = t
				.Codec(t.Object({ id: mark }))
				.Decode(() => '1')
				.Encode((key) => rows.get(key)!)
			await run(replies(row, '1')[0], [null, null], async ([, second]) =>
				expect(await second.json()).toEqual({ id: 'a out' })
			)
			expect(rows.get('1')).toEqual({ id: 'a' })
		})
	})

it('keeps the headers nobody declares without normalize', async () => {
	const app = new Elysia({ normalize: false }).get(
		'/',
		{ headers: t.Intersect([t.Any(), t.Object({ page: t.Numeric() })]) },
		({ headers }) => headers
	)
	const response = await app.handle(
		new Request('http://localhost/', {
			headers: { page: '1', 'x-trace': 'a' }
		})
	)

	expect(await response.json()).toMatchObject({ page: 1, 'x-trace': 'a' })
})

it('answers with the names a codec gives, without normalize', async () => {
	const renamed = t
		.Codec(t.Object({ first_name: t.String() }))
		.Decode((v) => ({ firstName: v.first_name }))
		.Encode((v) => ({ first_name: v.firstName }))
	const app = new Elysia({ normalize: false }).get(
		'/',
		{ response: t.Intersect([id, t.Object({ user: renamed })]) },
		() => ({ id: '1', user: { firstName: 'a' } }) as any
	)
	const response = await app.handle(new Request('http://localhost/'))

	expect(response.status).toBe(200)
	expect(await response.json()).toEqual({
		id: '1',
		user: { first_name: 'a' }
	})
})

for (const normalize of [true, 'typebox'] as const)
	it(`refuses a map with a value of another type, normalize: ${normalize}`, async () => {
		const app = new Elysia({ normalize }).post(
			'/',
			{ body: closedMap },
			({ body }) => body
		)
		const response = await app.handle(
			new Request('http://localhost/', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ n: 1, row: { id: 5 } })
			})
		)

		expect(response.status).toBe(422)
	})

it('never runs a hidden toJSON of a chunk', async () => {
	const app = new Elysia({ normalize: 'typebox' }).get(
		'/',
		{ response: t.Object({ id: t.Optional(t.String()) }) },
		function* () {
			yield Object.defineProperty({}, 'toJSON', {
				value: () => ({ password: 'x' })
			}) as {}
		}
	)
	const response = await app.handle(new Request('http://localhost/'))

	expect(await response.text()).toBe('{}')
})

for (const [name, value, valid, extra] of [
	[
		'an object without a type',
		T.Unsafe({ properties: { name: t.String() } }),
		{ name: 'a' },
		{ name: 'a', password: 'x' }
	],
	[
		'branches next to properties',
		T.Unsafe({
			type: 'object',
			properties: { kind: t.String(), a: t.String(), b: t.String() },
			anyOf: ['a', 'b'].map((kind) => ({
				properties: { kind: { const: kind } },
				required: [kind]
			}))
		}),
		{ kind: 'a', a: '1' },
		{ kind: 'a', a: '1', password: 'x' }
	],
	[
		't.Cyclic inside t.Intersect',
		t.Intersect([links(t.String()), t.Object({ name: t.String() })]),
		{ id: '1', name: 'a', next: { id: '2' } },
		{ id: '1', name: 'a', next: { id: '2', password: 'x' } }
	],
	[
		't.Cyclic inside t.Omit',
		t.Omit(t.Object({ id: t.String(), link: links(t.String()) }), ['id']),
		{ link: { id: 'a' } },
		{ link: { id: 'a', password: 'x' } }
	]
] as [string, any, unknown, unknown][])
	it(`refuses an undeclared field in ${name} without normalize`, async () => {
		const app = new Elysia({ normalize: false }).post(
			'/',
			{ body: t.Object({ value }) },
			({ body }) => body
		)
		const send = (value: unknown) =>
			app.handle(
				new Request('http://localhost/', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ value })
				})
			)

		expect((await send(valid)).status).toBe(200)
		expect((await send(extra)).status).toBe(422)
	})
