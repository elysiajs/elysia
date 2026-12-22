import { Decode, Refine, mutableTypes } from './typebox-type'

import { ELYSIA_TYPES } from './constants'
import { nullObject, evictOldestHalf } from '../utils'
import { cloneNode, coerceLeafCache, pureRefine } from './shared'

import { Numeric } from './elysia/numeric'
import { BooleanString } from './elysia/boolean-string'
import { IntegerString } from './elysia/integer-string'
import { ObjectType } from './elysia/object'
import { ArrayType } from './elysia/array'
import { StringType } from './elysia/string'
import { Union } from './elysia/union'
import { elyType, getMeta } from './elysia/utils'

export function carryRefine(original: any, leaf: any) {
	const refine = original?.['~refine']
	if (!refine) return leaf

	const [value, str] = leaf.anyOf
	const decoded = (input: unknown) =>
		typeof input === 'string' &&
		value.const !== input &&
		!value.enum?.includes(input)
			? str['~codec'].decode(input)
			: input

	const own: any[] = leaf['~refine'] ?? []
	// a coerced number's range, the only refine a leaf carries
	const range = own[0]

	return Object.defineProperty(cloneNode(leaf, leaf), '~refine', {
		value: [
			// the leaf's own range check stays; copied, as the leaf is shared
			// and a validator wraps the checks of an impure refine group
			...own.map((r) => ({ ...r })),
			...refine.map((r: any) => ({
				...r,
				// a validator may run every check of the group, but as in a
				// body schema, a user refine never sees a value out of range
				check: (v: unknown) =>
					(range && !range.check(v)) || r.check(decoded(v)),
				error: (v: unknown) => r.error(decoded(v))
			}))
		]
	})
}

export function carryCodec(original: any, leaf: any) {
	const codec = original?.['~codec']
	if (!codec) return leaf

	const withDecode = (branch: any, decode: (value: any) => unknown) =>
		Object.defineProperty(cloneNode(branch, branch), '~codec', {
			value: { decode, encode: codec.encode }
		})

	const [value, string] = leaf.anyOf
	const out = cloneNode(leaf, leaf)
	out.anyOf = [
		// t.Literal / t.Enum: the value branch is the codec node itself
		value['~codec'] ? value : withDecode(value, codec.decode),
		withDecode(string, (input) =>
			codec.decode(string['~codec'].decode(input))
		)
	]

	return out
}

export const acceptsEmpty = (n: any) =>
	(n.type === 'string' &&
		n.minLength === undefined &&
		n.pattern === undefined &&
		n.format === undefined &&
		n.const === undefined &&
		n.enum === undefined &&
		!n['~refine'] &&
		!n['~codec']) ||
	n.const === '' ||
	!!n.enum?.includes('') ||
	!!n.anyOf?.some(acceptsEmpty)

// t.MaybeEmpty in a string slot (query, headers, params, form): `?m=` is the
// empty value, decoded to `undefined` like an absent key
let emptyString: any
export const emptyAsUndefined = () =>
	(emptyString ??= Object.freeze(
		pureRefine(
			Decode(
				Refine(
					StringType(),
					(value) => value === '',
					() => 'must be empty'
				),
				() => undefined
			)
		)
	))

// a number/boolean t.Literal / t.Enum / t.UnionEnum in a string slot: the
// node itself, or its string form decoded back to the value
export function constString(original: any) {
	// registered for Literal / Enum / UnionEnum only: one of the two is set
	const isConst = 'const' in original
	const map = new Map<string, unknown>()
	for (const v of isConst ? [original.const] : original.enum)
		if (typeof v === 'number' || typeof v === 'boolean') map.set(v + '', v)

	if (!map.size) return null

	return elyType(
		ELYSIA_TYPES.ConstString,
		Union([
			original,
			pureRefine(
				Decode(
					Refine(
						StringType(),
						(v) => map.has(v),
						() =>
							isConst
								? 'must be equal to constant'
								: 'must be equal to one of the allowed values'
					),
					(v) => map.get(v)
				)
			)
		])
	)
}

