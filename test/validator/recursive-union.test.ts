import { describe, expect, it } from 'bun:test'

import { Elysia, t } from '../../src'
import {
	aotReconstructHandle,
	jitHandle,
	precompileHandle
} from '../differential/lanes'

// Cleaning a recursive union tried each member and checked the whole rest of
// the value again at every level: about 1 KB of JSON blocked the server. Counts
// checks instead of time, so a slow machine can't fail it

let checks = 0
const counted = (schema: any) =>
	t.Refine(schema, () => {
		checks++
		return true
	}) as any

const next = () => t.Optional(t.Ref('Rec'))
// not a shape exact-mirror can clean
const tags = () =>
	t.Optional(
		t.Array(
			t.Intersect([
				t.Object({ x: t.String() }),
				t.Object({ y: t.String() })
			])
		)
	)

const models: Record<string, [() => any, (level: number) => object]> = {
	nullable: [
		() =>
			t.Object({
				s: t.String(),
				tags: tags(),
				next: t.Optional(t.Union([t.Ref('Rec'), t.Null()]))
			}),
		() => ({ s: 'a' })
	],
	tagged: [
		() =>
			t.Union([
				counted(t.Object({ k: t.Literal('a'), next: next() })),
				counted(
					t.Object({ k: t.Literal('b'), tags: tags(), next: next() })
				)
			]),
		(level) => ({ k: level % 2 ? 'a' : 'b' })
	],
	untagged: [
		() =>
			t.Union([
				counted(t.Object({ a: t.String(), next: next() })),
				counted(t.Object({ b: t.String(), tags: tags(), next: next() }))
			]),
		(level) => ({ [level % 2 ? 'a' : 'b']: 'x' })
	]
}

const nested = (
	make: (level: number) => object,
	depth: number,
	extra: object = {}
) => {
	let value: any
	for (let level = 0; level < depth; level++)
		value = { ...make(level), ...extra, ...(value && { next: value }) }

	return value
}

const post = (body: unknown) =>
	new Request('http://localhost/', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	})

