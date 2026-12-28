import { describe, expect, it } from 'bun:test'

import { Elysia, t } from '../../src'
import {
	aotReconstructHandle,
	jitHandle,
	precompileHandle
} from '../differential/lanes'

// Only TypeBox's check could follow a reference inside a schema. What cleans and
// sanitizes took it for "anything", so a response sent every undeclared field

const lanes = [jitHandle, precompileHandle, aotReconstructHandle]

const text = { type: 'string' }
const User = {
	type: 'object',
	properties: { name: text },
	required: ['name']
}
const holding = (user: object, extra: object = {}) => ({
	type: 'object',
	properties: { user },
	required: ['user'],
	...extra
})
const embedded = (schema: object) => t.Object({ v: t.Unsafe(schema) as any })

const user = { name: '<a>', password: 'x' }
const cleanUser = { name: '&lt;a>' }

const references: Record<string, [schema: any, value: object, clean: object]> =
	{
		'#/$defs': [
			embedded(holding({ $ref: '#/$defs/User' }, { $defs: { User } })),
			{ v: { user } },
			{ v: { user: cleanUser } }
		],
		'#/definitions': [
			embedded({
				$schema: 'http://json-schema.org/draft-07/schema#',
				$ref: '#/definitions/Reply',
				definitions: {
					Reply: holding({ $ref: '#/definitions/User' }),
					User
				}
			}),
			{ v: { user } },
			{ v: { user: cleanUser } }
		],
		'$defs of a t.Object': [
			t.Object({ user: t.Ref('#/$defs/User') }, { $defs: { User } }),
			{ user },
			{ user: cleanUser }
		],
		'a name in $defs': [
			embedded({
				$ref: 'User',
				$defs: { User: { ...User, $id: 'User' } }
			}),
			{ v: user },
			{ v: cleanUser }
		],
		$id: [
			t.Object({
				first: t.Unsafe({ ...User, $id: 'https://a.b/user' }) as any,
				second: t.Ref('https://a.b/user')
			}),
			{ first: user, second: user },
			{ first: cleanUser, second: cleanUser }
		],
		$anchor: [
			embedded(
				holding(
					{ $ref: '#user' },
					{ $defs: { User: { ...User, $anchor: 'user' } } }
				)
			),
			{ v: { user } },
			{ v: { user: cleanUser } }
		],
		recursive: [
			embedded({
				$ref: '#/$defs/Tree',
				$defs: {
					Tree: {
						type: 'object',
						properties: {
							user: { $ref: '#/$defs/User' },
							next: { $ref: '#/$defs/Tree' }
						}
					},
					User
				}
			}),
			{ v: { user, next: { user, next: { user }, extra: 1 } } },
			{
				v: {
					user: cleanUser,
					next: { user: cleanUser, next: { user: cleanUser } }
				}
			}
		],
		'properties next to $ref': [
			embedded({
				$ref: '#/$defs/User',
				properties: { role: text },
				required: ['role'],
				$defs: { User }
			}),
			{ v: { ...user, role: 'admin' } },
			{ v: { ...cleanUser, role: 'admin' } }
		],
		'$ref to a schema that adds to another': [
			embedded({
				$ref: '#/$defs/Admin',
				properties: { level: text },
				$defs: {
					Admin: {
						$ref: '#/$defs/User',
						properties: { role: text }
					},
					User
				}
			}),
			{ v: { ...user, role: 'a', level: 'b' } },
			{ v: { ...cleanUser, role: 'a', level: 'b' } }
		],
		'properties and anyOf next to $ref': [
			embedded({
				$ref: '#/$defs/User',
				properties: { role: text },
				anyOf: [{ $ref: '#/$defs/Mail' }, { $ref: '#/$defs/Phone' }],
				$defs: {
					User,
					Mail: {
						type: 'object',
						properties: { mail: text },
						required: ['mail']
					},
					Phone: {
						type: 'object',
						properties: { phone: text },
						required: ['phone']
					}
				}
			}),
			{ v: { ...user, role: 'a', phone: '1' } },
			{ v: { ...cleanUser, role: 'a', phone: '1' } }
		],
		'properties next to an allOf of $ref': [
			embedded({
				type: 'object',
				allOf: [{ $ref: '#/$defs/User' }],
				properties: { role: text },
				$defs: { User }
			}),
			{ v: { ...user, role: 'a' } },
			{ v: { ...cleanUser, role: 'a' } }
		],
		'anyOf without fields next to $ref': [
			embedded({
				$ref: '#/$defs/User',
				anyOf: [{ required: ['name'] }, { required: ['mail'] }],
				$defs: { User }
			}),
			{ v: { name: 'a', password: 'x' } },
			{ v: { name: 'a' } }
		],
		'one name in two schemas': [
			t.Object({
				a: t.Unsafe({ $ref: '#/$defs/T', $defs: { T: User } }) as any,
				b: t.Unsafe({
					$ref: '#/$defs/T',
					$defs: {
						T: { type: 'object', properties: { id: text } }
					}
				}) as any
			}),
			{ a: user, b: { id: '1', name: 'x' } },
			{ a: cleanUser, b: { id: '1' } }
		]
	}

const json = (value: unknown, path = '/') =>
	new Request('http://e.ly' + path, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(value)
	})

const sanitize = (value: string) => value.replaceAll('<', '&lt;')