export function getCoerceLeafCtor(
	ely: number
): ((options?: any) => any) | undefined {
	switch (ely) {
		case ELYSIA_TYPES.Numeric:
			return Numeric
		case ELYSIA_TYPES.Integer:
			return IntegerString
		case ELYSIA_TYPES.BooleanString:
			return BooleanString
		// from the captured `const` / `enum`
		case ELYSIA_TYPES.ConstString:
			return constString
	}
}

export interface CoerceLeaf {
	// `~elyTyp` of the primitive coercion
	e: number
	// constraints bag passed to the leaf constructor (own-enumerable, minus
	// `type` and cookie `config`: the signing secrets never enter the plan)
	c?: Record<string, unknown>
	// `~optional` marker to re-attach (coercion preserves it; the shared leaf can't)
	o?: unknown
}

export interface CoerceObjStr {
	// `~elyTyp`: ObjectString or ArrayString
	os: number
	// `~optional` marker to re-attach (symmetric with CoerceLeaf.o)
	o?: unknown
}

export interface CoerceUnion {
	// anyof per coercion (index → leaf / objstr / union / nested plan)
	u: (CoerceNode | null)[]
	// t.MaybeEmpty in a string slot: append `emptyAsUndefined` (not `e`, a
	// leaf's key)
	em?: 1
}

export type CoerceNode = CoerceLeaf | CoerceObjStr | CoerceUnion | CoercePlan

export interface CoercePlan {
	// per-property coercion (key → leaf / objstr / union / nested plan)
	p?: Record<string, CoerceNode>
	// single-schema array items coercion
	i?: CoerceNode
}

export const isCoerceLeaf = (x: CoerceNode): x is CoerceLeaf =>
	typeof (x as CoerceLeaf).e === 'number'

export const isCoerceObjStr = (x: CoerceNode): x is CoerceObjStr =>
	typeof (x as CoerceObjStr).os === 'number'

export const isCoerceUnion = (x: CoerceNode): x is CoerceUnion =>
	Array.isArray((x as CoerceUnion).u)

/** Rebuilds an ObjectString/ArrayString coercion site (see `coerce.ts`). */
export type RebuildObjStr = (original: any, site: CoerceObjStr) => any

const icPlaceholder = () => {
	throw new Error(
		'[elysia] ObjectString/ArrayString shape placeholder was not' +
			' reconstructed. missing inner-codec (ic) entry'
	)
}

// Shape twin of `coerce.ts` `rebuildObjStr`
// fresh nodes per rebuild, never cached: `reconstructInnerCodecs` mutates them in place
const rebuildObjStrShape: RebuildObjStr = (original, site) => {
	const { type, ...rest } = original
	const isObject = site.os === ELYSIA_TYPES.ObjectString

	let inner, meta
	if (isObject) {
		const [{ properties, ...constraints }, m] = getMeta(rest)
		inner = ObjectType(rest.properties ?? nullObject(), constraints)
		meta = m
	} else {
		const [constraints, m] = getMeta(rest)
		inner = ArrayType(rest.items ?? nullObject(), constraints)
		meta = m
	}

	// as coerce.ts `keepHidden`: the refine lives on the inner node
	if (original['~refine'])
		Object.defineProperty(inner, '~refine', { value: original['~refine'] })

	const node = elyType(
		isObject ? ELYSIA_TYPES.ObjectString : ELYSIA_TYPES.ArrayString,
		Union(
			[
				inner,
				mutableTypes(() =>
					Decode(
						Refine(StringType(), icPlaceholder, () =>
							isObject ? 'must be an object' : 'must be an array'
						),
						// one per node, the build gave each site its own `decode`
						() => icPlaceholder()
					)
				)
			],
			meta
		)
	)

	if ('o' in site)
		return Object.defineProperty(node, '~optional', {
			value: site.o,
			enumerable: false
		})

	return node
}

function buildCoerceNode<T>(
	original: T,
	node: CoerceNode,
	seen: Set<string>,
	objStr: RebuildObjStr,
	memo: WeakMap<object, any>
): T {
	let out = memo.get(original as any)
	if (!out) {
		out = rebuildCoerceNode(original, node, seen, objStr, memo)
		if (original) memo.set(original, out)
	}

	return out
}