// one level more must not double the work, whatever the client sends
describe('a recursive union', () => {
	const next = () => t.Optional(t.Ref('Rec'))
	const kinds = (shape: (kind: any) => any) =>
		t.Union([shape(t.Literal('a')), shape(t.Literal('b'))])

	const id = t.Object({ id: t.String() })
	const name = t.Object({ name: t.String() })
	const either = (shape: (key: string) => any) =>
		t.Union([counted(shape('a')), counted(shape('b'))])

	let encodes = 0
	const text = () =>
		t
			.Codec(t.String())
			.Decode((value) => ({ text: value }))
			.Encode((value) => {
				encodes++
				return value.text
			})

	// checking, listing errors, cleaning and decoding all have to read a value,
	// `counted` sees the checks of a clone
	let reads = 0
	const watched = (value: any): any => {
		if (typeof value !== 'object') return value

		const copy = Array.isArray(value) ? [] : {}
		for (const key of Object.keys(value)) {
			let child = watched(value[key])
			Object.defineProperty(copy, key, {
				enumerable: true,
				configurable: true,
				get() {
					reads++
					return child
				},
				set(value) {
					child = value
				}
			})
		}

		return copy
	}

	const chain = (link: object, last: object) => (depth: number) => {
		let value: any = last
		for (let level = 1; level < depth; level++)
			value = { ...link, next: value }

		return value
	}

	type Case = [
		name: string,
		model: () => any,
		value: (depth: number) => unknown,
		status: number
	]

	const bodies: Case[] = [
		[
			'refused at the last level',
			() => kinds((k) => t.Object({ k, next: next() })),
			chain({ k: 'b' }, { k: 'z' }),
			422
		],
		[
			'of intersections',
			() =>
				kinds((k) =>
					t.Intersect([t.Object({ k }), t.Object({ next: next() })])
				),
			chain({ k: 'b' }, { k: 'z' }),
			422
		],
		[
			'told apart by its keys, with a default',
			() =>
				either((key) =>
					t.Object({
						[key]: t.String(),
						n: t.Number({ default: 1 }),
						next: next()
					})
				),
			chain({ b: 'x' }, { b: 'x' }),
			200
		],
		[
			'of closed objects, sent an undeclared key',
			() =>
				either((key) =>
					t.Object(
						{ [key]: t.String(), next: next() },
						{ additionalProperties: false }
					)
				),
			chain({ b: 'x' }, { b: 'x', admin: true }),
			200
		],
		// nothing in the value rules out a member
		[
			'of optional keys',
			() =>
				either((key) =>
					t.Object({
						[key]: t.Optional(t.String()),
						list: t.Optional(t.Array(t.Intersect([id, name]))),
						next: next()
					})
				),
			chain({ b: 'x' }, { b: 'x' }),
			200
		],
		[
			'of optional keys, with definitions of its own',
			() =>
				t.Object({
					in: t.Cyclic(
						{
							Own: either((key) =>
								t.Object({
									[key]: t.Optional(t.String()),
									next: t.Optional(t.Ref('Own'))
								})
							)
						},
						'Own'
					),
					next: next()
				}),
			(depth) => ({ in: chain({ b: 'x' }, { b: 'x' })(depth) }),
			200
		],
		[
			'of tuples',
			() => kinds((k) => t.Tuple([k, t.Array(t.Ref('Rec'))])),
			(depth) => {
				let value: unknown[] = ['b', []]
				for (let level = 1; level < depth; level++)
					value = ['b', [value]]

				return value
			},
			200
		],
		[
			'with a codec',
			() => kinds((k) => t.Object({ k, v: text(), next: next() })),
			chain({ k: 'b', v: 'x' }, { k: 'b', v: 'x' }),
			200
		]
	]

	for (const [mode, config] of [
		['by default', {}],
		["with normalize: 'typebox'", { normalize: 'typebox' }],
		['with sanitize', { sanitize: (value: string) => value }]
	] as [string, any][])
		it.each(bodies)(
			`handles each level of a body in the same work, %s, ${mode}`,
			async (_, model, value, status) => {
				let body: unknown
				const app = new Elysia(config).model({ Rec: model() }).post(
					'/',
					{
						parse: () => body as any,
						body: t.Ref('Rec') as any
					},
					() => 'ok'
				)

				const workAt = async (depth: number) => {
					body = watched(value(depth))
					reads = checks = 0
					const response = await app.handle(post({}))
					expect(response.status).toBe(status)
					await response.text()

					return reads + checks
				}

				await workAt(1)
				// four times as much is a full check at every level
				const most = (await workAt(6)) * 4
				expect(await workAt(12)).toBeLessThanOrEqual(most)
			}
		)

	// a list of intersections is what exact-mirror can't clean
	it.each([
		[true, {}],
		[true, { tags: tags() }],
		['typebox', {}],
		[false, {}]
	] as [any, any][])(
		'encodes each level of a response once, normalize: %p, %p',
		async (normalize, more) => {
			let depth = 0
			const app = new Elysia({ normalize })
				.model({
					Rec: kinds((k) =>
						t.Object({ k, v: text(), ...more, next: next() })
					)
				})
				.get('/', { response: t.Ref('Rec') as any }, () =>
					nested(() => ({ k: 'b', v: { text: 'x' } }), depth)
				)

			for (depth of [6, 12]) {
				encodes = 0
				const response = await app.handle(
					new Request('http://localhost/')
				)

				expect(await response.json()).toEqual(
					nested(() => ({ k: 'b', v: 'x' }), depth)
				)
				expect(encodes).toBe(depth)
			}
		}
	)
})

