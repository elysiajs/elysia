import { describe, expect, it } from 'bun:test'

import { Elysia, t } from '../../src'
import { TypeBoxValidator } from '../../src/type/validator'
import { post, json } from '../utils'

describe('Sanitize', () => {
	it('sanitizes bodies whether additionalProperties is false or true', async () => {
		const sanitize = (value: unknown) =>
			typeof value === 'string' ? value.replaceAll('<', '&lt;') : value
		const app = new Elysia({ sanitize })
			.post(
				'/closed',
				{
					body: t.Object(
						{ value: t.String() },
						{ additionalProperties: false }
					)
				},
				({ body }) => body
			)
			.post(
				'/open',
				{
					body: t.Object(
						{ value: t.String() },
						{ additionalProperties: true }
					)
				},
				({ body }) => body
			)

		const responses = await Promise.all(
			['/closed', '/open'].map((path) =>
				app
					.handle(path, json({ value: '<script>' }))
					.then((x) => x.json())
			)
		)

		expect(responses).toEqual([
			{ value: '&lt;script>' },
			{ value: '&lt;script>' }
		])
	})

	it('FromAsync sanitizes a body with additionalProperties false', async () => {
		const validator = new TypeBoxValidator(
			t.Object({ value: t.String() }, { additionalProperties: false }),
			{
				sanitize: (value) =>
					typeof value === 'string'
						? value.replaceAll('<', '&lt;')
						: value
			}
		)

		await expect(
			validator.FromAsync({ value: '<script>' })
		).resolves.toEqual({
			value: '&lt;script>'
		})
	})

	it('handle single sanitize', async () => {
		const app = new Elysia({
			sanitize: (v) => (v === 'a' ? 'ok' : v)
		}).post(
			'/',
			{
				body: t.Object({
					a: t.String(),
					b: t.String(),
					c: t.String()
				})
			},
			({ body }) => body
		)

		const response = await app
			.handle(
				'/',
				json({
					a: 'a',
					b: 'b',
					c: 'c'
				})
			)
			.then((x) => x.json())

		expect(response).toEqual({ a: 'ok', b: 'b', c: 'c' })
	})

	it('multiple sanitize', async () => {
		const app = new Elysia({
			sanitize: [
				(v) => (v === 'a' ? 'ok' : v),
				(v) => (v === 'b' ? 'ok' : v)
			]
		}).post(
			'/',
			{
				body: t.Object({
					a: t.String(),
					b: t.String(),
					c: t.String()
				})
			},
			({ body }) => body
		)

		const response = await app
			.handle(
				'/',
				json({
					a: 'a',
					b: 'b',
					c: 'c'
				})
			)
			.then((x) => x.json())

		expect(response).toEqual({ a: 'ok', b: 'ok', c: 'c' })
	})

	it('handle sanitize in plugin from main', async () => {
		const plugin = new Elysia().post(
			'/',
			{
				body: t.Object({
					a: t.String(),
					b: t.String(),
					c: t.String()
				})
			},
			({ body }) => body
		)

		const app = new Elysia({
			sanitize: (v) => (v === 'a' ? 'ok' : v)
		}).use(plugin)

		const response = await app
			.handle(
				'/',
				json({
					a: 'a',
					b: 'b',
					c: 'c'
				})
			)
			.then((x) => x.json())

		expect(response).toEqual({ a: 'ok', b: 'b', c: 'c' })
	})

	// it was accepted and did nothing, XSS protection that is silently off
	it("sanitizes under normalize: 'typebox'", async () => {
		const app = new Elysia({
			normalize: 'typebox',
			sanitize: [(v) => v + '1', (v) => v + '2']
		}).post(
			'/',
			{
				body: t.Object({ a: t.String(), n: t.Numeric() }),
				response: t.Object({ a: t.String(), n: t.Number() })
			},
			({ body }) => body
		)

		const response = await app
			.handle('/', json({ a: 'x', n: '1', extra: 'x' }))
			.then((x) => x.json())

		expect(response).toEqual({ a: 'x1212', n: 1 })
	})

	// each matching pattern describes the value, so one that declares nothing
	// must not hide a string that another one declares
	it('escapes a string under any pattern its key matches', async () => {
		const app = new Elysia({ sanitize: (v) => v + '!' }).post(
			'/',
			{
				body: t.Object({
					labels: t.Unsafe<Record<string, unknown>>({
						type: 'object',
						patternProperties: {
							'^x-': t.Object({}, { additionalProperties: true }),
							'-name$': t.Object({ text: t.String() })
						},
						additionalProperties: false
					})
				})
			},
			({ body }) => body
		)

		const response = await app.handle(
			'/',
			json({ labels: { 'x-name': { text: 'a' } } })
		)

		expect(await response.json()).toEqual({
			labels: { 'x-name': { text: 'a!' } }
		})
	})

	// a union member is picked by its schema, which a decoded value no longer
	// fits
	it('escapes a string of a union member that holds a codec', async () => {
		const slug = t
			.Codec(t.String())
			.Decode((value) => ({ slug: value }))
			.Encode((value) => value.slug)

		for (const normalize of [true, 'typebox'] as const) {
			const app = new Elysia({
				normalize,
				sanitize: (value) => value.replaceAll('<', '&lt;')
			}).post(
				'/',
				{
					body: t.Object({
						item: t.Union([
							t.Object({ slug, note: t.String() }),
							t.Object({ slug, note: t.Number() })
						])
					})
				},
				({ body }: any) => body.item.note
			)

			const response = await app.handle(
				'/',
				json({ item: { slug: 's', note: '<script>' } })
			)
			expect(await response.text()).toBe('&lt;script>')
		}
	})

	describe('what a codec makes', () => {
		class Note {
			constructor(public text: string) {}

			shout() {
				return this.text.toUpperCase()
			}
		}

		const send = async (normalize: any, schema: any, v: unknown) => {
			const app = new Elysia({
				normalize,
				sanitize: (value) => value.replaceAll('<', '&lt;')
			}).post('/', { body: t.Object({ v: schema }) }, ({ body }: any) =>
				body.v instanceof Note
					? { shout: body.v.shout() }
					: { v: body.v }
			)
			const response = await app.handle('/', json({ v }))

			return response.json() as any
		}

		const text = t.Object({ text: t.String() })
		const cases: [string, any, unknown, unknown][] = [
			[
				'a string',
				t
					.Codec(t.String())
					.Decode((value) => value + '<')
					.Encode((value) => value),
				'a<',
				{ v: 'a&lt;&lt;' }
			],
			[
				'a string made of a number',
				t
					.Codec(t.Number())
					.Decode((value) => '<' + value)
					.Encode(() => 1),
				5,
				{ v: '&lt;5' }
			],
			[
				'an object with other keys',
				t
					.Codec(text)
					.Decode(({ text }) => ({ html: [text] }))
					.Encode(({ html }) => ({ text: html[0]! })),
				{ text: '<b>' },
				{ v: { html: ['&lt;b>'] } }
			],
			// flattened to a plain object it would lose its methods
			[
				'a class instance, which stays one',
				t
					.Codec(text)
					.Decode(({ text }) => new Note(text))
					.Encode((note) => ({ text: note.text })),
				{ text: '<b>' },
				{ shout: '&LT;B>' }
			]
		]

		for (const normalize of [true, 'typebox'])
			it.each(cases)(
				`is escaped, %s, normalize: ${normalize}`,
				async (_, schema, value, expected) => {
					expect(await send(normalize, schema, value)).toEqual(
						expected
					)
				}
			)

		const added = t
			.Codec(t.Object({ in: text, html: t.String({ trusted: true }) }))
			.Decode((value) => ({
				...value,
				note: '<b>',
				in: { ...value.in, note: '<b>' }
			}))
			.Encode((value) => value)

		it.each([true, 'typebox'])(
			'is escaped next to what its schema describes, normalize: %p',
			async (normalize) => {
				const value = { in: { text: '<b>' }, html: '<b>' }

				expect(await send(normalize, added, value)).toEqual({
					v: {
						in: { text: '&lt;b>', note: '&lt;b>' },
						html: '<b>',
						note: '&lt;b>'
					}
				})
			}
		)

		it.each([true, 'typebox'])(
			'follows the schema inside a JSON string, normalize: %p',
			async (normalize) => {
				const schema = t.ObjectString({
					text: t.String(),
					html: t.String({ trusted: true })
				})
				const value = JSON.stringify({ text: '<b>', html: '<b>' })

				expect(await send(normalize, schema, value)).toEqual({
					v: { text: '&lt;b>', html: '<b>' }
				})
			}
		)

		it.each([true, 'typebox'])(
			'accepts an entity that points back at itself, normalize: %p',
			async (normalize) => {
				const tree = t
					.Codec(
						t.Cyclic(
							{
								Tree: t.Object({
									text: t.String(),
									parent: t.Optional(t.Ref('Tree'))
								})
							},
							'Tree'
						)
					)
					.Decode((value: any) =>
						Object.assign(value, { parent: value })
					)
					.Encode((value) => value)
				const app = new Elysia({
					normalize,
					sanitize: (value) => value.replaceAll('<', '&lt;')
				}).post('/', { body: tree }, ({ body }: any) => [
					body.text,
					body.parent.parent.text
				])
				const response = await app.handle('/', json({ text: '<b>' }))

				expect(await response.json()).toEqual(['&lt;b>', '&lt;b>'])
			}
		)

		it('accepts a value the refinement was not written for', async () => {
			const host = t
				.Codec(
					t.Refine(
						t.String(),
						(value) => new URL(value).protocol === 'https:'
					)
				)
				.Decode((value) => new URL(value).hostname)
				.Encode((value) => 'https://' + value)

			expect(await send('typebox', host, 'https://e.com')).toEqual({
				v: 'e.com'
			})
		})

		// a codec can return what the app keeps, such as a cached entity
		it.each([true, 'typebox'])(
			'is never written to, normalize: %p',
			async (normalize) => {
				const cached = Object.freeze(new Note('&'))
				const entity = t
					.Codec(t.String())
					.Decode(() => cached)
					.Encode((note) => note.text)
				const app = new Elysia({
					normalize: normalize as any,
					sanitize: (value) => value.replaceAll('&', '&amp;')
				}).post('/', { body: t.Object({ v: entity }) }, ({ body }) =>
					body.v.shout()
				)

				for (let i = 0; i < 2; i++) {
					const response = await app.handle('/', json({ v: 'id' }))
					expect(await response.text()).toBe('&AMP;')
				}
				expect(cached.text).toBe('&')
			}
		)

		// a copy has no private fields, its methods would throw
		it('stays the same instance when nothing is escaped', async () => {
			class Secret {
				#key = 'key'
				list = ['a']
				constructor(public text: string) {}

				read() {
					return this.#key
				}
			}
			const secret = t
				.Codec(t.String())
				.Decode((value) => new Secret(value))
				.Encode((value) => value.text)
			const app = new Elysia({
				sanitize: (value) => value.replaceAll('<', '&lt;')
			}).post('/', { body: t.Object({ v: secret }) }, ({ body }) =>
				body.v.read()
			)

			const response = await app.handle('/', json({ v: 'a' }))
			expect(await response.text()).toBe('key')
		})

		it('is escaped when an entity points back at itself', async () => {
			class Node {
				self = this
				constructor(public text: string) {}
			}
			let node: Node
			const app = new Elysia({
				sanitize: (value) => value.replaceAll('<', '&lt;')
			}).post(
				'/',
				{
					body: t.Object({
						v: t
							.Codec(t.String())
							.Decode((value) => new Node(value))
							.Encode((value) => value.text)
					})
				},
				({ body }) => {
					node = body.v

					return 'ok'
				}
			)

			await app.handle('/', json({ v: '<b>' }))
			expect(node!.text).toBe('&lt;b>')
			expect(node!.self).toBe(node!)
		})
	})

	// the key that fits no member hid which member was sent
	it('escapes a union member sent with a wrong optional key', async () => {
		const app = new Elysia({
			sanitize: (value) => value.replaceAll('<', '&lt;')
		}).post(
			'/',
			{
				body: t.Object({
					list: t.Optional(
						t.Array(
							t.Intersect([
								t.Object({ x: t.String() }),
								t.Object({ y: t.String() })
							])
						)
					),
					v: t.Union([
						t.Object({ a: t.Optional(t.Number()) }),
						t.Object({ b: t.String() })
					])
				})
			},
			({ body }) => body
		)

		const response = await app.handle(
			'/',
			json({ v: { a: 'x', b: '<script>' } })
		)
		expect(await response.json()).toEqual({ v: { b: '&lt;script>' } })
	})

	describe('next to a codec', () => {
		const tag = (sent: string, decoded: string) =>
			t
				.Codec(t.Literal(sent))
				.Decode(() => decoded)
				.Encode(() => sent)

		const send = async (normalize: any, kind: any) => {
			const app = new Elysia({
				normalize,
				sanitize: (value) => value.replaceAll('<', '&lt;')
			}).post(
				'/',
				{
					body: t.Union([
						t.Object({
							kind: tag('a', 'b'),
							text: t.String({ trusted: true })
						}),
						t.Object({ kind, text: t.String() })
					])
				},
				({ body }: any) => body.text
			)

			const response = await app.handle(
				'/',
				json({ kind: 'b', text: '<script>' })
			)

			return response.text()
		}

		// decoded, the value looks like the member that trusts its text
		it.each([true, 'typebox'])(
			'escapes by the member that was sent, normalize: %p',
			async (normalize) => {
				expect(await send(normalize, t.Literal('b'))).toBe(
					'&lt;script>'
				)
				expect(await send(normalize, tag('b', 'c'))).toBe('&lt;script>')
			}
		)

		it('changes nothing with normalize: false', async () => {
			const app = new Elysia({
				normalize: false,
				sanitize: (value) => value.replaceAll('<', '&lt;')
			}).post(
				'/',
				{ body: t.Object({ kind: tag('a', 'b'), text: t.String() }) },
				({ body }) => body.text
			)

			const response = await app.handle(
				'/',
				json({ kind: 'a', text: '<script>' })
			)

			expect(await response.text()).toBe('<script>')
		})
	})

	it('handle top-level string', async () => {
		const app = new Elysia({
			sanitize: (v) => (v === 'a' ? 'ok' : v)
		}).post(
			'/',
			{
				body: t.String()
			},
			({ body }) => body
		)

		const response = await app
			.handle(
				new Request('http://localhost', {
					method: 'POST',
					headers: {
						'Content-Type': 'text/plain'
					},
					body: 'a'
				})
			)
			.then((x) => x.text())

		expect(response).toBe('ok')
	})

	it('escapes an unevaluated string an intersection allows', async () => {
		const response = await new Elysia({
			sanitize: (v) => v.replaceAll('<', '&lt;')
		})
			.post(
				'/',
				{
					body: t.Intersect([t.Object({ a: t.String() })], {
						unevaluatedProperties: t.String()
					})
				},
				({ body }) => body
			)
			.handle(
				new Request('http://localhost', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ a: '<', b: '<' })
				})
			)

		expect(await response.json()).toEqual({ a: '&lt;', b: '&lt;' })
	})

	// exact-mirror stops at 8 levels, TypeBox takes over from there
	describe.each([1, 6, 7, 8, 9, 12])(
		'a string inside %d objects',
		(depth) => {
			const nest = (leaf: any, wrap: (child: any) => any) => {
				for (let i = 0; i < depth; i++) leaf = wrap(leaf)

				return leaf
			}
			const value = (text: string) => nest(text, (a) => ({ a }))

			const send = async (body: any, value: object) => {
				const response = await new Elysia({
					sanitize: (v) => v.replaceAll('<', '&lt;')
				})
					.model({
						Node: t.Object({
							deep: nest(t.String(), (a) => t.Object({ a })),
							next: t.Optional(t.Ref('Node'))
						})
					})
					.post('/', { body }, ({ body }) => body)
					.handle(
						new Request('http://localhost', {
							method: 'POST',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify(value)
						})
					)

				return response.json()
			}

			it('is sanitized', async () => {
				const schema = nest(t.String(), (a) => t.Object({ a }))

				expect(await send(schema, value('<'))).toEqual(value('&lt;'))
			})

			it('is sanitized next to an anyOf', async () => {
				const schema = nest(t.String(), (a) =>
					t.Object({ a }, {
						anyOf: [t.Object({ a: t.Any() })]
					} as any)
				)

				expect(await send(schema, value('<'))).toEqual(value('&lt;'))
			})

			it('is sanitized where only an anyOf declares it', async () => {
				const schema = nest(t.String(), (a) =>
					t.Object({}, {
						additionalProperties: true,
						anyOf: [t.Object({ a })]
					} as any)
				)

				expect(await send(schema, value('<'))).toEqual(value('&lt;'))
			})

			it('is sanitized in a map next to an allOf', async () => {
				const schema = nest(t.String(), (additionalProperties) =>
					t.Unsafe({
						type: 'object',
						additionalProperties,
						allOf: [{ required: ['a'] }]
					})
				)

				expect(
					await send(t.Object({ map: schema }), { map: value('<') })
				).toEqual({ map: value('&lt;') })
			})

			it('is sanitized in a recursive model', async () => {
				const node = (text: string) => ({
					deep: value(text),
					next: { deep: value(text) }
				})

				expect(await send(t.Ref('Node'), node('<'))).toEqual(
					node('&lt;')
				)
			})
		}
	)
})
