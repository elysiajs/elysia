import type { TProperties, TSchema, TSchemaOptions } from 'typebox'

import type { BaseSchema } from '.'
import { ELYSIA_TYPES, primitiveElysiaTypes } from './constants'
import { cloneNode } from './shared'

import { ArrayString } from './elysia/array-string'
import { ObjectString } from './elysia/object-string'
import { Numeric } from './elysia/numeric'
import { BooleanString } from './elysia/boolean-string'
import { IntegerString } from './elysia/integer-string'
import { nullObject } from '../utils'

import {
	acceptsEmpty,
	carryCodec,
	carryRefine,
	constString,
	emptyAsUndefined,
	getCoerceLeafCtor,
	buildCoercedFromPlan as buildCoercedFromScalarPlan,
	type CoerceLeaf,
	type CoerceNode,
	type CoerceObjStr,
	type CoercePlan
} from './coerce-plan'

export {
	clearCoerceLeafCache,
	type CoerceLeaf,
	type CoerceNode,
	type CoerceObjStr,
	type CoercePlan
} from './coerce-plan'
export { nonAdditionalProperties } from './shared'

interface CoerceOptions {
	/**
	 * Replace root
	 *
	 * - `true`: Replace only schema on root level
	 * - `false`: Replace schema NOT on root level
	 * - `undefined`: Replace all schemas regardless of level
	 */
	root?: boolean | undefined
	/**
	 * Only root object
	 */
	rootPropertiesOnly?: boolean
	/**
	 * A string slot: an empty string for a non-string t.MaybeEmpty is empty
	 */
	emptyString?: boolean
}

// The replacement factory receives the ORIGINAL schema node, which doubles
// as the options bag (constraints like `minimum` carry over to the new type)
type CoerceTo = (
	schema: BaseSchema & TSchemaOptions,
	node: BaseSchema
) => TSchema | BaseSchema | null

/**
 * Replace schema types with custom transformation
 */
export function coerce(
	schema: BaseSchema | TSchema,
	fromTo: [from: string, to: CoerceTo][],
	options?: CoerceOptions
): BaseSchema {
	const transformMap = new Map<string, CoerceTo>()
	for (const [from, to] of fromTo)
		if (!transformMap.has(from)) transformMap.set(from, to)
	const rootOption = options?.root

	const memo = new WeakMap<BaseSchema, BaseSchema | null>()

	function walk(
		node: BaseSchema,
		isRoot: boolean,
		isRootProperty = false
	): BaseSchema {
		if (
			!node ||
			typeof node !== 'object' ||
			(node['~elyTyp'] &&
				primitiveElysiaTypes.has(node['~elyTyp'] as any))
		)
			return node

		const memoed = memo.get(node)
		if (memoed !== undefined) return memoed ?? node

		// Early exit if we're deeper than root properties
		if (options?.rootPropertiesOnly && !isRoot && !isRootProperty)
			return node

		if (rootOption === true && !isRoot && !options?.emptyString) return node

		memo.set(node, null)

		const kind = node['~kind'] as string | undefined

		const canReplace =
			rootOption === undefined ||
			(rootOption === true && isRoot) ||
			(rootOption === false && !isRoot)

		// Skip transforming root itself when rootPropertiesOnly
		const skipRootTransform = options?.rootPropertiesOnly && isRoot

		if (canReplace && kind && !skipRootTransform) {
			const to = transformMap.get(kind)
			const structural = kind === 'Object' || kind === 'Array'

			if (to && !(structural && (node as any)['~codec'])) {
				const { type, ...rest } = node
				let result = to(rest, node)
				if (result !== null) {
					if (!structural)
						result = carryCodec(node, carryRefine(node, result))

					if ('~optional' in node) {
						if (Object.isFrozen(result))
							result = Object.create(result)
						Object.defineProperty(result, '~optional', {
							value: node['~optional'],
							enumerable: false
						})
					}

					memo.set(node, result! as BaseSchema)
					return result! as BaseSchema
				}
			}
		}

		let out: any = node
		const set = (k: string, v: unknown) => {
			out = cloneNode(node, out)
			out[k] = v
		}
		const walkArr = (key: string, childRoot: boolean) => {
			const arr = (node as any)[key]
			if (!Array.isArray(arr)) return
			let next: BaseSchema[] | undefined
			for (let i = 0; i < arr.length; i++) {
				const r = walk(arr[i]!, childRoot, isRootProperty)
				if (r !== arr[i]) (next ??= arr.slice())[i] = r
			}
			if (next) set(key, next)
		}
		const walkRec = (key: string, childRootProp: boolean) => {
			const rec = (node as any)[key]
			if (!rec) return
			let next: Record<string, BaseSchema> | undefined
			for (const k in rec) {
				const r = walk(rec[k]!, false, childRootProp)
				if (r !== rec[k]) (next ??= { ...rec })[k] = r
			}
			if (next) set(key, next)
		}

		// Combinators (a root union / intersect member is a root as well)
		for (const key of ['anyOf', 'oneOf', 'allOf']) walkArr(key, isRoot)

		if (
			options?.emptyString &&
			node['~elyTyp'] === ELYSIA_TYPES.MaybeEmpty &&
			!(node.anyOf as any)?.some(acceptsEmpty)
		)
			set('anyOf', [...out.anyOf, emptyAsUndefined()])

		// Not
		if (node.not && !isRootProperty) {
			const r = walk(node.not, false)
			if (r !== node.not) set('not', r)
		}

		// Items (array or tuple)
		if (node.items)
			if (Array.isArray(node.items)) walkArr('items', false)
			else {
				const r = walk(node.items, false, isRootProperty)
				if (r !== node.items) set('items', r)
			}

		// a rootPropertiesOnly root property only reaches its combinators and items
		if (isRootProperty) {
			memo.set(node, out)
			return out
		}

		walkRec('properties', !!(options?.rootPropertiesOnly && isRoot))

		if (typeof node.additionalProperties === 'object') {
			const r = walk(node.additionalProperties, false)
			if (r !== node.additionalProperties) set('additionalProperties', r)
		}

		// Record (patternProperties)
		walkRec('patternProperties', !!(options?.rootPropertiesOnly && isRoot))

		if (kind === 'Cyclic') {
			const def = node.$defs![
				node.$ref as keyof typeof node.$defs
			] as unknown as BaseSchema | undefined

			// a Cyclic root is a wrapper, its target def is the actual root
			if (def) {
				const r = walk(def, isRoot)
				if (r !== def) set('$defs', { ...node.$defs, [node.$ref!]: r })
			}
		}

		memo.set(node, out)
		return out
	}

	return walk(schema as BaseSchema, true)
}

