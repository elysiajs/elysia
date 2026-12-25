import { ASYNC_REFINE, ELYSIA_TYPES, noEnumerable } from './constants'
import {
	defineProperty,
	getOwnPropertyDescriptor,
	hasOwn,
	isArray,
	keys
} from '../utils'
import type { BaseSchema } from '.'

/** @internal */
export const ownNames = Object.getOwnPropertyNames
/** @internal */
export const ownDescriptors = Object.getOwnPropertyDescriptors
/** @internal */
export const ownSymbols = Object.getOwnPropertySymbols
/** @internal */
export const objValues = Object.values
/** @internal */
export const isFrozen = Object.isFrozen
/** @internal */
export const isObj = (v: unknown): v is Record<PropertyKey, any> =>
	typeof v === 'object' && v !== null
/** @internal */
export const setOwn = (obj: Record<string, any>, k: string, v: any) =>
	k === '__proto__'
		? defineProperty(obj, k, {
				value: v,
				enumerable: true,
				writable: true,
				configurable: true
			})
		: (obj[k] = v)
/** @internal */
export const defineHidden = (
	target: object,
	key: PropertyKey,
	value: unknown
) =>
	defineProperty(target, key, {
		value,
		enumerable: false,
		writable: true,
		configurable: true
	})

/** @internal */
export const SHARED_REFERENCE_CACHE_LIMIT = 1024

/** @internal */
export function touchCache<K, V>(
	map: Map<K, V>,
	key: K,
	value: V,
	limit = SHARED_REFERENCE_CACHE_LIMIT
) {
	if (map.size >= limit) {
		map.delete(key)
		map.set(key, value)
	}
}

const sharedReferenceCaches = new Set<Map<number, any> | Map<string, any>>()

/** @internal */
export function referenceCache(cache: Map<number, any> | Map<string, any>) {
	sharedReferenceCaches.add(cache)
}

/** @internal */
export function clearSharedReferenceCaches() {
	for (const cache of sharedReferenceCaches) cache.clear()
}

// Elysia-owned refinement predicates
// Not a cache, provenance, never cleared
const pureRefinements = new WeakSet<object>()

export function pureRefine<T>(node: T): T
export function pureRefine(node: unknown) {
	const refinements = isObj(node)
		? (node as { '~refine'?: unknown })['~refine']
		: undefined

	if (isArray(refinements))
		for (const refinement of refinements)
			if (isObj(refinement)) pureRefinements.add(refinement)

	return node
}

/** @internal */
export const isPureRefinement = (refinement: object) =>
	pureRefinements.has(refinement)

/** @internal */
export const replaceFunction = <T extends Function>(
	replacement: T,
	original: Function
): T & { '~original': T } =>
	defineProperty(replacement, '~original', {
		value: (original as any)['~original'] ?? original
	}) as any