describe('references inside a schema', () => {
	for (const [name, [schema, value, clean]] of Object.entries(references))
		for (const lane of lanes)
			for (const normalize of [true, 'typebox'] as const) {
				const config = { normalize, sanitize }

				it(`${name} is cleaned and sanitized (${lane.id}, ${normalize})`, async () => {
					const { handle, dispose } = await lane.make(
						() =>
							new Elysia(config)
								.model('Model', schema)
								.post(
									'/response',
									{ response: schema },
									() => structuredClone(value) as any
								)
								.post(
									'/body',
									{ body: 'Model' as any },
									({ body }) => JSON.stringify(body)
								) as any
					)

					try {
						for (const path of ['/response', '/body']) {
							const response = await handle(json(value, path))

							expect(response.status).toBe(200)
							expect(JSON.parse(await response.text())).toEqual(
								clean
							)
						}
					} finally {
						await dispose()
					}
				})
			}

	const status = async (schema: any, value: unknown, config = {}) => {
		const app = new Elysia(config).post('/', { body: schema }, () => 'ok')

		return (await app.handle(json(value))).status
	}

	// TypeBox takes the last `$defs` of that name in the whole schema
	it("doesn't check against the definition of another schema", async () => {
		const role = (R: object) =>
			t.Unsafe(holding({ $ref: '#/$defs/R' }, { $defs: { R } })) as any
		const schema = t.Object({ a: role({ const: 'guest' }), b: role({}) })

		expect(
			await status(schema, { a: { user: 'guest' }, b: { user: 1 } })
		).toBe(200)
		expect(
			await status(schema, { a: { user: 'admin' }, b: { user: 1 } })
		).toBe(422)
	})

	it('looks up a definition in the schema around it', async () => {
		const inner = t.Unsafe({
			$ref: '#/$defs/User',
			$defs: { User: holding({ $ref: '#/$defs/Role' }) }
		}) as any
		const around = (Role: object) =>
			t.Object({ v: inner }, { $defs: { Role } })
		const guest = around({ const: 'guest' })
		const any = around({})

		const send = (schema: any, role: string) =>
			status(schema, {
				guest: { v: { user: role } },
				any: { v: { user: 1 } }
			})

		for (const schema of [
			t.Object({ guest, any }),
			t.Object({ any, guest })
		]) {
			expect(await send(schema, 'guest')).toBe(200)
			expect(await send(schema, 'admin')).toBe(422)
		}
	})

	it('keeps what is written next to $ref', async () => {
		const next = (keywords: object) =>
			embedded({ $ref: '#/$defs/User', ...keywords, $defs: { User } })
		const v = { name: 'abc' }

		expect(await status(next({ required: ['role'] }), { v })).toBe(422)
		expect(await status(next({ type: 'string' }), { v })).toBe(422)
		expect(await status(next({ minProperties: 2 }), { v })).toBe(422)
		expect(
			await status(next({ not: { $ref: '#/$defs/User' } }), { v })
		).toBe(422)
		expect(
			await status(
				next({
					if: { $ref: '#/$defs/User' },
					then: { required: ['role'] }
				}),
				{ v }
			)
		).toBe(422)
		expect(
			await status(next({ additionalProperties: { type: 'number' } }), {
				v
			})
		).toBe(422)
		expect(
			await status(next({ unevaluatedProperties: false }), { v })
		).toBe(200)
		expect(
			await status(next({ unevaluatedProperties: false }), {
				v: { ...v, extra: 1 }
			})
		).toBe(422)
	})

	it('a property is only optional where it says so', async () => {
		const schema = t.Object({
			shipping: t.Optional(
				t.Object({ city: t.String() }, { $id: 'City' })
			),
			billing: t.Ref('City')
		})
		const city = { city: 'a' }

		expect(await status(schema, { billing: city })).toBe(200)
		expect(await status(schema, { shipping: city })).toBe(422)
	})

	it('still refuses a reference to nothing', async () => {
		const schema = embedded({ $ref: '#/$defs/Nope', $defs: { User } })

		expect(await status(schema, { v: { name: 'a' } })).toBe(422)
	})

	it('refuses undeclared fields without normalize', async () => {
		const schema = references['#/$defs'][0]
		const config = { normalize: false }

		expect(
			await status(schema, { v: { user: { name: 'a' } } }, config)
		).toBe(200)
		expect(await status(schema, { v: { user } }, config)).toBe(422)
	})

	it('keeps values that look like a reference', async () => {
		const link = { $ref: '#/$defs/User' }
		const schema = embedded(
			holding(link, {
				properties: {
					user: link,
					link: { type: 'object', default: link }
				},
				$defs: { User }
			})
		)
		const app = new Elysia().post('/', { body: schema }, ({ body }) => body)
		const response = await app.handle(json({ v: { user } }))

		expect(await response.json()).toEqual({
			v: { user: { name: '<a>' }, link }
		})
	})

	it('decodes and refines through a reference', async () => {
		const schema = t.Object(
			{ event: t.Ref('#/$defs/Event') },
			{
				$defs: {
					Event: t.Refine(
						t.Object({ at: t.Date() }),
						({ at }: any) => new Date(at).getFullYear() > 2000
					)
				}
			}
		) as any
		const app = new Elysia().post(
			'/',
			{ body: schema },
			({ body }: any) => body.event.at instanceof Date
		)
		const send = (at: string) => app.handle(json({ event: { at } }))

		expect(await (await send('2026-01-01T00:00:00.000Z')).text()).toBe(
			'true'
		)
		expect((await send('1999-01-01T00:00:00.000Z')).status).toBe(422)
	})

	// where it leads depends on the value, so nothing could clean it
	it.each(['$dynamicRef', '$recursiveRef'])(
		'refuses %s when the app starts',
		(key) => {
			const app = new Elysia().get(
				'/',
				{ response: embedded(holding({ [key]: '#' })) },
				() => ({}) as any
			)

			expect(() => app.compile()).toThrow(key)
		}
	)
})