describe('a list of a recursive model', () => {
	const configs: [string, any][] = [
		['by default', {}],
		["with normalize: 'typebox'", { normalize: 'typebox' }],
		['with sanitize', { sanitize: (value: string) => value }]
	]

	for (const [mode, config] of configs)
		it.each(['tagged', 'untagged'])(
			`checks each level a fixed number of times ${mode}, %s`,
			async (name) => {
				const [model, make] = models[name]!
				const app = new Elysia(config)
					.model({ Rec: model() })
					.post(
						'/',
						{ body: t.Array(t.Ref('Rec')) as any },
						() => 'ok'
					)

				const checksAt = async (depth: number) => {
					checks = 0
					const response = await app.handle(
						post([nested(make, depth)])
					)
					expect(response.status).toBe(200)

					return checks
				}

				await checksAt(1)
				const shallow = await checksAt(6)
				expect(await checksAt(12)).toBeLessThanOrEqual(shallow * 2)
			}
		)

	for (const factory of [jitHandle, precompileHandle, aotReconstructHandle])
		it.each(Object.keys(models))(
			`drops undeclared keys at every level, %s (${factory.id})`,
			async (name) => {
				const [model, make] = models[name]!
				const lane = await factory.make((app: any) =>
					app
						.model({ Rec: model() })
						.post(
							'/',
							{ body: t.Array(t.Ref('Rec')) },
							({ body }: any) => body
						)
				)

				try {
					const response = await lane.handle(
						post([nested(make, 5, { admin: true })])
					)

					expect(await response.json()).toEqual([nested(make, 5)])
				} finally {
					await lane.dispose()
				}
			}
		)
})

// each place a level can sit in, `bad` has no member that can take it
const bad = { k: 'c' }
const places: [string, () => any, unknown, string][] = [
	['a property', () => t.Ref('Rec'), bad, '/in'],
	['a list', () => t.Array(t.Ref('Rec')), [{ k: 'b' }, bad], '/in/1'],
	['a tuple', () => t.Tuple([t.Number(), t.Ref('Rec')]), [1, bad], '/in/1'],
	['a record', () => t.Record(t.String(), t.Ref('Rec')), { x: bad }, '/in/x'],
	[
		'an undeclared key',
		() => t.Object({}, { additionalProperties: t.Ref('Rec') }),
		{ x: bad },
		'/in/x'
	],
	[
		'an intersection',
		() => t.Intersect([t.Object({ a: t.Number() }), t.Ref('Rec')]),
		{ a: 1, ...bad },
		'/in'
	]
]

it.each(places)(
	'a refused body says which level is wrong, in %s',
	async (_, place, value, path) => {
		const app = new Elysia()
			.model({
				Rec: t.Union([
					t.Object({ k: t.Literal('a'), in: t.Optional(place()) }),
					t.Object({ k: t.Literal('b') })
				])
			})
			.post('/', { body: t.Ref('Rec') as any }, () => 'ok')

		const response = await app.handle(post({ k: 'a', in: value } as any))
		const { errors } = (await response.json()) as any

		expect(errors[0]).toMatchObject({
			instancePath: path + '/k',
			message: 'must be equal to constant'
		})
	}
)

const patterns = (schemas: Record<string, unknown>, properties = {}) =>
	t.Unsafe({
		type: 'object',
		required: [],
		properties,
		patternProperties: schemas
	})

// a refused body without an error can't be told from a bug in the app
it.each([
	['an item too many', () => t.Tuple([t.Number()]), [1, 2], '/in/1'],
	[
		'the second pattern a key matches',
		() => patterns({ '^x': t.Number(), x$: t.Number({ maximum: 0 }) }),
		{ x: 1 },
		'/in/x'
	],
	[
		'the pattern a declared key matches',
		() => patterns({ '^x': t.Number({ maximum: 0 }) }, { x: t.Number() }),
		{ x: 1 },
		'/in/x'
	]
] as [string, () => any, unknown, string][])(
	'a refused recursive body says what is wrong, %s',
	async (_, inside, value, path) => {
		const app = new Elysia()
			.model({
				Rec: t.Object({ in: inside(), next: t.Optional(t.Ref('Rec')) })
			})
			.post('/', { body: t.Ref('Rec') as any }, () => 'ok')

		const response = await app.handle(post({ in: value } as any))
		const { errors } = (await response.json()) as any

		expect(errors[0]?.instancePath).toBe(path)
	}
)

