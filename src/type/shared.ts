import { ASYNC_REFINE, noEnumerable } from './constants'
import type { BaseSchema } from '.'

/** @internal */
export const SHARED_REFERENCE_CACHE_LIMIT = 1024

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
	const refinements =
		typeof node === 'object' && node !== null
			? (node as { '~refine'?: unknown })['~refine']
			: undefined

	if (Array.isArray(refinements))
		for (const refinement of refinements)
			if (refinement && typeof refinement === 'object')
				pureRefinements.add(refinement)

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
	Object.defineProperty(replacement, '~original', {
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
	for (const key of Object.getOwnPropertyNames(src)) {
		const desc = Object.getOwnPropertyDescriptor(src, key)
		if (!desc || desc.enumerable || key === skipKey) continue

		Object.defineProperty(target, key, {
			value: desc.value,
			enumerable: false,
			writable: true,
			configurable: true
		})
	}
}

export function cloneNode(node: BaseSchema, out: any) {
	if (out !== node) return out

	// a map of properties, where a `~kind` would read as one of them
	if (!('~kind' in node)) {
		const map = { ...(node as object) }
		copyNonEnumerable(node, map)

		return map
	}

	const target: any = { ...node, '~kind': (node as any)['~kind'] }
	copyNonEnumerable(node, target, '~kind')

	return Object.defineProperty(target, '~kind', noEnumerable)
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
		if (!node || typeof node !== 'object') return node

		defs = node.$defs ?? defs
		// an open `$ref` into `$defs` is inlined open, the def stays closed elsewhere
		const def = open && node.$ref && defs?.[node.$ref]
		if (def) {
			const r = cloneNode(def, walk(def, true, defs))
			delete (r as any).$id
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
		if (node.items && !Array.isArray(node.items)) single('items')

		for (const key of ['items', 'anyOf', 'allOf', 'oneOf']) {
			const arr = (node as any)[key]
			if (!Array.isArray(arr)) continue
			// branches at an open node's top level are open too
			const branch = key === 'allOf' || (open && key !== 'items')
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
			if (Array.isArray(members)) {
				// TypeBox applies it to arrays too, an array intersect stays as is
				if (
					!('unevaluatedProperties' in node) &&
					!members.some((member: any) => member?.type === 'array')
				)
					set('unevaluatedProperties', false)
			} else if (
				node.type === 'object' ||
				(node as any)['~kind'] === 'Object'
			)
				set('additionalProperties', false)
		}

		memo.set(node, out)
		return out
	}

	return walk(node, open, defs)
}
