import { describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'

import { Elysia, t } from '../../src'
import {
	aotReconstructHandle,
	jitHandle,
	precompileHandle
} from '../differential/lanes'

// TypeBox accepts any value for a reference it doesn't follow, so every place
// a t.Ref can be written needs a value that must be refused

const T = t as any

const user = () => t.Ref('user')
const extra = () => t.Object({ extra: t.Number() })

const models = {
	tag: () => t.Literal('x'),
	tagged: () => t.Object({ k: t.Literal('x') }),
	user: () => t.Object({ name: t.String(), born: t.Date() }),
	pet: () => t.Object({ legs: t.Number() }),
	note: () => t.Optional(t.String()),
	comment: () =>
		t.Object({
			author: t.Pick(user(), ['name']),
			replies: t.Array(t.Ref('comment'))
		}),
	node: () =>
		t.Object({
			value: t.Number(),
			patch: t.Optional(t.Partial(t.Ref('node')))
		}),
	box: () =>
		t.Object({
			size: t.Refine(t.Number(), (size) => size % 2 === 0),
			inner: t.Optional(t.Ref('box'))
		})
} as Record<string, () => any>

const born = '2026-01-01T00:00:00.000Z'

type Case = [name: string, schema: () => any, good: unknown, bad: unknown]

const asKeyword: Case[] = [
	[
		'additionalProperties',
		() =>
			t.Object({ k: t.String() }, { additionalProperties: t.Ref('tag') }),
		{ k: 'a', extra: 'x' },
		{ k: 'a', extra: 'no' }
	],
	[
		'additionalProperties of a nested object',
		() =>
			t.Object({
				o: t.Object({}, { additionalProperties: t.Ref('tag') })
			}),
		{ o: { extra: 'x' } },
		{ o: { extra: 'no' } }
	],
	[
		'contains',
		() => T.Array(t.String(), { contains: t.Ref('tag') }),
		['x', 'y'],
		['y']
	],
	[
		'not next to a reference',
		() => T.Ref('pet', { not: t.Ref('tagged') }),
		{ legs: 4 },
		{ legs: 4, k: 'x' }
	],
	[
		'not of an object',
		() => T.Object({ k: t.String() }, { not: t.Ref('tagged') }),
		{ k: 'y' },
		{ k: 'x' }
	],
	[
		'not of a string',
		() => t.Object({ v: T.String({ not: t.Ref('tag') }) }),
		{ v: 'y' },
		{ v: 'x' }
	]
]

const derived: Case[] = [
	['t.Partial', () => t.Partial(user()), { born }, { born: 'x' }],
	[
		't.Required',
		() => t.Required(t.Partial(user())),
		{ name: 'a', born },
		{ name: 'a' }
	],
	['t.Pick', () => t.Pick(user(), ['born']), { born }, {}],
	['t.Omit', () => t.Omit(user(), ['name']), { born }, {}],
	[
		't.Partial of t.Omit',
		() => t.Partial(t.Omit(user(), ['name'])),
		{ born },
		{ born: 'x' }
	],
	[
		't.Index',
		() => t.Object({ v: t.Index(user(), ['name']) }),
		{ v: 'a' },
		{ v: 1 }
	],
	[
		'in an object',
		() => t.Object({ v: t.Partial(user()) }),
		{ v: { born } },
		{ v: { born: 'x' } }
	],
	[
		'in an array',
		() => t.Array(t.Partial(user())),
		[{ born }],
		[{ born: 'x' }]
	],
	[
		't.Partial of t.Intersect',
		() => t.Partial(t.Intersect([user(), extra()])),
		{ born, extra: 1 },
		{ born: 'x' }
	],
	[
		't.Partial of t.Union',
		() => t.Partial(t.Union([t.Ref('pet'), extra()])),
		{ legs: 4 },
		{ legs: 'x', extra: 'x' }
	],
	[
		't.Composite',
		() => t.Composite(user(), extra()),
		{ name: 'a', born, extra: 1 },
		{ extra: 1 }
	],
	[
		't.Evaluate',
		() => t.Evaluate(t.Intersect([user(), extra()])),
		{ name: 'a', born, extra: 1 },
		{ extra: 1 }
	],
	[
		't.Interface',
		() => t.Interface([t.Partial(user())], { extra: t.Number() }),
		{ born, extra: 1 },
		{ born: 'x', extra: 1 }
	],
	[
		't.Mapped',
		() =>
			t.Mapped(
				t.Identifier('K'),
				t.KeyOf(user()),
				t.Ref('K'),
				t.Number()
			),
		{ name: 1, born: 1 },
		{ name: 'a', born: 1 }
	]
]

const plain: Case[] = [
	[
		'a property',
		() => t.Object({ v: user() }),
		{ v: { name: 'a', born } },
		{ v: { name: 'a' } }
	],
	[
		'a property whose model is optional',
		() => t.Object({ note: t.Ref('note'), k: t.String() }),
		{ k: 'a' },
		{ k: 'a', note: 1 }
	],
	[
		't.Pick inside a recursive model',
		() => t.Ref('comment'),
		{
			author: { name: 'a' },
			replies: [{ author: { name: 'b' }, replies: [] }]
		},
		{ author: { name: 1 }, replies: [] }
	],
	[
		't.Partial of a recursive model in itself',
		() => t.Ref('node'),
		{ value: 1, patch: { patch: { value: 2 } } },
		{ value: 1, patch: { patch: { value: 'x' } } }
	],
	// a build can't freeze this check, so it is compiled at startup
	[
		'a refinement inside a recursive model',
		() => t.Ref('box'),
		{ size: 4, inner: { size: 2 } },
		{ size: 4, inner: { size: 3 } }
	]
]

const post = (body: unknown) =>
	new Request('http://localhost/', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	})