function rebuildCoerceNode<T>(
	original: T,
	node: CoerceNode,
	seen: Set<string>,
	objStr: RebuildObjStr,
	memo: WeakMap<object, any>
): T {
	if (isCoerceLeaf(node)) {
		const key = node.e + (node.c ? JSON.stringify(node.c) : '')

		// cookie `config` and a function `error` are never in the plan: read
		// from the live node, and built per use as the key can't tell two apart
		let bag = node.c
		if (
			original &&
			Object.prototype.propertyIsEnumerable.call(original, 'config')
		)
			bag = { ...bag, config: (original as any).config }

		const error = (original as any)?.error
		if (typeof error === 'function') bag = { ...bag, error }

		const ctor = getCoerceLeafCtor(node.e)!
		let leaf: any
		if (bag !== node.c || seen.has(key)) leaf = ctor(bag)
		else {
			seen.add(key)
			leaf = coerceLeafCache.get(key)
			if (leaf === undefined) {
				leaf = ctor(node.c)

				if (coerceLeafCache.size >= COERCE_LEAF_CACHE_LIMIT)
					evictOldestHalf(coerceLeafCache)

				coerceLeafCache.set(key, leaf)
			} else if (coerceLeafCache.size >= COERCE_LEAF_CACHE_LIMIT) {
				coerceLeafCache.delete(key)
				coerceLeafCache.set(key, leaf)
			}
		}

		// per use, the cached leaf is shared
		leaf = carryCodec(original, carryRefine(original, leaf))

		// per-use `~optional` wrapper (don't mutate the shared frozen leaf)
		if ('o' in node)
			return Object.defineProperty(Object.create(leaf), '~optional', {
				value: node.o,
				enumerable: false
			})

		return leaf
	}

	if (isCoerceObjStr(node)) return objStr(original, node)
	if (isCoerceUnion(node))
		return rebuildUnion(original, node, seen, objStr, memo)

	return buildCoercedFromPlan(original, node, seen, objStr, memo)
}

// clone `original` preserving prototype + non-enumerable markers
// (`~kind`, `~optional`, `~elyTyp`, ...)
function cloneSchemaNode(original: any) {
	const out = Object.create(Object.getPrototypeOf(original))

	for (const k in original) out[k] = original[k]

	for (const s of Object.getOwnPropertyNames(original)) {
		const d = Object.getOwnPropertyDescriptor(original, s)!
		if (!d.enumerable) Object.defineProperty(out, s, d)
	}

	return out
}

function rebuildUnion(
	original: any,
	site: CoerceUnion,
	seen: Set<string>,
	objStr: RebuildObjStr,
	memo: WeakMap<object, any>
) {
	const out = cloneSchemaNode(original)

	out.anyOf = (original.anyOf as any[]).map((branch, i) =>
		site.u[i]
			? buildCoerceNode(branch, site.u[i]!, seen, objStr, memo)
			: branch
	)
	if (site.em) out.anyOf.push(emptyAsUndefined())

	return out
}

/** @internal */
export const COERCE_LEAF_CACHE_LIMIT = 1024

export function buildCoercedFromPlan(
	original: any,
	plan: CoerceNode,
	seen: Set<string> = new Set(),
	objStr: RebuildObjStr = rebuildObjStrShape,
	memo: WeakMap<object, any> = new WeakMap()
) {
	if (isCoerceLeaf(plan) || isCoerceObjStr(plan) || isCoerceUnion(plan))
		return buildCoerceNode(original, plan, seen, objStr, memo)

	const out = cloneSchemaNode(original)

	if (plan.p) {
		const props: Record<string, unknown> = { ...original.properties }
		for (const k in plan.p)
			props[k] = buildCoerceNode(
				original.properties[k],
				plan.p[k]!,
				seen,
				objStr,
				memo
			)
		out.properties = props
	}

	if (plan.i)
		out.items = buildCoerceNode(original.items, plan.i, seen, objStr, memo)

	return out
}

export { clearCoerceLeafCache } from './shared'