type CoerceParameters = Parameters<typeof coerce>
export type CoerceOption =
	| [CoerceParameters[1]]
	| [CoerceParameters[1], CoerceParameters[2]]

let _coercions: (CoerceOption[] | undefined)[] = []
const builtinCoercions = new WeakSet<CoerceOption[]>()
const cached = (i: number, build: () => CoerceOption[]) => {
	let c = _coercions[i]
	if (!c) {
		c = build()
		builtinCoercions.add(c)
		_coercions[i] = c
	}

	return c
}

export const isBuiltinCoercions = (c: object) =>
	builtinCoercions.has(c as CoerceOption[])

export const coerceRoot = (): CoerceOption[] =>
	cached(0, () => [
		[
			[
				['Number', Numeric],
				['Boolean', BooleanString],
				['Integer', IntegerString],
				['Literal', constString],
				['Enum', constString],
				['UnionEnum', constString]
			],
			{
				rootPropertiesOnly: true,
				emptyString: true
			}
		]
	])

function keepHidden(node: any, result: any) {
	if (node['~refine'])
		Object.defineProperty(result.anyOf[0], '~refine', {
			value: node['~refine']
		})

	return result
}

const toObjectString = (x: BaseSchema & TSchemaOptions, node: BaseSchema) =>
	keepHidden(node, ObjectString((x.properties as TProperties) ?? {}, x))

const toArrayString = (x: BaseSchema & TSchemaOptions, node: BaseSchema) =>
	keepHidden(node, ArrayString((x.items ?? {}) as any, x))

export const coerceQuery = (): CoerceOption[] =>
	cached(1, () => [
		[
			[
				['Object', toObjectString],
				['Array', toArrayString]
			],
			{ root: false }
		],
		...coerceRoot()
	])

export const coerceBody = (): CoerceOption[] =>
	cached(2, () => [
		[
			[
				['Number', Numeric],
				['Boolean', BooleanString]
			],
			{ root: true }
		],
		// Integer everywhere: no `root` filter, no `rootPropertiesOnly`.
		[[['Integer', IntegerString]]]
	])

export const coerceFormData = (): CoerceOption[] =>
	cached(3, () => [
		[[['Integer', IntegerString]]],
		...coerceRoot(),
		[[['Object', toObjectString]], { rootPropertiesOnly: true }],
		[[['Array', toArrayString]], { root: false }]
	])

// headers, params
export const coerceStringToStructure = (): CoerceOption[] =>
	cached(4, () => [
		[
			[
				['Object', toObjectString],
				['Array', toArrayString]
			],
			{ rootPropertiesOnly: true }
		],
		...coerceRoot()
	])

export function applyCoercions(
	schema: BaseSchema | TSchema,
	coerces: CoerceOption[] | undefined
) {
	if (coerces)
		for (const coercion of coerces)
			schema = coerce(schema, coercion[0], coercion[1])

	return schema
}