const registered = (more: Record<string, any> = {}) => {
	const all: Record<string, any> = { ...more }
	for (const name in models) all[name] = models[name]!()

	return all
}

for (const factory of [jitHandle, precompileHandle, aotReconstructHandle])
	for (const [group, cases] of Object.entries({ asKeyword, derived, plain }))
		describe(`a model reference, ${group} (${factory.id})`, () => {
			for (const [name, schema, good, bad] of cases)
				for (const form of ['inline', 'model'])
					it(`${name}, ${form}`, async () => {
						const named = form === 'model'
						const lane = await factory.make((app: any) =>
							app
								.model(
									registered(named ? { it: schema() } : {})
								)
								.post(
									'/',
									{ body: named ? 'it' : schema() },
									({ body }: any) => ({ body })
								)
						)

						try {
							const accepted = await lane.handle(post(good))
							expect(accepted.status).toBe(200)
							expect(await accepted.json()).toEqual({
								body: good
							})

							const refused = await lane.handle(post(bad))
							expect(refused.status).toBe(422)
						} finally {
							await lane.dispose()
						}
					})
		})

describe('a model reference', () => {
	it('keeps the codec and the refinement of the model it derives from', async () => {
		const app = new Elysia()
			.model({
				event: t.Object({
					at: t.Date(),
					seats: t.Refine(t.Number(), (seats) => seats % 2 === 0)
				})
			})
			.post(
				'/',
				{ body: t.Partial(t.Ref('event')) as any },
				({ body }: any) => body.at instanceof Date
			)

		const decoded = await app.handle(post({ at: born }))
		expect(await decoded.text()).toBe('true')
		expect((await app.handle(post({ seats: 3 }))).status).toBe(422)
	})

	// the copy that holds the resolved model gained a hidden key, which filling
	// a default then read as a property without a schema
	it('fills a default of the model it points at', async () => {
		const settings = t.Object({ theme: t.String({ default: 'dark' }) })

		for (const factory of [
			jitHandle,
			precompileHandle,
			aotReconstructHandle
		]) {
			const lane = await factory.make((app: any) =>
				app
					.model({ settings })
					.post(
						'/',
						{ body: t.Object({ settings: t.Ref('settings') }) },
						({ body }: any) => body
					)
			)

			try {
				const response = await lane.handle(
					new Request('http://localhost/', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: '{"settings":{}}'
					})
				)

				expect(await response.json()).toEqual({
					settings: { theme: 'dark' }
				})
			} finally {
				await lane.dispose()
			}
		}
	})

	describe('keeps what is written on it', () => {
		const even = (value: any) => value.legs % 2 === 0
		const wrap = (schema: any) =>
			T.Codec(schema)
				.Decode((value: any) => ({ decoded: value }))
				.Encode((value: any) => value.decoded)
		const legs = () => t.Object({ legs: t.Number() })

		const refused: [string, () => any, body: unknown][] = [
			['a refinement', () => t.Refine(t.Ref('pet'), even), { legs: 3 }],
			[
				'a refinement of a derived model',
				() => t.Refine(t.Partial(t.Ref('pet')) as any, even),
				{ legs: 3 }
			],
			[
				'a refinement in a registered model',
				() => t.Ref('even'),
				{ legs: 3 }
			],
			[
				'a refinement on a recursive model',
				() =>
					t.Refine(
						t.Ref('node'),
						(node: any) => node.value % 2 === 0
					),
				{ value: 3 }
			],
			[
				'both refinements',
				() => t.Refine(t.Ref('even'), (value: any) => value.legs > 2),
				{ legs: 2 }
			],
			[
				'the refinement of the model next to its own',
				() => t.Refine(t.Ref('even'), (value: any) => value.legs > 2),
				{ legs: 3 }
			],
			// a reference narrows its model, it never opens it
			[
				'a stricter bound',
				() => t.Object({ legs: t.Ref('count', { minimum: 4 }) }),
				{ legs: 2 }
			],
			[
				'a pattern next to the pattern of the model',
				() => t.Object({ code: t.Ref('code', { pattern: 'z$' }) }),
				{ code: 'abcde' }
			],
			[
				'a stricter minContains',
				() => t.Object({ list: t.Ref('list', { minContains: 2 }) }),
				{ list: ['a'] }
			],
			[
				'the bound of the model over a looser one',
				() => t.Object({ code: t.Ref('code', { minLength: 1 }) }),
				{ code: 'a' }
			],
			[
				'the pattern of the model over another one',
				() => t.Object({ code: t.Ref('code', { pattern: '^b' }) }),
				{ code: 'bcdef' }
			]
		]

		const decoded: [string, () => any, body: unknown, reply: unknown][] = [
			[
				'a codec',
				() => wrap(t.Ref('pet')),
				{ legs: 4 },
				{ decoded: { legs: 4 } }
			],
			[
				'a codec of a derived model',
				() => wrap(t.Partial(t.Ref('pet'))),
				{ legs: 4 },
				{ decoded: { legs: 4 } }
			],
			[
				'a codec around the codec of the model',
				() => wrap(t.Ref('wrapped')),
				{ legs: 4 },
				{ decoded: { decoded: { legs: 4 } } }
			],
			[
				'a default',
				() => t.Object({ pet: t.Ref('pet', { default: { legs: 2 } }) }),
				{},
				{ pet: { legs: 2 } }
			]
		]

		for (const factory of [
			jitHandle,
			precompileHandle,
			aotReconstructHandle
		]) {
			const send = async (schema: any, body: unknown) => {
				const lane = await factory.make((app: any) =>
					app
						.model({
							...registered(),
							even: t.Refine(t.Partial(legs()) as any, even),
							wrapped: wrap(legs()),
							code: t.String({ minLength: 5, pattern: '^a' }),
							count: t.Number({ minimum: 1 }),
							list: t.Array(t.String(), {
								contains: t.Literal('a'),
								minContains: 1
							} as any)
						})
						.post('/', { body: schema }, ({ body }: any) => body)
				)

				try {
					return await lane.handle(post(body))
				} finally {
					await lane.dispose()
				}
			}

			it.each(refused)(`%s (${factory.id})`, async (_, schema, body) => {
				expect((await send(schema(), body)).status).toBe(422)
			})

			it.each(decoded)(
				`%s (${factory.id})`,
				async (_, schema, body, reply) => {
					const response = await send(schema(), body)
					expect(await response.json()).toEqual(reply as any)
				}
			)
		}

		it('a custom error', async () => {
			const app = new Elysia().model({ pet: legs() }).post(
				'/',
				{
					body: t.Object({
						pet: t.Ref('pet', { error: 'not a pet' })
					})
				},
				() => 'ok'
			)

			const response = await app.handle(post({ pet: 1 }))
			expect(await response.text()).toBe('not a pet')
		})
	})

	it('keeps undeclared fields of a recursive response out', async () => {
		const app = new Elysia()
			.model(registered())
			.get('/', { response: 'comment' } as any, () => ({
				author: { name: 'a', passwordHash: 'secret' },
				replies: []
			}))

		const response = await app.handle(new Request('http://localhost/'))
		expect(await response.json()).toEqual({
			author: { name: 'a' },
			replies: []
		})
	})

	it('leaves the schema it is written in as it was', () => {
		const schema = t.Object({ note: t.Ref('note'), v: t.Partial(user()) })
		const before = JSON.stringify(schema)

		new Elysia()
			.model(registered())
			.post('/', { body: schema as any }, () => 'ok')
			.compile()

		expect(JSON.stringify(schema)).toBe(before)
	})

	it('of one model does not affect a route that uses another', async () => {
		const app = new Elysia()
			.model({
				broken: t.Partial(t.Ref('missing')) as any,
				fine: t.Object({ k: t.String() })
			})
			.post('/', { body: 'fine' }, ({ body }) => body)

		expect((await app.handle(post({ k: 'a' }))).status).toBe(200)
	})

	it.each([
		['t.Partial', () => t.Partial(t.Ref('missing'))],
		[
			't.Partial of t.Omit',
			() => t.Partial(t.Omit(t.Ref('missing'), ['a'] as any))
		]
	])('fails to compile %s of an unknown model', (_, schema) => {
		const app = new Elysia().post(
			'/',
			{ body: schema() as any },
			() => 'ok'
		)

		expect(() => app.compile()).toThrow(
			/can't find the model of its t\.Ref/
		)
	})

	// a derived reference becomes a model of its own, under a generated name
	it('keeps an app model whose name looks generated', async () => {
		const app = new Elysia()
			.model({
				'Partial@0': t.Literal('secret'),
				'inline@': t.Literal('secret'),
				profile: t.Object({ name: t.String() })
			})
			.post(
				'/',
				{
					body: t.Object({
						token: t.Ref('Partial@0'),
						key: t.Ref('inline@'),
						profile: t.Partial(t.Ref('profile'))
					})
				},
				() => 'accepted'
			)

		const status = async (body: object) =>
			(await app.handle(post({ profile: {}, ...body }))).status

		expect(await status({ token: 'secret', key: 'secret' })).toBe(200)
		expect(await status({ token: {}, key: 'secret' })).toBe(422)
		expect(
			await status({
				token: 'secret',
				key: { token: 'secret', key: 'secret', profile: {} }
			})
		).toBe(422)
	})

	it('refuses every value for an unknown model', async () => {
		const app = new Elysia().post(
			'/',
			{ body: t.Object({ v: t.Ref('missing') }) as any },
			() => 'ok'
		)

		expect((await app.handle(post({ v: 1 }))).status).toBe(422)
	})

	// following a model into itself never ends, and a tail call never overflows:
	// a child process, so that a regression fails instead of hanging
	it('ends when a keyword refers to its own model', () => {
		const root = resolve(import.meta.dir, '../..')
		const script = `
			const { Elysia, t } = await import(${JSON.stringify(resolve(root, 'src/index.ts'))})
			const tree = (name) => t.Object({ v: t.Number() }, { additionalProperties: t.Ref(name) })
			const app = new Elysia()
				.model({ self: tree('self'), left: tree('right'), right: tree('left') })
				.post('/self', { body: 'self' }, () => 'ok')
				.post('/left', { body: 'left' }, () => 'ok')
				.post('/inline', { body: t.Array(t.Ref('self')) }, () => 'ok')
			const status = async (path, body) =>
				(await app.handle(new Request('http://e' + path, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body)
				}))).status
			const good = { v: 1, a: { v: 2, b: { v: 3 } } }
			const bad = { v: 1, a: { v: 2, b: { v: 'x' } } }
			console.log(JSON.stringify([
				await status('/self', good), await status('/self', bad),
				await status('/left', good), await status('/left', bad),
				await status('/inline', [good]), await status('/inline', [bad])
			]))`

		const child = Bun.spawnSync({
			cmd: [process.execPath, '-e', script],
			cwd: root,
			timeout: 20_000
		})

		expect(child.stdout.toString().trim()).toBe('[200,422,200,422,200,422]')
	})
})