// RFC 6901 pointer segment, as TypeBox >= 1.3.35 writes its error paths
/** @internal */
export const escapePointerSegment = (key: string) =>
	key.replace(/~/g, '~0').replace(/\//g, '~1')

/** @internal */
export const originalFunction = <T extends Function>(
	fn: T & { '~original'?: NoInfer<T> }
): T => (fn as any)['~original'] ?? fn

/** @internal */
export const coerceLeafCache = new Map<string, any>()

/** @internal test isolation */
export function clearCoerceLeafCache() {
	// eslint-disable-next-line sonarjs/no-empty-collection -- intentional cache reset
	coerceLeafCache.clear()
}

/** @internal */
export function clearTypeboxCaches() {
	clearCoerceLeafCache()
	clearSharedReferenceCaches()
}

export function copyNonEnumerable(
	src: object,
	target: object,
	skipKey?: string
) {
	for (const key of ownNames(src)) {
		const desc = getOwnPropertyDescriptor(src, key)
		if (!desc || desc.enumerable || key === skipKey) continue

		defineHidden(target, key, desc.value)
	}
}

export function cloneNode(node: BaseSchema, out: any) {
	if (out !== node) return out

	const target: any = { ...node, '~kind': (node as any)['~kind'] }
	copyNonEnumerable(node, target, '~kind')

	return defineProperty(target, '~kind', noEnumerable)
}

// keys that hold schemas by name, a name may be that of a keyword
const schemaMaps = new Set([
	'properties',
	'patternProperties',
	'$defs',
	'dependentSchemas'
])
// and keys that hold values, which may look like a schema
const valueKeys = new Set(['const', 'default', 'enum', 'examples'])

function replaceMap(
	map: any,
	replace: (node: any) => any,
	memo: Map<object, any>
) {
	let out = map
	for (const name in map) {
		const child = replaceNodes(map[name], replace, memo)
		if (child === map[name]) continue

		if (out === map) out = { ...map }
		out[name] = child
	}

	return out
}

// copies only what holds a replaced node, the caller's schema stays as it is
export function replaceNodes(
	node: any,
	replace: (node: any) => any,
	memo = new Map<object, any>()
): any {
	if (!isObj(node)) return node

	const known = memo.get(node)
	if (known) return known

	const replaced = replace(node)
	if (replaced) {
		memo.set(node, replaced)
		return replaced
	}

	let out = node
	memo.set(node, node)

	for (const key in node) {
		if (valueKeys.has(key)) continue

		const child = (schemaMaps.has(key) ? replaceMap : replaceNodes)(
			node[key],
			replace,
			memo
		)
		if (child === node[key]) continue

		if (out === node)
			out = isArray(node) ? node.slice() : cloneNode(node, node)

		out[key] = child
	}

	// a property whose model is optional is optional too
	if (out !== node && isArray(out.required) && out.properties)
		out.required = out.required.filter(
			(key: string) => !out.properties[key]?.['~optional']
		)

	memo.set(node, out)
	return out
}

type Definitions = Record<string, any>

// `nested` is shared by every scope below the same `$defs`
export const scopes = new WeakMap<
	Definitions,
	{
		compiled: WeakMap<object, { Check(value: unknown): boolean }>
		nested: Definitions[]
	}
>()

const declares = (scope: Definitions, definitions: Definitions) =>
	keys(definitions).every((key) => scope[key] === definitions[key])

// equal scopes are the same object, what is compiled for one is found again
export function scopeOf(scope: Definitions, { $defs }: any): Definitions {
	if (!$defs || declares(scope, $defs)) return scope

	if (!keys(scope).length) {
		if (!scopes.has($defs))
			scopes.set($defs, { compiled: new WeakMap(), nested: [] })

		return $defs
	}

	const merged = { ...scope, ...$defs }
	const nested = scopes.get(scope)?.nested
	if (!nested) return merged

	const known = nested.find(
		(other) => declares(other, merged) && declares(merged, other)
	)
	if (known) return known

	nested.push(merged)
	scopes.set(merged, { compiled: new WeakMap(), nested })

	return merged
}

const scalarTypes = new Set(['null', 'string', 'number', 'integer', 'boolean'])

const typeofScalar: Record<string, string> = {
	string: 'string',
	number: 'number',
	integer: 'number',
	boolean: 'boolean'
}

// of a string that decodes to a scalar, next to that scalar
const scalarStrings = new Set<unknown>([
	ELYSIA_TYPES.Numeric,
	ELYSIA_TYPES.Integer,
	ELYSIA_TYPES.BooleanString
])

// required keys a value may lack: another part of an intersection may bring any
type Missing = 'none' | 'defaulted' | 'any'

function mayFill(
	definitions: Record<string, any>,
	node: any,
	followed = false
): boolean {
	if (!node || 'default' in node || node.allOf) return true
	if (node.$ref !== undefined)
		return followed || mayFill(definitions, definitions[node.$ref], true)

	return !!node.anyOf?.some((member: any) =>
		mayFill(definitions, member, followed)
	)
}

function mayBe(node: any, value: unknown): boolean {
	if (value === undefined || node['~codec']) return true
	if (node.anyOf) return node.anyOf.some((part: any) => mayBe(part, value))
	if (node.const !== undefined && typeof node.const !== 'object')
		return value === node.const

	const scalar = typeofScalar[node.type]
	return !scalar || typeof value === scalar
}

// false only when a full check of the object or list would fail
function couldAccept(
	definitions: Record<string, any>,
	member: any,
	value: any,
	missing: Missing
): boolean {
	const ref = member?.$ref
	const node =
		ref === undefined ? member : (member.$defs?.[ref] ?? definitions[ref])

	if (!node || member['~codec'] || node['~codec']) return true
	if (scalarTypes.has(node.type) || scalarStrings.has(node['~elyTyp']))
		return false

	if (node.anyOf)
		return node.anyOf.some((part: any) =>
			couldAccept(definitions, part, value, missing)
		)
	if (node.allOf)
		return node.allOf.every((part: any) =>
			couldAccept(
				definitions,
				part,
				value,
				missing === 'none' ? 'none' : 'any'
			)
		)

	if (isArray(value))
		return (
			node.type !== 'object' &&
			(!isArray(node.items) ||
				node.items.every((item: any, i: number) =>
					mayBe(item, value[i])
				))
		)

	if (node.type === 'array') return false

	if (missing !== 'any')
		for (const key of node.required ?? [])
			if (
				!(key in value) &&
				(missing === 'none' ||
					!mayFill(definitions, node.properties?.[key]))
			)
				return false

	for (const key in node.properties)
		if (hasOwn(value, key) && !mayBe(node.properties[key], value[key]))
			return false

	return true
}

// all members when none looks right
export function plausibleMembers(
	definitions: Record<string, any>,
	members: any[],
	value: unknown,
	missing: Missing = 'none'
) {
	if (!isObj(value)) return members

	const plausible = members.filter((member) =>
		couldAccept(definitions, member, value, missing)
	)

	return plausible.length ? plausible : members
}

// since it's private, we can drop unused field to reduce memory usage
const UNAWAITED_REFINE = '[Elysia] t.Refine check must be synchronous'
/** @internal */
export const guardedChecks = /* @__PURE__ */ new WeakSet<Function>()

/**
 * TypeBox never awaits a check and reads its result as truthy or not, so an
 * async check (or one returning a Promise) passed every value. Throw instead.
 * undefined = needs no guard
 * @internal
 */
export function guardCheck(refinement: { check: Function }) {
	const check = refinement.check

	if (
		guardedChecks.has(check) ||
		(check as any)[ASYNC_REFINE] === true ||
		isPureRefinement(refinement)
	)
		return

	const guarded = replaceFunction(function (this: unknown, value: unknown) {
		const result = check.call(this, value)
		if (typeof result?.then === 'function')
			throw new Error(UNAWAITED_REFINE)

		return result
	}, check)
	guardedChecks.add(guarded)

	return guarded
}

export function dropCompiledSource(tb: any) {
	if (tb.evaluateResult) tb.evaluateResult.code = undefined
	if (tb.buildResult) tb.buildResult.functions = undefined
}

export function nonAdditionalProperties(
	node: BaseSchema,
	// a node reused at many positions closes at each, a cycle stays open
	seen: WeakMap<object, BaseSchema> = new WeakMap(),
	// an allOf member: its top level keys answer to the allOf's
	// `unevaluatedProperties`, closing it would reject the other members' keys
	open = false,
	seenOpen: WeakMap<object, BaseSchema> = new WeakMap(),
	defs?: Record<string, BaseSchema>
): BaseSchema {
	const walk = (
		node: BaseSchema,
		open: boolean,
		defs?: Record<string, BaseSchema>
	): BaseSchema => {
		if (!isObj(node)) return node

		defs = node.$defs ?? defs
		// an open `$ref` into `$defs` is inlined open, the def stays closed elsewhere
		const def = open && node.$ref && defs?.[node.$ref]
		if (def) {
			const r = cloneNode(def, walk(def, true, defs))
			delete (r as any).$id
			// what the def refers to has to be found from here too
			if (node.$defs) (r as any).$defs = walk(node, false).$defs
			return r
		}

		const memo = open ? seenOpen : seen
		const closed = memo.get(node)
		if (closed) return closed
		memo.set(node, node)

		let out: any = node
		const set = (key: string, value: unknown) => {
			out = cloneNode(node, out)
			out[key] = value
		}
		const single = (key: string, top = false) => {
			const v = (node as any)[key]
			const r = walk(v, top, defs)
			if (r !== v) set(key, r)
		}
		const record = (key: string) => {
			const children = (node as any)[key]
			if (!children) return
			let copy: Record<string, BaseSchema> | undefined
			for (const k in children) {
				const r = walk(children[k], false, defs)
				if (r !== children[k]) (copy ??= { ...children })[k] = r
			}
			if (copy) set(key, copy)
		}

		record('properties')
		if (node.items && !isArray(node.items)) single('items')

		const { properties, anyOf, oneOf } = node as any
		// a branch next to `properties` doesn't name them
		const hasBranches = !!properties && (isArray(anyOf) || isArray(oneOf))
		for (const key of ['items', 'anyOf', 'allOf', 'oneOf']) {
			const arr = (node as any)[key]
			if (!isArray(arr)) continue
			// branches at an open node's top level are open too
			const branch =
				key === 'allOf' || ((open || hasBranches) && key !== 'items')
			let copy: BaseSchema[] | undefined
			for (let i = 0; i < arr.length; i++) {
				const r = walk(arr[i], branch, defs)
				if (r !== arr[i]) (copy ??= [...arr])[i] = r
			}
			if (copy) set(key, copy)
		}

		if (typeof node.additionalProperties === 'object')
			single('additionalProperties')

		record('patternProperties')
		record('$defs')

		// a Dependent's branches are like allOf members
		single('then', true)
		single('else', true)

		if (!open && !('additionalProperties' in node)) {
			const members = 'if' in node ? [out.then, out.else] : out.allOf
			if (isArray(members)) {
				// TypeBox applies it to arrays too, an array intersect stays as is
				if (
					!('unevaluatedProperties' in node) &&
					!members.some((member: any) => member?.type === 'array')
				)
					set('unevaluatedProperties', false)
			} else if (
				node.type === 'object' ||
				(node as any)['~kind'] === 'Object' ||
				(node.type === undefined && properties)
			)
				set(
					hasBranches
						? 'unevaluatedProperties'
						: 'additionalProperties',
					false
				)
		}

		// it points to the schemas from before they were closed
		if ('~cookieFrom' in node) {
			out = cloneNode(node, out)
			delete out['~cookieFrom']
		}

		memo.set(node, out)
		return out
	}

	return walk(node, open, defs)
}

const patternCache = new WeakMap<object, [RegExp, any][]>()

export function getPatterns({ patternProperties }: any): [RegExp, any][] {
	let patterns = patternCache.get(patternProperties)
	if (!patterns) {
		patterns = keys(patternProperties).map((pattern) => [
			new RegExp(pattern),
			patternProperties[pattern]
		])
		patternCache.set(patternProperties, patterns)
	}

	return patterns
}

// a key can be declared by name and by several patterns, all of them apply
export function declaredSchema(node: any, key: string): any {
	const { properties, patternProperties } = node
	const property =
		properties && hasOwn(properties, key) ? properties[key] : undefined
	if (!patternProperties) return property

	const declared = getPatterns(node)
		.filter(([pattern]) => pattern.test(key))
		.map(([, schema]) => schema)
	if (property !== undefined) declared.unshift(property)

	return declared.length > 1 ? { allOf: declared } : declared[0]
}