it('says what a keyword next to a recursive reference refuses', async () => {
	const app = new Elysia()
		.model({
			Rec: t.Object({
				next: t.Optional(
					t.Ref('Rec', { allOf: [{ required: ['id'] }] } as any)
				)
			})
		})
		.post('/', { body: t.Ref('Rec') as any }, () => 'ok')

	const response = await app.handle(post({ next: {} }))
	const { errors } = (await response.json()) as any

	expect(errors[0]).toMatchObject({
		instancePath: '/next',
		message: 'must have required properties id'
	})
})

// TypeBox searched the whole schema for the reference at every level: 20 seconds
// for this 13 KB, now a few milliseconds
it('refuses a deep body fast when a keyword refers to a model', async () => {
	const deep = (depth: number): object =>
		depth ? { n: 1, a: deep(depth - 1), b: deep(depth - 1) } : { n: 'x' }

	const branch = () => t.Optional(t.Ref('Rec'))
	const app = new Elysia()
		.model({
			Rec: t.Object({ n: t.Number(), a: branch(), b: branch() }, {
				not: t.Ref('Flagged')
			} as any),
			Flagged: t.Object({ flag: t.Literal(true), a: branch() })
		})
		.post('/', { body: t.Ref('Rec') as any }, () => 'ok')

	const start = performance.now()
	const response = await app.handle(post(deep(9)))

	expect(response.status).toBe(422)
	expect(performance.now() - start).toBeLessThan(5000)
})

// TypeBox looked for it through every copy of the schema: 700 bytes took 20 seconds
it('refuses a deep body fast when a reference leads nowhere', async () => {
	const deep = (depth: number): object => ({
		by: { name: 'a' },
		...(depth ? { reply: deep(depth - 1) } : {})
	})

	const app = new Elysia()
		.model({ User: t.Object({ name: t.String() }) })
		.post(
			'/',
			{
				body: t.Cyclic(
					{
						Comment: t.Object({
							by: t.Union([t.String(), t.Ref('User')]),
							reply: t.Optional(t.Ref('Comment'))
						})
					},
					'Comment'
				) as any
			},
			() => 'ok'
		)

	const start = performance.now()
	const response = await app.handle(post(deep(18)))
	const { errors } = (await response.json()) as any

	expect(performance.now() - start).toBeLessThan(2000)
	expect(response.status).toBe(422)
	expect(errors[0]).toMatchObject({
		instancePath: '/by',
		message: 'must be string'
	})
})

// each member that might take the value listed the errors of everything below it
// again: 300 bytes took seconds
it('refuses a recursive union with its tag one level down', async () => {
	const member = (kind: string) =>
		t.Object({
			meta: t.Object({ kind: t.Literal(kind) }),
			next: t.Optional(t.Ref('Node'))
		})
	const app = new Elysia()
		.model({ Node: t.Union(['a', 'b', 'c', 'd'].map(member)) } as any)
		.post('/', { body: 'Node' } as any, () => 'ok')

	const deep = (depth: number): object =>
		depth
			? { meta: { kind: 'a' }, next: deep(depth - 1) }
			: { meta: { kind: 'x' } }

	const start = performance.now()
	const response = await app.handle(post(deep(10)))
	const { errors } = (await response.json()) as any

	expect(performance.now() - start).toBeLessThan(2000)
	expect(response.status).toBe(422)
	expect(errors.map((error: any) => error.instancePath)).toContain(
		'/next'.repeat(10) + '/meta/kind'
	)
})