export function captureCoercePlan(
	original: any,
	coerced: any
): CoerceNode | null {
	let bakeable = true
	let any = false

	const walk = (o: any, c: any): CoerceNode | null => {
		if (o === c || !c || typeof c !== 'object') return null

		const ely = c['~elyTyp']

		if (
			(ely === ELYSIA_TYPES.ObjectString ||
				ely === ELYSIA_TYPES.ArrayString) &&
			(!o || o['~elyTyp'] !== ely)
		) {
			any = true
			const site: CoerceObjStr = { os: ely }
			if (o && '~optional' in o) site.o = o['~optional']
			return site
		}

		if (ely && getCoerceLeafCtor(ely) && (!o || o['~elyTyp'] !== ely)) {
			any = true

			const leaf: CoerceLeaf = { e: ely }

			if (o) {
				const { type, ...rest } = o

				// cookie `config` holds the signing secrets and the plan is
				// emitted: left out, the rebuild reads it from the live node
				if ('config' in rest) {
					// as when it was in the plan: no plan for a non-JSON config
					if (!jsonSafe(rest.config)) bakeable = false
					delete rest.config
				}

				// read from the live node too, a function can't be emitted
				if (typeof rest.error === 'function') delete rest.error

				if (Object.keys(rest).length) leaf.c = rest

				if ('~optional' in o) leaf.o = o['~optional']
			}

			return leaf
		}

		// Union with coerced branches (`t.Nullable(t.Number())`, `t.Union([t.Number(), ...])`)
		// bake per-branch, aligned by index
		if (
			Array.isArray(c.anyOf) &&
			c.anyOf.some((b: any, i: number) => b !== o?.anyOf?.[i])
		) {
			// t.MaybeEmpty in a string slot appends the empty branch
			const empty = c.anyOf.at(-1) === emptyAsUndefined()
			if (
				!Array.isArray(o?.anyOf) ||
				o.anyOf.length !== c.anyOf.length - +empty ||
				c.properties ||
				c.items
			) {
				bakeable = false
				return null
			}

			const u: (CoerceNode | null)[] = []
			let changed = empty

			for (let i = 0; i < o.anyOf.length; i++) {
				if (o.anyOf[i] === c.anyOf[i]) {
					u.push(null)
					continue
				}

				const sub = walk(o.anyOf[i], c.anyOf[i])
				if (!bakeable) return null

				if (!sub) {
					bakeable = false
					return null
				}

				u.push(sub)
				changed = true
			}

			if (!changed) {
				bakeable = false
				return null
			}

			any = true
			return empty ? { u, em: 1 } : { u }
		}

		if (
			(Array.isArray(c.allOf) &&
				c.allOf.some((b: any, i: number) => b !== o?.allOf?.[i])) ||
			(Array.isArray(c.oneOf) &&
				c.oneOf.some((b: any, i: number) => b !== o?.oneOf?.[i])) ||
			(Array.isArray(c.items) &&
				c.items.some((b: any, i: number) => b !== o?.items?.[i])) ||
			(c.not && c.not !== o?.not) ||
			(c.additionalProperties &&
				typeof c.additionalProperties === 'object' &&
				c.additionalProperties !== o?.additionalProperties)
		) {
			bakeable = false
			return null
		}

		const plan: CoercePlan = nullObject()

		if (c.properties && o?.properties)
			for (const k in c.properties) {
				const sub = walk(o.properties[k], c.properties[k])
				if (sub) (plan.p ??= nullObject())[k] = sub
			}

		if (
			c.items &&
			!Array.isArray(c.items) &&
			o?.items &&
			!Array.isArray(o.items)
		) {
			const sub = walk(o.items, c.items)
			if (sub) plan.i = sub
		}

		return plan.p || plan.i ? plan : null
	}

	const plan = walk(original, coerced)

	if (!bakeable || !any || !plan) return null

	if (!jsonSafe(plan)) return null

	return plan
}

// the plan is emitted as JSON; bail if a value won't survive the round-trip
// (Infinity/NaN → null, fn/symbol dropped), `undefined` is rejected on purpose
function jsonSafe(value: unknown) {
	if (value === null) return true

	const t = typeof value
	if (t === 'number') return Number.isFinite(value as number)
	if (t === 'string' || t === 'boolean') return true
	if (t !== 'object') return false

	if (Array.isArray(value)) return value.every(jsonSafe)
	for (const k in value as object)
		if (!jsonSafe((value as any)[k])) return false

	return true
}

function rebuildObjStr(original: any, site: CoerceObjStr) {
	const { type, ...rest } = original
	const node =
		site.os === ELYSIA_TYPES.ObjectString
			? toObjectString(rest as any, original)
			: toArrayString(rest as any, original)

	if ('o' in site)
		return Object.defineProperty(node, '~optional', {
			value: site.o,
			enumerable: false
		})

	return node
}

/** Full rebuild: scalar leaves + ObjectString/ArrayString sites (wired path). */
export const buildCoercedFromPlan = (
	original: any,
	plan: CoerceNode,
	seen: Set<string> = new Set()
) => buildCoercedFromScalarPlan(original, plan, seen, rebuildObjStr)

export function deferCoercions() {
	_coercions = []
}
