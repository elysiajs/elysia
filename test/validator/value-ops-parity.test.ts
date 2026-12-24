import { describe, expect, it } from 'bun:test'
import { Type } from 'typebox'
import * as TBCompile from 'typebox/compile'
import * as TBValue from 'typebox/value'

import { t } from '../../src'
import * as Ops from '../../src/type/value-ops'

describe('value-ops differential parity with typebox/value & typebox/compile', () => {
	describe('Check & Errors', () => {
		const schema = Type.Object({
			name: Type.String({ minLength: 2 }),
			age: Type.Integer({ minimum: 0 })
		})

		it('matches Check for 2-arg and 3-arg calls', () => {
			for (const value of [
				{ name: 'Ada', age: 36 },
				{ name: 'A', age: 36 },
				{ name: 'Ada', age: -1 },
				null,
				'bad'
			]) {
				expect(Ops.Check(schema, value)).toBe(
					TBValue.Check(schema, value)
				)
			}

			const ctx = { User: schema }
			const ref = Type.Ref('User')
			expect(Ops.Check(ctx, ref, { name: 'Ada', age: 36 })).toBe(
				TBValue.Check(ctx, ref, { name: 'Ada', age: 36 })
			)
			expect(Ops.Check(ctx, ref, { name: 'A', age: 36 })).toBe(
				TBValue.Check(ctx, ref, { name: 'A', age: 36 })
			)
		})

		it('returns flat array of localized validation errors matching TypeBox', () => {
			expect(Ops.Errors(schema, { name: 'Ada', age: 36 })).toEqual(
				TBValue.Errors(schema, { name: 'Ada', age: 36 })
			)
			expect(Ops.Errors(schema, { name: 'A', age: -5 })).toEqual(
				TBValue.Errors(schema, { name: 'A', age: -5 })
			)

			const ctx = { User: schema }
			const ref = Type.Ref('User')
			expect(Ops.Errors(ctx, ref, { name: 'A', age: 'x' })).toEqual(
				TBValue.Errors(ctx, ref, { name: 'A', age: 'x' })
			)
		})
	})

	describe('Clone', () => {
		it('deep clones objects, arrays, Map, Set, TypedArray, and non-enumerable schema markers', () => {
			const input = {
				a: [1, { b: 'two' }],
				m: new Map([['k', { v: 1 }]]),
				s: new Set([1, 2]),
				u: new Uint8Array([1, 2, 3])
			}
			const ours = Ops.Clone(input)
			const theirs = TBValue.Clone(input)

			expect(ours).toEqual(theirs)
			expect(ours).not.toBe(input)
			expect(ours.a).not.toBe(input.a)
			expect(ours.m).not.toBe(input.m)
			expect(ours.s).not.toBe(input.s)
			expect(ours.u).not.toBe(input.u)

			const s = Type.Optional(Type.String())
			const clonedSchema = Ops.Clone(s)
			expect((clonedSchema as any)['~kind']).toBe('String')
			expect((clonedSchema as any)['~optional']).toBe(true)
		})
	})

	describe('HasCodec', () => {
		const strToNum = Type.Codec(Type.String())
			.Decode((v) => Number(v))
			.Encode((v) => String(v))

		const cases: [string, any, Record<string, any>?][] = [
			['plain string', Type.String()],
			['direct codec', strToNum],
			['nested object codec', Type.Object({ x: Type.Object({ y: strToNum }) })],
			['plain object', Type.Object({ x: Type.String() })],
			['array codec', Type.Array(strToNum)],
			['tuple codec', Type.Tuple([Type.String(), strToNum])],
			['union codec', Type.Union([Type.Number(), strToNum])],
			['intersect codec', Type.Intersect([Type.Object({ a: Type.String() }), Type.Object({ b: strToNum })])],
			['record codec', Type.Record(Type.String(), strToNum)],
			['record plain', Type.Record(Type.String(), Type.Number())],
			[
				'cyclic without codec',
				Type.Cyclic(
					{ Node: Type.Object({ next: Type.Optional(Type.Ref('Node')) }) },
					'Node'
				)
			],
			[
				'cyclic with codec',
				Type.Cyclic(
					{
						Node: Type.Object({
							val: strToNum,
							next: Type.Optional(Type.Ref('Node'))
						})
					},
					'Node'
				)
			],
			['ref with codec in ctx', Type.Ref('A'), { A: strToNum }],
			['ref without codec in ctx', Type.Ref('A'), { A: Type.String() }]
		]

		for (const [name, schema, ctx] of cases) {
			it(name, () => {
				const ours = ctx
					? Ops.HasCodec(ctx, schema)
					: Ops.HasCodec(schema)
				const theirs = ctx
					? TBValue.HasCodec(ctx, schema)
					: TBValue.HasCodec(schema)
				expect(ours).toBe(theirs)
			})
		}
	})

	describe('Default', () => {
		it('handles static defaults, function defaults, and nested defaults', () => {
			let count = 0
			const fnSchema = Type.Object({
				id: Type.Number({ default: () => ++count }),
				tags: Type.Array(Type.String(), { default: ['a'] })
			})

			const first = Ops.Default(fnSchema, {}) as any
			const second = Ops.Default(fnSchema, {}) as any
			expect(first.id).toBe(1)
			expect(second.id).toBe(2)
			expect(first.tags).toEqual(['a'])
			first.tags.push('mut')
			expect(second.tags).toEqual(['a'])

			const nested = Type.Object(
				{
					inner: Type.Object(
						{ x: Type.Number({ default: 7 }) },
						{ default: {} }
					)
				},
				{ default: {} }
			)
			expect(Ops.Default(nested, undefined)).toEqual(
				TBValue.Default(nested, undefined)
			)
		})

		it('matches optional, required-without-default, and explicit undefined default', () => {
			const schema = Type.Object({
				optNoDef: Type.Optional(Type.String()),
				optUndefDef: Type.Optional(
					Type.String({ default: undefined })
				),
				reqNoDef: Type.String(),
				reqUndefDef: Type.String({ default: undefined }),
				optWithDef: Type.Optional(Type.String({ default: 'ok' }))
			})

			const ours = Ops.Default(schema, {}) as any
			const theirs = TBValue.Default(schema, {}) as any
			expect(ours).toEqual(theirs)
			expect(Object.keys(ours).sort()).toEqual(Object.keys(theirs).sort())
		})

		// TypeBox reads an inherited `toString` as a value the client sent, so
		// the default is skipped and a valid body fails validation
		it('differs from TypeBox on a key Object.prototype also has', () => {
			const schema = Type.Object({
				toString: Type.Any({ default: 'def' }),
				normal: Type.String({ default: 'hi' })
			})

			for (const value of [{}, Object.create(null)])
				expect({ ...Ops.Default(schema, value) }).toEqual({
					toString: 'def',
					normal: 'hi'
				} as any)

			const nullProto = Object.create(null)
			expect(Ops.Default(schema, Object.create(null))).toEqual(
				TBValue.Default(schema, nullProto)
			)
		})

		it('reads a getter of a class instance as its value, like TypeBox', () => {
			class User {
				get name() {
					return 'saltyaom'
				}
			}
			const schema = Type.Object({ name: Type.String({ default: 'x' }) })

			// written back through a getter: both refuse alike
			expect(() => Ops.Default(schema, new User())).toThrow()
			expect(() => TBValue.Default(schema, new User())).toThrow()
		})

		it('handles tuples, arrays, records, additionalProperties, unions, cyclic/$ref, and allOf', () => {
			const tuple = Type.Tuple([
				Type.String({ default: 'a' }),
				Type.Number({ default: 2 })
			])
			expect(Ops.Default(tuple, [])).toEqual(TBValue.Default(tuple, []))
			expect(Ops.Default(tuple, ['x', undefined, 'extra'])).toEqual(
				TBValue.Default(tuple, ['x', undefined, 'extra'])
			)

			const union = Type.Union([
				Type.Object({ kind: Type.Literal('a'), v: Type.Number({ default: 1 }) }),
				Type.Object({ kind: Type.Literal('b'), v: Type.String({ default: 'z' }) })
			])
			expect(Ops.Default(union, { kind: 'b' })).toEqual(
				TBValue.Default(union, { kind: 'b' })
			)

			const rec = Type.Record(
				Type.String(),
				Type.Number({ default: 5 })
			)
			expect(Ops.Default(rec, { a: undefined, b: 2 })).toEqual(
				TBValue.Default(rec, { a: undefined, b: 2 })
			)

			const addProps = Type.Object(
				{ a: Type.String({ default: 'x' }) },
				{ additionalProperties: Type.Number({ default: 9 }) }
			)
			expect(Ops.Default(addProps, { extra: undefined })).toEqual(
				TBValue.Default(addProps, { extra: undefined })
			)

			const cyclic = Type.Cyclic(
				{
					Node: Type.Object({
						n: Type.Number({ default: 1 }),
						child: Type.Optional(Type.Ref('Node'))
					})
				},
				'Node'
			)
			expect(Ops.Default(cyclic, { child: {} })).toEqual(
				TBValue.Default(cyclic, { child: {} })
			)

			const inter = Type.Intersect([
				Type.Object({ a: Type.String({ default: 'A' }) }),
				Type.Object({ b: Type.Number({ default: 2 }) })
			])
			expect(Ops.Default(inter, {})).toEqual(TBValue.Default(inter, {}))

			// Distributive intersect: Intersect([Union, Object])
			const dist = Type.Intersect([
				Type.Union([
					Type.Object({ tag: Type.Literal('x'), x: Type.Number({ default: 10 }) }),
					Type.Object({ tag: Type.Literal('y'), y: Type.String({ default: 'Y' }) })
				]),
				Type.Object({ shared: Type.Boolean({ default: true }) })
			])
			expect(Ops.Default(dist, { tag: 'y' })).toEqual(
				TBValue.Default(dist, { tag: 'y' })
			)
		})
	})

	describe('Clean', () => {
		// TypeBox deletes in place. A response is the handler's own object, so
		// ours leaves it alone and only the result has to match
		it('strips unknown properties without writing to the value', () => {
			const schema = Type.Object({
				a: Type.String(),
				list: Type.Array(Type.Object({ b: Type.String() })),
				pair: Type.Tuple([Type.Object({ c: Type.String() })])
			})
			const make = () => ({
				a: 'ok',
				list: [{ b: 'b', extra: 1 }],
				pair: [{ c: 'c', extra: 1 }, 'extra'],
				extra: 123
			})
			const input = make()

			expect(Ops.Clean(schema, input)).toEqual(
				TBValue.Clean(schema, make())
			)
			expect(input).toEqual(make())
		})

		it('handles additionalProperties: true and additionalProperties: TSchema', () => {
			const open = Type.Object(
				{ a: Type.String() },
				{ additionalProperties: true }
			)
			expect(Ops.Clean(open, { a: '1', b: 2 })).toEqual(
				TBValue.Clean(open, { a: '1', b: 2 })
			)

			const typedAp = Type.Object(
				{ a: Type.String() },
				{
					additionalProperties: Type.Object({
						keep: Type.Number()
					})
				}
			)
			const val = { a: '1', good: { keep: 1, drop: 'no' } }
			expect(Ops.Clean(typedAp, structuredClone(val))).toEqual(
				TBValue.Clean(typedAp, structuredClone(val))
			)
		})

		// a request with a wrong entry is refused, not served without it
		it('differs from TypeBox on a value that does not fit `additionalProperties`', () => {
			const map = Type.Object(
				{},
				{ additionalProperties: Type.Object({ keep: Type.Number() }) }
			)
			const value = { bad: 'not-object' }

			expect(TBValue.Clean(map, { ...value })).toEqual({})
			expect(Ops.Clean(map, value)).toEqual(value)
		})

		it('handles patternProperties (Record), Tuple excess slicing, Union, Cyclic, and allOf with unevaluatedProperties', () => {
			const rec = Type.Record(
				Type.String({ pattern: '^x_' }),
				Type.Object({ n: Type.Number() })
			)
			const recVal = { x_1: { n: 1, drop: true }, other: { n: 2 } }
			expect(Ops.Clean(rec, structuredClone(recVal))).toEqual(
				TBValue.Clean(rec, structuredClone(recVal))
			)

			const tup = Type.Tuple([
				Type.Object({ a: Type.Number() }),
				Type.String()
			])
			const tupVal = [{ a: 1, drop: 2 }, 'hi', 'excess']
			expect(Ops.Clean(tup, structuredClone(tupVal))).toEqual(
				TBValue.Clean(tup, structuredClone(tupVal))
			)

			const union = Type.Union([
				Type.Object({ k: Type.Literal('a'), a: Type.Number() }),
				Type.Object({ k: Type.Literal('b'), b: Type.String() })
			])
			const uVal = { k: 'b', b: 'ok', a: 1, extra: true }
			expect(Ops.Clean(union, structuredClone(uVal))).toEqual(
				TBValue.Clean(union, structuredClone(uVal))
			)

			const inter = Type.Intersect(
				[
					Type.Object({ a: Type.String() }),
					Type.Object({ b: Type.Number() })
				],
				{ unevaluatedProperties: false }
			)
			expect(
				Ops.Clean(inter, { a: '1', b: 2, c: 3 })
			).toEqual(TBValue.Clean(inter, { a: '1', b: 2, c: 3 }))

			const interOpen = Type.Intersect(
				[
					Type.Object({ a: Type.String() }),
					Type.Object({ b: Type.Number() })
				],
				{ unevaluatedProperties: true }
			)
			expect(
				Ops.Clean(interOpen, { a: '1', b: 2, c: 3 })
			).toEqual(TBValue.Clean(interOpen, { a: '1', b: 2, c: 3 }))

			// Ref inside allOf
			const ctx = {
				A: Type.Object({ a: Type.String() }),
				B: Type.Object({ b: Type.Number() })
			}
			const refInter = Type.Intersect([Type.Ref('A'), Type.Ref('B')])
			expect(
				Ops.Clean(ctx, refInter, { a: '1', b: 2, c: 3 })
			).toEqual(TBValue.Clean(ctx, refInter, { a: '1', b: 2, c: 3 }))

			// Member with additionalProperties: false inside 1-member and multi-member Intersect
			const closedMemberMulti = Type.Intersect([
				Type.Object({ a: Type.String() }, { additionalProperties: false }),
				Type.Object({ b: Type.Number() })
			])
			expect(
				Ops.Clean(closedMemberMulti, { a: '1', b: 2, extra: 3 })
			).toEqual(
				TBValue.Clean(closedMemberMulti, { a: '1', b: 2, extra: 3 })
			)
			expect(
				Ops.Convert(closedMemberMulti, { a: 1, b: '2' })
			).toEqual(TBValue.Convert(closedMemberMulti, { a: 1, b: '2' }))
			expect(Ops.Create(closedMemberMulti)).toEqual(
				TBValue.Create(closedMemberMulti)
			)

			const closedMemberMultiOpen = Type.Intersect(
				[
					Type.Object(
						{ a: Type.String() },
						{ additionalProperties: false }
					),
					Type.Object({ b: Type.Number() })
				],
				{ unevaluatedProperties: true }
			)
			expect(
				Ops.Clean(closedMemberMultiOpen, { a: '1', b: 2, extra: 3 })
			).toEqual(
				TBValue.Clean(closedMemberMultiOpen, { a: '1', b: 2, extra: 3 })
			)

			const closedMemberSingle = Type.Intersect([
				Type.Object({ a: Type.String() }, { additionalProperties: false })
			])
			expect(
				Ops.Clean(closedMemberSingle, { a: '1', extra: 3 })
			).toEqual(TBValue.Clean(closedMemberSingle, { a: '1', extra: 3 }))

			const closedMemberSingleOpen = Type.Intersect(
				[
					Type.Object(
						{ a: Type.String() },
						{ additionalProperties: false }
					)
				],
				{ unevaluatedProperties: true }
			)
			expect(
				Ops.Clean(closedMemberSingleOpen, { a: '1', extra: 3 })
			).toEqual(
				TBValue.Clean(closedMemberSingleOpen, { a: '1', extra: 3 })
			)

			const closedMemberDefaults = Type.Intersect([
				Type.Object(
					{ a: Type.String({ default: 'A' }) },
					{ additionalProperties: false }
				),
				Type.Object({ b: Type.Number({ default: 2 }) })
			])
			expect(Ops.Default(closedMemberDefaults, {})).toEqual(
				TBValue.Default(closedMemberDefaults, {})
			)
		})

		it('cleans one value by the `$defs` around it', () => {
			const box = Type.Union([Type.Ref('Item'), Type.Null()])
			const scoped = (key: string) => ({
				$defs: {
					Box: box,
					Item: Type.Object({ [key]: Type.String() })
				},
				$ref: 'Box'
			})
			const both = Type.Object({
				left: Type.Unsafe(scoped('left')),
				right: Type.Unsafe(scoped('right'))
			})
			const shared = { left: 'L', right: 'R' }

			expect(Ops.Clean(both, { left: shared, right: shared })).toEqual({
				left: { left: 'L' },
				right: { right: 'R' }
			})
		})
	})

	describe('Create', () => {
		it('matches TypeBox Create across primitives, defaults, objects, arrays, tuples, unions, intersects, cyclic', () => {
			const schemas = [
				Type.String(),
				Type.String({ minLength: 4 }),
				Type.String({ default: 'hi' }),
				Type.Number(),
				Type.Number({ minimum: 5 }),
				Type.Number({ exclusiveMinimum: 5 }),
				Type.Integer({ minimum: 3 }),
				Type.Integer({ minimum: 10n as any }),
				Type.BigInt({ minimum: 2n }),
				Type.Boolean(),
				Type.Null(),
				Type.Undefined(),
				Type.Literal('abc'),
				Type.Enum(['x', 'y']),
				t.UnionEnum(['a', 'b']),
				Type.Object({
					req: Type.String(),
					opt: Type.Optional(Type.Number())
				}),
				Type.Array(Type.Number(), { minItems: 2 }),
				Type.Tuple([Type.String(), Type.Boolean()]),
				Type.Record(Type.String(), Type.Number()),
				Type.Union([Type.Literal('first'), Type.Number()]),
				Type.Intersect([
					Type.Object({ a: Type.String() }),
					Type.Object({ b: Type.Number() })
				]),
				Type.Unsafe({ custom: true })
			]

			for (const s of schemas) {
				expect(Ops.Create(s)).toEqual(TBValue.Create(s))
			}

			// function default receives schema
			let received: unknown
			const fnDef = Type.String({
				default: (s: unknown) => {
					received = s
					return 'from-fn'
				}
			})
			expect(Ops.Create(fnDef)).toBe('from-fn')
			expect(received).toBe(fnDef)
		})

		it('throws on uncreatable schemas just like TypeBox', () => {
			const failing = [
				Type.String({ pattern: '^[a-z]+$' }),
				Type.String({ format: 'email' }),
				Type.Array(Type.String(), { uniqueItems: true }),
				Type.Record(Type.String(), Type.String(), { minProperties: 1 }),
				Type.Union([]),
				Type.Never(),
				Type.Ref('Missing')
			]
			for (const s of failing) {
				expect(() => TBValue.Create(s)).toThrow()
				expect(() => Ops.Create(s)).toThrow()
			}
		})
	})

	describe('Decode / DecodeUnsafe / Encode / EncodeUnsafe', () => {
		it('executes DecodeUnsafe bottom-up and EncodeUnsafe top-down (object & $ref)', () => {
			const order: string[] = []
			const leaf = Type.Codec(Type.String())
				.Decode((v) => {
					order.push('leaf:decode')
					return v + ':d'
				})
				.Encode((v) => {
					order.push('leaf:encode')
					return v.replace(/:d$/, '')
				})
			const parent = Type.Codec(Type.Object({ leaf }))
				.Decode((v) => {
					order.push('parent:decode')
					return v
				})
				.Encode((v) => {
					order.push('parent:encode')
					return v
				})

			const tbOrder: string[] = []
			const tbLeaf = Type.Codec(Type.String())
				.Decode((v) => {
					tbOrder.push('leaf:decode')
					return v + ':d'
				})
				.Encode((v) => {
					tbOrder.push('leaf:encode')
					return v.replace(/:d$/, '')
				})
			const tbParent = Type.Codec(Type.Object({ leaf: tbLeaf }))
				.Decode((v) => {
					tbOrder.push('parent:decode')
					return v
				})
				.Encode((v) => {
					tbOrder.push('parent:encode')
					return v
				})

			expect(Ops.DecodeUnsafe({}, parent, { leaf: 'x' })).toEqual(
				TBValue.DecodeUnsafe({}, tbParent, { leaf: 'x' })
			)
			expect(order).toEqual(tbOrder)
			expect(order).toEqual(['leaf:decode', 'parent:decode'])

			order.length = 0
			tbOrder.length = 0
			expect(Ops.EncodeUnsafe({}, parent, { leaf: 'x:d' })).toEqual(
				TBValue.EncodeUnsafe({}, tbParent, { leaf: 'x:d' })
			)
			expect(order).toEqual(tbOrder)
			expect(order).toEqual(['parent:encode', 'leaf:encode'])

			// $ref order: Decode resolves target first then ref codec; Encode runs ref codec first then target
			order.length = 0
			tbOrder.length = 0
			const refSchema = Type.Codec(Type.Ref('Leaf'))
				.Decode((v) => {
					order.push('ref:decode')
					return v + ':r'
				})
				.Encode((v: any) => {
					order.push('ref:encode')
					return v.replace(/:r$/, '')
				})
			const tbRefSchema = Type.Codec(Type.Ref('Leaf'))
				.Decode((v) => {
					tbOrder.push('ref:decode')
					return v + ':r'
				})
				.Encode((v: any) => {
					tbOrder.push('ref:encode')
					return v.replace(/:r$/, '')
				})

			expect(Ops.DecodeUnsafe({ Leaf: leaf }, refSchema, 'a')).toBe(
				TBValue.DecodeUnsafe({ Leaf: tbLeaf }, tbRefSchema, 'a')
			)
			expect(order).toEqual(tbOrder)
			expect(order).toEqual(['leaf:decode', 'ref:decode'])

			order.length = 0
			tbOrder.length = 0
			expect(Ops.EncodeUnsafe({ Leaf: leaf }, refSchema, 'a:d:r')).toBe(
				TBValue.EncodeUnsafe({ Leaf: tbLeaf }, tbRefSchema, 'a:d:r')
			)
			expect(order).toEqual(tbOrder)
			expect(order).toEqual(['ref:encode', 'leaf:encode'])
		})

		it('skips non-present and optional-undefined keys', () => {
			let calls = 0
			const c = Type.Codec(Type.String())
				.Decode((v) => {
					calls++
					return v.toUpperCase()
				})
				.Encode((v) => {
					calls++
					return v.toLowerCase()
				})
			const schema = Type.Object({
				a: Type.Optional(c),
				b: Type.Optional(c)
			})

			expect(Ops.DecodeUnsafe({}, schema, { a: undefined })).toEqual({
				a: undefined
			})
			expect(calls).toBe(0)

			expect(Ops.EncodeUnsafe({}, schema, { a: undefined })).toEqual({
				a: undefined
			})
			expect(calls).toBe(0)
		})

		it('handles allOf (including t.Form), unions, cyclic, and full Decode/Encode pipelines with Convert & invalid throw', () => {
			const dateCodec = Type.Codec(Type.String())
				.Decode((s) => new Date(s))
				.Encode((d: Date) => d.toISOString())

			const interSchema = Type.Intersect([
				Type.Object({ when: dateCodec }),
				Type.Object({ count: Type.Number() })
			])
			const iso = '2026-01-02T03:04:05.000Z'
			const decoded = Ops.Decode(interSchema, {
				when: iso,
				count: '42',
				extra: 'strip'
			})
			const tbDecoded = TBValue.Decode(interSchema, {
				when: iso,
				count: '42',
				extra: 'strip'
			})
			expect(decoded).toEqual(tbDecoded)
			expect((decoded as any).when).toBeInstanceOf(Date)
			expect((decoded as any).count).toBe(42)

			const encoded = Ops.Encode(interSchema, decoded)
			const tbEncoded = TBValue.Encode(interSchema, tbDecoded)
			expect(encoded).toEqual(tbEncoded)
			expect(encoded).toEqual({ when: iso, count: 42 })

			// t.Form (`allOf` with BaseForm + Object) through DecodeUnsafe
			const formSchema = t.Form({
				when: dateCodec,
				count: Type.Number()
			})
			const formDecoded = Ops.DecodeUnsafe({}, formSchema, {
				when: iso,
				count: 42
			})
			const tbFormDecoded = TBValue.DecodeUnsafe({}, formSchema, {
				when: iso,
				count: 42
			})
			expect(formDecoded).toEqual(tbFormDecoded)
			expect((formDecoded as any).when).toBeInstanceOf(Date)

			// Union encode picks first Check-passing variant
			const unionCodec = Type.Union([
				Type.Codec(Type.String())
					.Decode((s) => ({ kind: 's', s }))
					.Encode((v: any) => (v?.kind === 's' ? v.s : v)),
				Type.Codec(Type.Number())
					.Decode((n) => ({ kind: 'n', n }))
					.Encode((v: any) => (v?.kind === 'n' ? v.n : v))
			])
			expect(Ops.EncodeUnsafe({}, unionCodec, { kind: 'n', n: 9 })).toBe(
				TBValue.EncodeUnsafe({}, unionCodec, { kind: 'n', n: 9 })
			)

			// Cyclic codec
			const cyclic = Type.Cyclic(
				{
					Node: Type.Object({
						d: dateCodec,
						next: Type.Optional(Type.Ref('Node'))
					})
				},
				'Node'
			)
			const cycIn = { d: iso, next: { d: iso } }
			expect(Ops.Decode(cyclic, cycIn)).toEqual(
				TBValue.Decode(cyclic, cycIn)
			)
			expect(
				Ops.Encode(cyclic, Ops.Decode(cyclic, cycIn))
			).toEqual(TBValue.Encode(cyclic, TBValue.Decode(cyclic, cycIn)))

			// Invalid input throws on Decode and Encode without mutating caller input
			const strict = Type.Object({ n: Type.Number({ minimum: 10 }) })
			const bad = { n: 'not-a-number', extra: 1 }
			const badSnap = structuredClone(bad)
			expect(() => Ops.Decode(strict, bad)).toThrow()
			expect(bad).toEqual(badSnap)
			expect(() => Ops.Encode(strict, { n: 2 })).toThrow()
		})
	})

	describe('Compile', () => {
		it('matches typebox/compile Validator surface and exposes evaluateResult/buildResult', () => {
			const dateCodec = Type.Codec(Type.String())
				.Decode((s) => new Date(s))
				.Encode((d: Date) => d.toISOString())
			const schema = Type.Object({
				name: Type.String({ default: 'anon' }),
				at: dateCodec
			})

			const ours = Ops.Compile(schema) as any
			const theirs = TBCompile.Compile(schema) as any

			expect('evaluateResult' in ours).toBe(true)
			expect('buildResult' in ours).toBe(true)
			expect(ours.schema).toBe(schema)
			expect(ours.context).toEqual({})
			expect(ours.Type()).toBe(theirs.Type())
			expect(ours.Context()).toEqual(theirs.Context())
			expect(ours.IsAccelerated()).toBe(theirs.IsAccelerated())

			const iso = '2026-05-06T00:00:00.000Z'
			expect(ours.Check({ name: 'a', at: iso })).toBe(
				theirs.Check({ name: 'a', at: iso })
			)
			expect(ours.Check({ name: 1, at: iso })).toBe(
				theirs.Check({ name: 1, at: iso })
			)
			expect(ours.Errors({ name: 'a', at: iso })).toEqual([])
			expect(ours.Errors({ name: 1, at: 2 })).toEqual(
				theirs.Errors({ name: 1, at: 2 })
			)
			expect(ours.Default({ at: iso })).toEqual(
				theirs.Default({ at: iso })
			)
			expect(ours.Clean({ name: 'a', at: iso, x: 1 })).toEqual(
				theirs.Clean({ name: 'a', at: iso, x: 1 })
			)
			expect(ours.Decode({ at: iso, x: 1 })).toEqual(
				theirs.Decode({ at: iso, x: 1 })
			)
			expect(ours.Encode({ name: 'a', at: new Date(iso) })).toEqual(
				theirs.Encode({ name: 'a', at: new Date(iso) })
			)

			// 2-arg Compile(ctx, ref)
			const ctx = { Item: Type.Object({ id: Type.Integer() }) }
			const ref = Type.Ref('Item')
			const oursRef = Ops.Compile(ctx, ref)
			const theirsRef = TBCompile.Compile(ctx, ref)
			expect(oursRef.Check({ id: 1 })).toBe(theirsRef.Check({ id: 1 }))
			expect(oursRef.Errors({ id: 'bad' })).toEqual(
				theirsRef.Errors({ id: 'bad' })
			)
		})
	})

	describe('Object.prototype key isolation', () => {
		it('does not treat Object.prototype keys as declared properties in Convert with additionalProperties', () => {
			const schema = Type.Object(
				{ name: Type.String() },
				{ additionalProperties: Type.Number() }
			)

			const ours = Ops.Convert(schema, {
				name: 'ok',
				toString: '42',
				valueOf: '7'
			})
			const theirs = TBValue.Convert(schema, {
				name: 'ok',
				toString: '42',
				valueOf: '7'
			})
			expect(ours).toEqual(theirs)
			expect((ours as any).toString).toBe(42)
			expect((ours as any).valueOf).toBe(7)
		})

		it('handles toString and __proto__ properties in Intersect without prototype leak', () => {
			const schema = Type.Intersect([
				Type.Object({ a: Type.String() }),
				Type.Object({ toString: Type.Number() })
			])

			expect(Ops.Convert(schema, { a: 1, toString: '9' })).toEqual({
				a: '1',
				toString: 9
			})
			expect(
				Ops.Clean(schema, { a: 'x', toString: 9, extra: 1 })
			).toEqual({
				a: 'x',
				toString: 9
			})

			const protoProps: Record<string, any> = {}
			Object.defineProperty(protoProps, '__proto__', {
				value: Type.Number(),
				enumerable: true,
				writable: true,
				configurable: true
			})
			const protoIntersect = Type.Intersect([
				Type.Object({ a: Type.String() }),
				Type.Object(protoProps)
			])
			const input: Record<string, any> = { a: 'ok' }
			Object.defineProperty(input, '__proto__', {
				value: '12',
				enumerable: true,
				writable: true,
				configurable: true
			})
			const converted = Ops.Convert(protoIntersect, input) as Record<
				string,
				any
			>
			expect(Object.hasOwn(converted, '__proto__')).toBe(true)
			expect(converted['__proto__']).toBe(12)
		})

		it('treats unresolved $ref matching Object.prototype keys as unresolved in Create', () => {
			const ref = Type.Ref('toString')
			expect(() => Ops.Create(ref)).toThrow(/Unresolved Ref/)
		})
	})
})
