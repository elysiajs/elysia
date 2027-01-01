import { dangerousKeys, isBun, isElysiaFile, routeEvents } from './constants'

import type { AnyElysia } from './base'
import type { ProgramId } from './compile/aot'
import type { Context } from './context'
import type { RouteTable } from './route-table'
import type { TraceCapability } from './trace'
import type { WSCapability, WSOptions } from './ws/types'
import type {
	AppHook,
	EventFn,
	EventScope,
	Macro,
	InputSchema,
	AnyLocalHook,
	GuardSchemaType,
	ElysiaFormData,
	AnySchema,
	MacroTypeLambda,
	MaybeArray
} from './types'

// `beforeHandle` marks an occurrence of a derived function that runs as a
// plain hook, so later derive occurrences of it keep their role
export type DeriveEntry =
	| Function
	| readonly [Function, 'mapDerive' | 'beforeHandle']

export const {
	assign,
	create,
	defineProperty,
	entries,
	freeze,
	getOwnPropertyDescriptor,
	getPrototypeOf,
	hasOwn,
	keys
} = Object

export const { isArray } = Array
export const isFn = (v: unknown): v is Function => typeof v === 'function'
export const isStr = (v: unknown): v is string => typeof v === 'string'

const OBJ_TAG = '[object Object]'

export const assignOwn = <T extends object>(target: T, source: any): T =>
	source != null && hasOwn(source, '__proto__')
		? Object.defineProperties(
				target,
				Object.getOwnPropertyDescriptors(source)
			)
		: assign(target, source)

export const isRecordLike = (v: unknown): v is Record<string, unknown> =>
	Object.prototype.toString.call(v) === OBJ_TAG

export function isClassInstance(v: unknown) {
	if (!isRecordLike(v)) return false

	const proto = getPrototypeOf(v)
	return (
		proto !== null &&
		getPrototypeOf(proto) !== null &&
		hasOwn(proto, 'constructor') &&
		isFn(proto.constructor)
	)
}

const isData = (v: unknown) => isRecordLike(v) && !isClassInstance(v)

export const isMergeable = (a: any, b: any) =>
	isArray(a) ? isArray(b) && a.length === b.length : isData(a) && isData(b)

function isSameData(
	a: any,
	b: any,
	compared = new Map<object, Set<object>>()
): boolean {
	if (Object.is(a, b)) return true
	if (!isMergeable(a, b)) return false

	// a pair met before is the same, or the first difference ended the walk
	const met = compared.get(a)
	if (met?.has(b)) return true
	if (met) met.add(b)
	else compared.set(a, new Set([b]))

	const aKeys = keys(a)
	return (
		aKeys.length === keys(b).length &&
		aKeys.every(
			(key) => hasOwn(b, key) && isSameData(a[key], b[key], compared)
		)
	)
}

// join objects by key, lists by item, use b if different
export function mergeResults(a: any, b: any, input?: any): any {
	if (!isMergeable(a, b)) return isSameData(b, input) ? a : b
	if (isArray(a))
		return a.map((item: any, i: number) =>
			mergeResults(item, b[i], input?.[i])
		)

	const proto = getPrototypeOf(a)
	const merged = assignOwn(
		// a prototype of null, or `EmptyObject`'s, stays
		create(proto && getPrototypeOf(proto) ? Object.prototype : proto),
		a
	)
	// defines an own `__proto__` as inert data
	for (const key of keys(b))
		assignOwn(merged, {
			[key]: hasOwn(a, key)
				? mergeResults(a[key], b[key], input?.[key])
				: b[key]
		})

	return merged
}

export const nullObject = () => create(null)

export const EmptyObject = /* @__PURE__ */ (() => {
	function EmptyObject() {}
	EmptyObject.prototype = freeze(create(null))

	return freeze(EmptyObject)
})() as unknown as { new (): any }

export const isThenable = (v: unknown): v is PromiseLike<unknown> =>
	v instanceof Promise || typeof (v as any)?.then === 'function'

export const mapDeriveEntry = (fn: Function): DeriveEntry => [fn, 'mapDerive']

export const deriveEntryFn = (entry: DeriveEntry) =>
	isArray(entry) ? entry[0] : entry

export const isMapDeriveEntry = (entry: DeriveEntry) =>
	isArray(entry) && entry[1] === 'mapDerive'

export const isPlainDeriveEntry = (entry: DeriveEntry) =>
	isArray(entry) && entry[1] === 'beforeHandle'

/**
 * `~deriveEntries` for `hooks` whose role per occurrence is `at` (an entry
 * for a derive, undefined for a plain hook). `deriveModes` gives each
 * function's entries to its occurrences in order, so a plain occurrence
 * before a derive of the same function gets a placeholder
 */
export function occurrenceDeriveEntries(
	hooks: readonly Function[],
	at: readonly (DeriveEntry | undefined)[]
): DeriveEntry[] {
	const derived = new Set<Function>()
	const entries: DeriveEntry[] = []

	// backwards: a plain occurrence needs a placeholder only before a derive
	for (let i = hooks.length; i--; ) {
		const entry = at[i]
		if (entry !== undefined) {
			entries.push(entry)
			derived.add(hooks[i]!)
		} else if (derived.has(hooks[i]!))
			entries.push([hooks[i]!, 'beforeHandle'])
	}

	// callers pass at least one entry
	return entries.reverse()
}

/** Each function's derive entries, in occurrence order */
export const deriveQueues = (entries: readonly DeriveEntry[] | undefined) =>
	entries && Map.groupBy(entries, deriveEntryFn)

/**
 * `~deriveEntries` of the `beforeHandle` lists of `parts` joined in order,
 * each occurrence keeping the role its own part gave it; undefined when
 * their own entries joined already do
 */
export function joinDeriveEntries(
	parts: readonly (Partial<AppHook> | undefined)[]
): DeriveEntry[] | undefined {
	let shared = false
	outer: for (let i = 0; i < parts.length; i++) {
		const entries = (
			parts[i] as { '~deriveEntries'?: DeriveEntry[] } | undefined
		)?.['~deriveEntries']
		if (!entries) continue
		for (let j = 0; j < parts.length; j++) {
			const other = parts[j]?.beforeHandle
			if (j === i || !other) continue
			for (const entry of entries) {
				const fn = deriveEntryFn(entry)
				if (isArray(other) ? other.includes(fn) : other === fn) {
					shared = true
					break outer
				}
			}
		}
	}
	if (!shared) return

	const hooks: Function[] = []
	let at: (DeriveEntry | undefined)[] | undefined

	for (const part of parts) {
		const value = part?.beforeHandle
		if (!value) continue

		const queues = deriveQueues(
			(part as { '~deriveEntries'?: DeriveEntry[] })['~deriveEntries']
		)
		for (const fn of list(value) as Function[]) {
			const entry = queues?.get(fn)?.shift()
			// a plain occurrence ahead of this function's derive has no role
			if (entry !== undefined && !isPlainDeriveEntry(entry))
				(at ??= [])[hooks.length] = entry

			hooks.push(fn)
		}
	}

	if (at) return occurrenceDeriveEntries(hooks, at)
}

export function isEmpty<T extends Object>(obj: T) {
	for (const _ in obj) return false

	return true
}

export const isNotEmpty = <T extends Object>(obj?: T) => obj && !isEmpty(obj)

const FNV_OFFSET_BASIS = 2166136261
const FNV_PRIME = 16777619

/**
 * @internal Generational cache eviction at cap, drop the oldest half.
 *
 * `map.delete(oldest)` per insert leaks ~1KB/eviction on JSC in ~1/3 of
 * processes (churned bucket cells permanently grow the heap and are never
 * reclaimed); clear + reinsert of the newest half measures clean and
 * amortizes to O(1) per insertion.
 */
export function evictOldestHalf(cache: Map<any, any>) {
	const keep = [...cache].slice(cache.size >> 1)
	cache.clear()
	for (const entry of keep) cache.set(entry[0], entry[1])
}

// from a previous result, it continues it: fnv1a(b, fnv1a(a)) is fnv1a(a + b)
export function fnv1a(str: string, hash = FNV_OFFSET_BASIS): number {
	const len = str.length

	for (let i = 0; i < len; i++) {
		hash ^= str.charCodeAt(i)
		hash = Math.imul(hash, FNV_PRIME)
	}

	return hash >>> 0
}

/**
 * 48-bit hash of a named plugin's key (fnv1a + 16 bits of a second hash): at
 * 32 bits two plugins collide by ~77k and the second is dropped. 48 keeps
 * `origin * 16 + slot` exact
 */
export function pluginHash(str: string) {
	let mix = 0x9e3779b9
	const len = str.length

	for (let i = 0; i < len; i++) {
		mix = Math.imul(mix ^ str.charCodeAt(i), 0x5bd1e995)
		mix ^= mix >>> 15
	}

	return (mix >>> 16) * 0x100000000 + fnv1a(str)
}

// keys whose members all apply; frozen so a plugin can't unsign cookies
export const compositionKeys: readonly string[] = /* @__PURE__ */ freeze([
	'allOf',
	'anyOf',
	'oneOf',
	'~cookieFrom'
])

// every schema a `$ref` name may resolve to: TypeBox picks the last `$id`
// match, so a cookie reader takes them all
export function refTargets(
	roots: unknown[],
	models: Record<string, unknown> = {}
): (name: string) => Iterable<unknown> {
	const targets: Record<string, Set<unknown>> = nullObject()
	const add = (name: string, schema: unknown) =>
		(targets[name] ??= new Set()).add(schema)
	// `$id: ''` matches every name
	const wild: unknown[] = []
	const base = 'https://x/'
	// TypeBox matches by URL path: `Target` reaches `http://x/Target?y`,
	// and `urn:typebox:root:Target` from 1.3.29
	const tail = (id: string, raw?: boolean) =>
		(raw || !URL.canParse(id, base)
			? id.split(/[?#]/)[0]!
			: new URL(id, base).pathname
		)
			.split(/[/:]/)
			.pop()!
	// only a tail that resolves to itself, else its name lands elsewhere
	const plain = (key: string) =>
		key && new URL(key, base).pathname === '/' + key

	const seen = new Set()
	const index = (node: any) => {
		if (!node || typeof node !== 'object' || seen.has(node)) return
		seen.add(node)

		const id = node.$id
		if (typeof id === 'string') {
			const key = tail(id)
			if (!id) wild.push(node)
			else if (plain(key)) add(key, node)
			// else by its text, how TypeBox >= 1.3.29 reaches a non-URL `$id`
			else add(id, node)
		}
		for (const key in node) index(node[key])
		index(node['~cookieFrom'])
	}

	for (const name in models) add(name, models[name])
	roots.concat(Object.values(models)).forEach(index)

	return (name) => {
		const key = tail(name)
		// `#` is a pointer or anchor, a tail that isn't the name's own is
		// resolved elsewhere: neither reaches by path
		const byPath =
			!name.includes('#') && plain(key) && key === tail(name, true)

		return new Set([
			...(targets[name] ?? []),
			...(byPath ? [...(targets[key] ?? []), ...wild] : [])
		])
	}
}

// Macro-definition provenance: def → hash of the named plugin that registered
// to prevent collisions
// Used by `#use()` to skip macro merges from a plugin that has already been absorbed by parent
export const macroOrigin = new WeakMap<object | Function, number>()

/**
 * Id of `ref` in the registry at `globalThis['~elysiaSeedIds']`, `next` being
 * the last id handed out. Weak so it doesn't retain `ref`, realm-wide so every
 * installed Elysia copy agrees
 */
function realmId(ref: WeakKey) {
	const realm = globalThis as {
		'~elysiaSeedIds'?: { ids: WeakMap<WeakKey, number>; next: number }
	}
	const registry = (realm['~elysiaSeedIds'] ??= {
		ids: new WeakMap(),
		next: 0
	})

	let id = registry.ids.get(ref)
	if (id === undefined) registry.ids.set(ref, (id = ++registry.next))

	return id
}

/**
 * Linked-list representation of the scope/global hook chain of a route
 *
 * Each `.use()` that propagates extends the parent instance's chain
 * by one node; routes absorbed in that `.use()` snapshot the head pointer
 *
 * - O(1) per stamp, O(N) memory per instance regardless of route count
 *
 * shapes:
 * 1. "standard" node: `added` + `parent` set, `combine`/`over` undefined
 * 2. "combine" node: `combine` + `over` set, `added`/`parent` undefined
 *
 * Combine nodes appear at multi-level absorption (parent.use(child) when
 * child's routes already had their own chain): they link two sibling chains
 * without flattening - `over` is walked first (older / outer context),
 * then `combine` (newer / inner context)
 *
 * `callback` is the chain of a `.group()`/`.guard()` callback the route came
 * out of: its error hooks cover every route the callback produced. Flattening
 * never reads it
 *
 * Use with {@link flattenChain} to walk tail-first and reconstruct
 * flat `Partial<AppHook>` at compile time
 */
export type ChainNode =
	| {
			added: Partial<AppHook>
			parent: ChainNode | undefined
			// self or anchestor carry string ref
			refs: boolean
			// Scope this node was registered at (`#on` / `#guard`).
			scope?: EventScope
			// True if this node was created by `#use`
			propagated?: boolean
			// Instance registered on, only if a scope child (local macros): others pin the plugin
			owner?: object
			// Hash of the named plugin this registration belongs to: the
			// registering instance, else the first named plugin it passed
			// through (Elysia 1 `checksum`)
			origin?: number
			// Node a propagated one copies: the registration itself
			registration?: ChainNode
			// Registration identity `hash:n`: the n-th registration the first
			// named instance it reached exported (pushed as `plugin`/`global`,
			// adopted from an unnamed child, or promoted by `.as()`). Copies
			// keep it
			key?: string
			// self or an ancestor repeats a key of the chain: the earlier
			// occurrence is shadowed, see `flattenChain`
			dup?: true
			// instance config `detail` / `tags`: `.as()` leaves it local
			pinned?: true
	  }
	| {
			combine: ChainNode | undefined
			over: ChainNode | undefined
			callback?: ChainNode
			// the route's chain inside `callback`, the parent's left out
			inner?: ChainNode
			refs: boolean
	  }

export interface CompactBeforeHandleChunk {
	parent?: CompactBeforeHandleChunk
	values: readonly Function[]
}

export interface CompactBeforeHandlePrefix {
	tail?: CompactBeforeHandleChunk
	length: number
	previous?: CompactBeforeHandlePrefix
	added: readonly Function[]
}

const COMPACT_CHUNK_SIZE = 32
const emptyCompactBeforeHandlePrefix: CompactBeforeHandlePrefix = {
	length: 0,
	added: []
}
const compactBeforeHandleMemos = new WeakMap<
	ChainNode,
	CompactBeforeHandlePrefix | false
>()
const compactBeforeHandleFunctions = new WeakSet<Function>()

const compactBeforeHandleValues = (
	hook: Partial<AppHook> | undefined
): readonly Function[] | false => {
	if (!hook) return []

	for (const key in hook) if (key !== 'beforeHandle') return false

	const value = hook.beforeHandle
	if (value === undefined) return []

	const items = list(value)
	return items.every(isFn) ? items.slice() : false
}

export const isCompactBeforeHandleOnly = (hook: Partial<AppHook> | undefined) =>
	compactBeforeHandleValues(hook) !== false

export function compactBeforeHandleConflicts(
	hook: Partial<AppHook> | undefined
) {
	const values = compactBeforeHandleValues(hook)

	return (
		values === false ||
		values.some((fn) => compactBeforeHandleFunctions.has(fn))
	)
}

export function compactBeforeHandlePrefix(start: ChainNode | undefined) {
	// `dup` reaches the tail, and `.as()` may set it after a memo was made
	if (!start || (start as { dup?: true }).dup) return

	const pending: unknown[] = []
	let node: ChainNode | undefined = start
	let prefix = emptyCompactBeforeHandlePrefix

	while (node) {
		const cached = compactBeforeHandleMemos.get(node)
		if (cached) {
			prefix = cached
			break
		}

		// a shadowing copy reorders the chain, see `flattenChain`
		if (cached === undefined && !('combine' in node) && !node.dup) {
			const values = compactBeforeHandleValues(node.added)
			if (values !== false) {
				pending.push(node, values)
				node = node.parent
				continue
			}
		}

		compactBeforeHandleMemos.set(node, false)
		for (let i = 0; i < pending.length; i += 2)
			compactBeforeHandleMemos.set(pending[i] as ChainNode, false)
		return
	}

	for (let i = pending.length - 2; i >= 0; i -= 2) {
		const added = pending[i + 1] as readonly Function[]

		if (added.length) {
			let tail = prefix.tail
			let length = prefix.length

			for (const fn of added) {
				compactBeforeHandleFunctions.add(fn)
				tail =
					tail && tail.values.length < COMPACT_CHUNK_SIZE
						? { parent: tail.parent, values: [...tail.values, fn] }
						: { parent: tail, values: [fn] }
				length++
			}

			prefix = {
				tail,
				length,
				previous: prefix.length ? prefix : undefined,
				added
			}
		}

		compactBeforeHandleMemos.set(pending[i] as ChainNode, prefix)
	}

	return prefix.length ? prefix : undefined
}

// A registration (`ChainNode.key`) installs one bit per lifecycle event it
// holds; the bit is the event's index in `installEvents`. `derive` lowers
// into `beforeHandle` but is its own lifecycle; schemas never deduplicate.
const deriveBit = 1 << 15

export type Installs = ReadonlyMap<string, number>

// a finished layer is not written again: with no outer one it is reused
function withLayer(outer: Installs | undefined, layer: Map<string, number>) {
	if (!outer?.size) return layer

	const merged = new Map(outer)
	for (const [id, bits] of layer) merged.set(id, (merged.get(id) ?? 0) | bits)

	return merged
}

/** Whether `a` and `b` install any event of one registration */
export function installsOverlap(a: Installs, b: Installs) {
	for (const [id, bits] of a) if ((b.get(id) ?? 0) & bits) return true

	return false
}

export const list = (v: any): any[] => (isArray(v) ? v : [v])

/**
 * Events of each node a later node of its chain installs again: a
 * registration copied again (`ChainNode.dup`) runs at its last position
 */
function shadowed(
	head: ChainNode,
	resolveAdded:
		| ((node: ChainNode) => Partial<AppHook> | undefined)
		| undefined
) {
	const shadow = new Map<ChainNode, number>()
	const later = new Map<string, number>()

	for (
		let node: ChainNode | undefined = head;
		node;
		node = (node as { parent?: ChainNode }).parent
	) {
		const id = (node as { key?: string }).key
		if (id === undefined) continue

		const held = later.get(id) ?? 0
		if (held) shadow.set(node, held)

		const added = resolveAdded
			? resolveAdded(node)
			: (node as { added: Partial<AppHook> }).added
		let bits = 0
		if (added) {
			const derives = deriveQueues(
				(added as { '~deriveEntries'?: DeriveEntry[] })[
					'~deriveEntries'
				]
			)
			for (const key in added) {
				const v = (added as any)[key]
				const bit = installEventBit[key]
				if (v == null || !bit) continue

				if (key === 'beforeHandle')
					for (const fn of list(v))
						bits |=
							derives?.get(fn)?.shift() === undefined
								? bit
								: deriveBit
				else if (!isArray(v) || v.length) bits |= bit
			}
		}

		later.set(id, held | bits)
	}

	return shadow
}

export interface ChainInfo {
	// event bits of each registration the chain installs
	installs?: Installs
	// any registration belongs to a named plugin
	named?: true
	// last outer installs compared with, and whether they overlapped: the
	// routes of one chain ask with the same pair
	outer?: Installs
	overlap?: boolean
}

/**
 * Walk the chain tail-first into a fresh `Partial<AppHook>`
 *
 * Each instance chain a combine node links is one layer, outermost first.
 * A registration (`key`) is skipped when an outer layer, or `skip`, already
 * installed it: it runs once, at its outermost position. Within a layer
 * every registration stays
 *
 * Explicit-stack walk (no recursion) so it works uniformly for linear
 * chains and combine nodes without risking stack overflow on deep chains
 */
export function flattenChain(
	start: ChainNode | undefined,
	resolveAdded?: (node: ChainNode) => Partial<AppHook> | undefined,
	skip?: Installs,
	info?: ChainInfo
): Partial<AppHook> | undefined {
	if (!start) return
	const result = nullObject() as Partial<AppHook>

	// local interleaved [node, phase] stack: a shared stack keeps peak capacity
	const stack: (ChainNode | number)[] = [start, 0]

	// installed by the outer layers, by the current one
	let outer = skip
	let layer: Map<string, number> | undefined
	// derive entry of each `beforeHandle` occurrence, once one is a derive
	let roles: (DeriveEntry | undefined)[] | undefined
	// narrowest wins, local > plugin > global like the inferred route type
	let ranks: Record<string, number> | undefined
	// events a later node of the chain being walked installs again
	let shadow: Map<ChainNode, number> | undefined

	while (stack.length) {
		const phase = stack.pop() as number
		const node = stack.pop() as ChainNode

		// end of a layer: it is outer to the rest
		if (phase === 2) {
			if (layer) {
				outer = withLayer(outer, layer)
				layer = undefined
			}

			// an inner layer is closer to the route
			ranks = undefined

			continue
		}

		if (phase === 1) {
			const {
				key: id,
				propagated,
				scope
			} = node as Extract<ChainNode, { added: unknown }>

			const counted = id !== undefined
			if (info && counted) info.named = true

			const done = counted
				? (outer?.get(id) ?? 0) | (shadow?.get(node) ?? 0)
				: 0

			let bits = 0

			const added = resolveAdded
				? resolveAdded(node)
				: (node as { added: Partial<AppHook> }).added

			const derives = deriveQueues(
				(added as { '~deriveEntries'?: DeriveEntry[] })?.[
					'~deriveEntries'
				]
			)

			if (added)
				for (const key in added) {
					const v = (added as any)[key]
					// `~deriveEntries` is rebuilt per occurrence below
					if (v == null || key === '~deriveEntries') continue

					const eventBit = installEventBit[key]

					if (key === 'beforeHandle') {
						for (const fn of list(v)) {
							const entry = derives?.get(fn)?.shift()

							if (counted) {
								const bit =
									entry === undefined ? eventBit : deriveBit
								if (done & bit) continue
								bits |= bit
							}

							const target = (result.beforeHandle ??=
								[]) as Function[]
							if (entry !== undefined)
								(roles ??= [])[target.length] = entry
							target.push(fn)
						}

						continue
					}

					if (counted && eventBit) {
						if (done & eventBit) continue
						// no hook, no installation
						if (!isArray(v) || v.length) bits |= eventBit
					}

					if (key === 'detail')
						(result as any).detail = mergeDetail(
							(result as any).detail,
							v
						)
					else if (eventBit || key === 'schemas') {
						const existing = (result as any)[key]
						if (existing)
							for (const item of list(v)) existing.push(item)
						else (result as any)[key] = isArray(v) ? v.slice() : [v]
					} else if (schemaProperties.has(key)) {
						// a propagated `plugin` hook is the parent's own
						const rank =
							scope === 'global'
								? 0
								: scope === 'plugin' && !propagated
									? 1
									: 2

						const held: Record<string, number> = (ranks ??=
							nullObject())
						if (rank < (held[key] ?? 0)) continue

						held[key] = rank
						;(result as any)[key] = v
					} else (result as any)[key] = v
				}

			if (bits)
				(layer ??= new Map()).set(id!, (layer.get(id!) ?? 0) | bits)

			continue
		}

		if ('combine' in node) {
			if (node.combine) stack.push(node.combine, 0)

			if (node.over) stack.push(node, 2, node.over, 0)
		} else {
			// a chain's tail: its nodes are walked next, nothing in between
			shadow = (node as { dup?: true }).dup
				? shadowed(node, resolveAdded)
				: undefined

			for (let cur: ChainNode | undefined = node; cur; cur = cur.parent) {
				if ('combine' in cur) {
					stack.push(cur, 0)
					break
				}
				stack.push(cur, 1)
			}
		}
	}

	if (info) info.installs = layer ? withLayer(outer, layer) : outer

	if (roles)
		(result as any)['~deriveEntries'] = occurrenceDeriveEntries(
			result.beforeHandle as Function[],
			roles
		)

	if (isNotEmpty(result)) return result
}

/**
 * whenever any macro table mutates (`.macro()` / `#use` merge)
 * every macro-resolution memo flattens, localHook/chainNode memos
 * validates against the current epoch
 *
 * @see `compile/handler`
 */
let macroTableEpoch = 0

export const macroEpoch = () => macroTableEpoch
export const invalidateMacroEpoch = () => {
	macroTableEpoch++
}

interface FlattenMemo {
	e: number
	per: WeakMap<ChainNode, Partial<AppHook> | null>
	info: WeakMap<ChainNode, ChainInfo | null>
	skipped?: WeakMap<ChainNode, WeakMap<object, Partial<AppHook> | null>>
}

const flattenChainMemos = new WeakMap<object, FlattenMemo>()

/** Drop this root's flattened-chain memo. Recomputable on next compile. */
export function clearFlattenChainMemo(root: object) {
	flattenChainMemos.delete(root)
}

function flattenMemoOf(root: object) {
	let bucket = flattenChainMemos.get(root)
	if (!bucket || bucket.e !== macroTableEpoch) {
		bucket = { e: macroTableEpoch, per: new WeakMap(), info: new WeakMap() }
		flattenChainMemos.set(root, bucket)
	}

	return bucket
}

/** What the chain installs, see {@link flattenChain} */
export function flattenChainInfo(
	root: object,
	start: ChainNode | undefined,
	resolveAdded?: (node: ChainNode) => Partial<AppHook> | undefined
): ChainInfo | undefined {
	if (!start) return

	// the bucket from before resolving: a macro may move the epoch on
	const bucket = flattenMemoOf(root)
	const known = bucket.info.get(start)
	if (known !== undefined) return known ?? undefined

	flattenChainMemoReadonly(root, start, resolveAdded, undefined, true)

	// none kept for a chain without a named plugin
	return bucket.info.get(start) ?? undefined
}

export function flattenChainMemoReadonly(
	root: object,
	start: ChainNode | undefined,
	resolveAdded?: (node: ChainNode) => Partial<AppHook> | undefined,
	skip?: Installs,
	// keep what the chain installs (`flattenChainInfo`): a route's own chain
	// at the root never asks, and a wide one is a large map
	withInfo = false
): Partial<AppHook> | undefined {
	if (!start) return

	const bucket = flattenMemoOf(root)

	// a flatten that skips is memoized per skip set
	let memo: WeakMap<object, Partial<AppHook> | null> = bucket.per
	if (skip) {
		const skipped = (bucket.skipped ??= new WeakMap())
		memo = skipped.get(start)!
		if (!memo) skipped.set(start, (memo = new WeakMap()))
	}

	let cached = memo.get(skip ?? start)
	// what the chain itself installs, not a skipping flatten
	// asked by `flattenChainInfo` only when it has none for the chain yet
	if (cached === undefined || withInfo) {
		const info: ChainInfo | undefined = withInfo ? {} : undefined
		const flat = flattenChain(start, resolveAdded, skip, info) ?? null
		if (cached === undefined) memo.set(skip ?? start, (cached = flat))
		if (info) bucket.info.set(start, info.named ? info : null)
	}

	if (cached) return cached
}

export function flattenChainMemo(
	root: object,
	start: ChainNode | undefined,
	resolveAdded?: (node: ChainNode) => Partial<AppHook> | undefined,
	skip?: Installs
): Partial<AppHook> | undefined {
	const cached = flattenChainMemoReadonly(root, start, resolveAdded, skip)
	if (cached) return cloneHook(cached)
}

// eslint-disable-next-line no-control-regex
const notLatin = /[^\x00-\xFF]/

/**
 *
 * @param url URL to redirect to
 * @param HTTP status code to send,
 */
export const redirect = (
	url: string,
	status: 301 | 302 | 303 | 307 | 308 = 302
) =>
	new Response(null, {
		status,
		headers: {
			// Restore only existing %HH escapes, leaving literal percent signs encoded.
			location: notLatin.test(url)
				? encodeURI(url).replace(/%25(?=[\da-f]{2})/gi, '%')
				: url
		}
	})

export type redirect = typeof redirect

export const ELYSIA_TO_FORM_DATA = Symbol.for('elysia.toFormData')

export const ELYSIA_FORM_PROTOTYPE: object = /* @__PURE__ */ (() => {
	class ElysiaForm {
		[ELYSIA_TO_FORM_DATA]() {
			return formToFormData(this as unknown as Record<keyof any, unknown>)
		}
	}
	Object.defineProperty(ElysiaForm, 'name', { value: 'ElysiaForm' })

	return ElysiaForm.prototype
})()

export const isElysiaForm = (value: unknown): boolean =>
	value != null &&
	(Object.prototype.isPrototypeOf.call(ELYSIA_FORM_PROTOTYPE, value) ||
		getPrototypeOf(value)?.constructor?.name === 'ElysiaForm')

function appendFormField(formData: FormData, key: string, value: unknown) {
	if (value === undefined || value === null) return

	if (value instanceof Blob) formData.append(key, value)
	else if (isElysiaFile(value)) formData.append(key, value.value as Blob)
	else if (typeof value === 'object')
		formData.append(key, JSON.stringify(value))
	else formData.append(key, '' + value)
}

export function formToFormData(value: Record<keyof any, unknown>) {
	const formData = new FormData()

	for (const key in value) {
		const field = value[key]

		if (isArray(field))
			for (const item of field) appendFormField(formData, key, item)
		else appendFormField(formData, key, field)
	}

	return formData
}

function readFormFiles(form: Record<string, unknown>) {
	if (isBun) return form

	const pending: Promise<unknown>[] = []

	for (const key in form) {
		const field = form[key]

		if (isElysiaFile(field))
			pending.push(field.read().then((file) => (form[key] = file)))
		else if (isArray(field) && field.some((value) => isElysiaFile(value)))
			pending.push(
				Promise.all(
					field.map((value) =>
						isElysiaFile(value) ? value.read() : value
					)
				).then((files) => (form[key] = files))
			)
	}

	return pending.length ? Promise.all(pending).then(() => form) : form
}

/**
 * Return a `multipart/form-data` response.
 *
 * @example
 * ```ts
 * import { Elysia, form, file } from 'elysia'
 *
 * new Elysia().get('/', () =>
 * 	form({
 * 		name: 'Tea Party',
 * 		images: [file('1.webp'), file('2.webp')]
 * 	})
 * )
 * ```
 */
export const form = <const T extends Record<keyof any, unknown>>(
	value: T
): ElysiaFormData<T> =>
	// Spread, never `Object.assign`: spread *defines* own data properties, while
	// `Object.assign` *assigns* them and so invokes the inherited `__proto__`
	// setter. A body parsed from `{"__proto__":{…}}` owns a real `__proto__`
	// key, so assigning it would hand the caller's input control of this
	// object's prototype — and therefore of response dispatch — the moment
	// anyone writes `form(body)`. `setPrototypeOf` after the copy is the brand.
	readFormFiles(
		Object.setPrototypeOf({ ...value }, ELYSIA_FORM_PROTOTYPE)
	) as unknown as ElysiaFormData<T>

export const macroType = <L extends MacroTypeLambda>() =>
	undefined as L | undefined

export const getLoosePath = (path: string) =>
	path.charCodeAt(path.length - 1) === 47 ? path.slice(0, -1) : path + '/'

import type { SSEPayload, Prettify, BunHTMLBundlelike } from './types'

const byteStreams = new WeakSet<ReadableStream<Uint8Array>>()

/**
 * Certify a byte stream for direct Response body pass-through.
 *
 * The returned Response owns this exact stream. Cancel it through the response
 * body reader; preserving identity means Elysia does not install a second
 * request-signal reader after the body is locked.
 */
export function bytes<T extends ReadableStream<Uint8Array>>(stream: T): T {
	byteStreams.add(stream)

	return stream
}

export const isByteStream = (
	value: unknown
): value is ReadableStream<Uint8Array> =>
	typeof value === 'object' && value !== null && byteStreams.has(value as any)

type FormatSSEPayload<T = unknown> = T extends string
	? { readonly data: T }
	: Prettify<SSEPayload<T>>

const sseLineBreak = /\r\n|\r|\n/g

const sseField = (name: 'id' | 'event', value: string | number) =>
	`${name}: ${(value + '').replace(sseLineBreak, '')}\n`

export const sseData = (value: string) =>
	value.includes('\n') || value.includes('\r')
		? 'data: ' + value.replace(sseLineBreak, '\ndata: ') + '\n'
		: 'data: ' + value + '\n'

// reads `this`: a cleaned copy of the payload serializes itself
function toSSE(this: SSEPayload) {
	let s = ''
	if (this.id !== undefined && this.id !== null) s += sseField('id', this.id)
	if (this.event) s += sseField('event', this.event)
	if (
		typeof this.retry === 'number' &&
		Number.isFinite(this.retry) &&
		this.retry >= 0
	)
		s += `retry: ${Math.trunc(this.retry)}\n`
	if (this.data === null) s += 'data: null\n'
	else if (typeof this.data === 'string') s += sseData(this.data)
	else if (typeof this.data === 'object')
		s += `data: ${JSON.stringify(this.data)}\n`
	// number / boolean / bigint: `data: 0` is a valid event, not an empty one
	else if (this.data !== undefined) s += sseData(String(this.data))
	// EventSource drops an event without data
	else if (this.event) s += 'data: \n'

	if (s) s += '\n'
	return s
}

export const sse = <
	const T extends
		| string
		| SSEPayload
		| Generator
		| AsyncGenerator
		| ReadableStream
>(
	_payload: T
): T extends string
	? { readonly data: T }
	: T extends SSEPayload
		? T
		: T extends ReadableStream<infer A>
			? ReadableStream<FormatSSEPayload<A>>
			: T extends Generator<infer A, infer B, infer C>
				? Generator<FormatSSEPayload<A>, B, C>
				: T extends AsyncGenerator<infer A, infer B, infer C>
					? AsyncGenerator<FormatSSEPayload<A>, B, C>
					: T => {
	if (_payload instanceof ReadableStream) {
		// @ts-expect-error
		_payload.sse = true
		return _payload as any
	}

	const payload: SSEPayload =
		typeof _payload === 'string'
			? { data: _payload }
			: (_payload as SSEPayload)

	// @ts-ignore
	payload.sse = true

	// @ts-ignore
	payload.toSSE = toSSE

	return payload as any
}

export const textEncoder = /* @__PURE__ */ new TextEncoder()

// Materialising `node:crypto` costs ~565 KB / 5.2k objects of native module
// only allocate when need
let _nodeCrypto: any
export function getNodeCrypto() {
	// Bun's `--trim` can't follow `isBun` once bundled (+19 MB)
	if (typeof Bun !== 'undefined') return

	try {
		_nodeCrypto ??= (globalThis.process as any)?.getBuiltinModule?.(
			'node:crypto'
		)
	} catch {}

	return _nodeCrypto
}

let _timingHost:
	| { timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean }
	| null
	| undefined

export function constantTimeEqual(a: string, b: string) {
	if (_timingHost === undefined) {
		// Bun's global `crypto.timingSafeEqual` is the same native function as
		// `node:crypto`'s (BoringSSL `CRYPTO_memcmp`), without loading the module
		const host =
			isBun && isFn((crypto as any)?.timingSafeEqual)
				? (crypto as any)
				: getNodeCrypto()
		_timingHost = isFn(host?.timingSafeEqual) ? host : null
	}

	if (_timingHost) {
		const ab = textEncoder.encode(a)
		const bb = textEncoder.encode(b)
		return ab.length === bb.length && _timingHost.timingSafeEqual(ab, bb)
	}

	if (a.length !== b.length) return false
	let mismatch = 0
	for (let i = 0; i < a.length; i++)
		mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i)
	return mismatch === 0
}

export const isRecordNumber = (
	x: Record<keyof object, unknown> | undefined
): x is Record<number, unknown> => {
	if (typeof x !== 'object') return false

	const list = keys(x)
	return list.length > 0 && list.every((k) => !isNaN(+k))
}

export function mergeResponse(
	a: InputSchema['response'],
	b: InputSchema['response']
) {
	if (!a || !b) return b ?? a
	const aRecord = isRecordNumber(a)
	const bRecord = isRecordNumber(b)

	return aRecord || bRecord
		? assign({}, aRecord ? a : { 200: a }, bRecord ? b : { 200: b })
		: b
}

const hookSchemaKeys = [
	'body',
	'headers',
	'params',
	'query',
	'cookie',
	'response'
] as const

export const schemaProperties = new Set<string>(hookSchemaKeys)

const hookEventKeys = [
	...routeEvents,
	'derive',
	'trace',
	'handler',
	'~introspect',
	'schemas',
	'~deriveEntries'
] as const

const lifecycleEvents = ['start', 'stop', 'trace', 'request', ...routeEvents]

export const eventProperties = new Set(lifecycleEvents)

// an event's index is its slot in `flattenChain`. A macro's `handler` and
// `~introspect` lists install like events, and `detail` merges once per registration
const installEvents = [...lifecycleEvents, 'handler', '~introspect', 'detail']
const installEventBit: Record<string, number> = nullObject()
for (let i = 0; i < installEvents.length; i++)
	installEventBit[installEvents[i]!] = 1 << i

export function hookToGuard(
	a: Partial<AppHook & Macro> & {
		schema?: GuardSchemaType
	}
): Partial<AppHook & Macro> {
	if (a.schema !== 'merge') {
		// Anything else would silently apply the default override channel: a
		// 1.x `schema: 'standalone'` guard stops validating the routes under it
		if (a.schema !== undefined && a.schema !== 'override')
			throw new Error(
				`[Elysia] Invalid guard schema ${JSON.stringify(a.schema)}, expected 'merge' or 'override' (1.x 'standalone' is 'merge')`
			)

		return a
	}

	let schema: Record<string, unknown> | undefined
	for (const key of hookSchemaKeys)
		if (a[key]) {
			;(schema ??= nullObject())[key] = a[key]
			a[key] = undefined
		}

	if (schema) (a.schemas ??= []).push(schema)

	return a
}

export function coalesceSchemas(existing: any[], incoming: any[]) {
	for (const entry of incoming) {
		if (!entry || typeof entry !== 'object') continue

		const idx = existing.findIndex((e) => {
			for (const k in entry) if (k in e && e[k] !== entry[k]) return false
			return true
		})

		if (idx !== -1)
			// Replace the slot with a fresh merged object instead of
			// mutating `e` in place
			existing[idx] = assign(nullObject(), existing[idx], entry)
		else existing.push(entry)
	}
}

// Read only by `.routes`, never on the request path
// expanded hook: [fn, role, path, ...] of what its macros installed
export const macroSource = new WeakMap<object, unknown[]>()
// stored chain hook: a copy of what a `.guard()` wrote, `true` for a call
export const hookOrigin = new WeakMap<object, object | true>()

export const topPath: readonly string[] = freeze([])
const paths = new WeakMap<readonly string[], Map<string, readonly string[]>>()
// One array per option key path, shared by every route that expands it
export function pathOf(parent: readonly string[], key: string) {
	if (!parent.length) parent = topPath

	let children = paths.get(parent)
	if (!children) paths.set(parent, (children = new Map()))

	let path = children.get(key)
	if (!path) children.set(key, (path = freeze([...parent, key])))

	return path
}

// b's entries before a's, as a new array. Each side is wrapped first: `concat`
// would spread a hook flagged `Symbol.isConcatSpreadable` and drop it
const prepend = (a: any, b: any): any =>
	!a ? b : !b ? a : list(b).concat(list(a))

export function mergeDetail(outer: any, inner: any, mergeArray = false) {
	if (!outer && !mergeArray) return inner

	const merged = clonePlainDeep(outer) ?? nullObject()
	if (!inner) return merged

	if (mergeArray)
		return mergeDeep(
			merged,
			clonePlainDeep(inner),
			undefined,
			undefined,
			true
		)

	const rest = nullObject()
	for (const key of keys(inner)) {
		const value = inner[key]

		if (!isArray(value)) rest[key] = clonePlainDeep(value)
		else
			merged[key] =
				key === 'tags' && isArray(merged.tags)
					? [...new Set(merged.tags.concat(value))]
					: clonePlainDeep(value)
	}

	return mergeDeep(merged, rest)
}

export function mergeHook(
	a: Partial<AppHook>,
	b: Partial<AppHook> | undefined
): Partial<AppHook> {
	if (!b) return a
	if (!a) return b

	for (const key of hookSchemaKeys)
		if (b[key])
			a[key] = (
				key === 'response' && a.response
					? mergeResponse(b.response, a.response)
					: a[key] || b[key]
			) as any

	for (const key of hookEventKeys)
		if ((a as any)[key] || (b as any)[key])
			(a as any)[key] = prepend((a as any)[key], (b as any)[key])

	const detail = (b as any).detail
	if (detail) (a as any).detail = mergeDetail(detail, (a as any).detail)

	return a
}

export const createErrorEventHandler = (fn: EventFn<'error'>, error: Error) => {
	const handler: any = (context: Context) => {
		if ((context as any).error instanceof (error as any))
			return fn!(context as any)
	}

	const prototype = (error as any)?.prototype
	if (
		prototype &&
		typeof prototype === 'object' &&
		prototype !== Error.prototype &&
		!(prototype instanceof Error)
	)
		handler['~errorClass'] = error

	// the wrapper reads `error`, which every context has
	const declared = getOwnPropertyDescriptor(fn, '~inference')
	if (declared && 'value' in declared) handler['~inference'] = declared.value

	return handler
}

export const isObject = (item: any): item is Object =>
	item && typeof item === 'object' && !isArray(item)

function isClass(v: Object) {
	// built-in tag, not `v.toString()`: Date, Map, URL, typed arrays,
	// `import * as X` ([object Module]) and Symbol.toStringTag values like
	// [object Prisma]; plain and Object.create(null) objects read [object Object]
	if (Object.prototype.toString.call(v) !== OBJ_TAG) return true
	// custom marker: FFI values whose own toString() returns '[object X]'
	const s = v.toString?.()
	return (
		(!!s && s.startsWith('[object ') && s !== OBJ_TAG) ||
		// If object prototype is not pure, then probably a class-like object
		isNotEmpty(getPrototypeOf(v))
	)
}

export function mergeDeep<
	A extends Record<string, any>,
	B extends Record<string, any>
>(
	target: A,
	source: B,
	skipKeys?: string[],
	override: boolean = true,
	mergeArray: boolean = false,
	seen?: WeakSet<object>,
	cloneAdopt?: { map?: WeakMap<object, any> }
): A & B {
	if (!isObject(target) || !isObject(source) || seen?.has(source))
		return target as A & B

	const targetFrozen = Object.isFrozen(target)

	for (const key of keys(source)) {
		if (skipKeys?.includes(key) || dangerousKeys.has(key as any)) continue

		const value = source[key]
		if (mergeArray && isArray(value)) {
			const existing = (target as any)[key]
			target[key as keyof typeof target] = (
				isArray(existing) ? existing.concat(value) : value
			) as any
			continue
		}

		const valueIsPlain = isPlainObject(value)
		const hasKey = key in target

		if (
			!valueIsPlain ||
			!hasKey ||
			isClass(value) ||
			// a class instance is never merged into, or from: a plain object may
			// only add keys to it
			!(override ? isPlainObject : isObject)(target[key])
		) {
			if ((override || !hasKey) && !targetFrozen)
				try {
					target[key as keyof typeof target] = (
						valueIsPlain && cloneAdopt !== undefined
							? clonePlainDecorators(
									value,
									(cloneAdopt.map ??= new WeakMap())
								)
							: value
					) as any
				} catch {}

			continue
		}

		if (!Object.isFrozen(target[key])) {
			;(seen ??= new WeakSet()).add(source)
			try {
				target[key as keyof typeof target] = mergeDeep(
					(target as any)[key] as any,
					value,
					skipKeys,
					override,
					mergeArray,
					seen,
					cloneAdopt
				)
			} catch {}
		}
	}

	seen?.delete(source)

	return target as A & B
}

export const isBlob = (value: unknown): value is Blob =>
	value instanceof Blob || isElysiaFile(value)

export function cloneHook<T extends Partial<AnyLocalHook> | Partial<AppHook>>(
	src: T
): T {
	const out = nullObject() as Record<string, any>

	for (const key in src) {
		const value = (src as Record<string, any>)[key]
		out[key] = isArray(value) ? value.slice() : value
	}

	return out as T
}

function clonePlainDeep<T>(value: T, seen?: WeakMap<object, any>): T {
	const isArr = isArray(value)
	if (!isArr && !isPlainObject(value)) return value

	seen ??= new WeakMap()
	const hit = seen.get(value as object)
	if (hit) return hit

	const out: any = isArr ? [] : nullObject()
	seen.set(value as object, out)

	if (isArr)
		for (let i = 0; i < (value as unknown[]).length; i++)
			out[i] = clonePlainDeep((value as unknown[])[i], seen)
	else
		for (const key in value)
			out[key] = clonePlainDeep(
				(value as Record<string, unknown>)[key],
				seen
			)

	return out
}

export function joinPath(base: string, path: string) {
	if (!path) return base

	const a = base.charCodeAt(base.length - 1) === 47
	const b = path.charCodeAt(0) === 47

	return a && b
		? base + path.slice(1)
		: !a && !b
			? base + '/' + path
			: base + path
}

export const requestId = () =>
	isBun ? Bun.randomUUIDv7() : crypto.randomUUID()

/**
 * Offset of the first byte after `://`, so the authority is never scanned as
 * path. A fixed offset would let the client-supplied `Host` decide how many
 * leading path bytes are dropped
 *
 * A url without a usable `Host` is relative, eg. `/path`: it has no authority
 * and is the path itself
 */
export const authorityEnd = (url: string) =>
	url.charCodeAt(0) === 47
		? 0
		: url.charCodeAt(4) === 58
			? 7
			: url.charCodeAt(5) === 58
				? 8
				: url.indexOf('://') + 3

export function extractPath(url: string, context: any) {
	const s = url.indexOf('/', authorityEnd(url))
	const q = (context.qi = url.indexOf('?', s))

	return (context.path = q === -1 ? url.slice(s) : url.substring(s, q))
}

// for a cleanup that may run after the response: Bun drops a url nobody read
// by then, and its router leaves it unread (see `~light`)
export function keepURL(request: Request | undefined) {
	if (request) void request.url
}

export function replaceUrlPath(url: string, path: string) {
	const i = url.indexOf('/', authorityEnd(url))
	const qs = url.indexOf('?', i)

	return `${url.slice(0, i)}${path.charCodeAt(0) === 47 ? '' : '/'}${path}${qs === -1 ? '' : url.slice(qs)}`
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
	if (!isObject(v)) return false

	const proto = getPrototypeOf(v)
	return proto === Object.prototype || proto === null
}

export function clonePlainDecorators<T extends Record<string, unknown>>(
	source: T,
	seen = new WeakMap<object, any>()
): T {
	const existing = seen.get(source)
	if (existing) return existing

	const out: Record<PropertyKey, unknown> = nullObject()
	seen.set(source, out)

	const copy = (
		key: PropertyKey,
		descriptor = getOwnPropertyDescriptor(source, key)
	) => {
		// a getter runs once, here: the copy keeps what it returned
		let value = (source as any)[key]
		if (isPlainObject(value)) value = clonePlainDecorators(value, seen)

		// `out` has no prototype, so assigning a key defines it
		// only a read-only, hidden or non-configurable need to be spelled out
		if (
			!descriptor ||
			(descriptor.writable !== false &&
				descriptor.enumerable &&
				descriptor.configurable)
		)
			out[key] = value
		else {
			const { writable = true, enumerable, configurable } = descriptor
			Object.defineProperty(out, key, {
				value,
				writable,
				enumerable,
				configurable
			})
		}
	}

	// `for..in`: inherited keys included, one an earlier getter deletes skipped
	for (const key in source) copy(key)

	// then the own keys it skips (symbol or non-enumerable), best effort: a
	// getter that throws on one skips the key, not the `.use()`
	const own = Reflect.ownKeys(source)
	if (own.length !== keys(source).length)
		for (const key of own) {
			const d = getOwnPropertyDescriptor(source, key)
			if (d && (!d.enumerable || !isStr(key)))
				try {
					copy(key, d)
				} catch {}
		}

	if (!Object.isExtensible(source)) Object.preventExtensions(out)

	return out as T
}

const prefix = /* @__PURE__ */ assign(
	function prefix<T extends string, Models extends Record<string, AnySchema>>(
		prefix: T,
		models: Models
	): {
		[k in keyof Models as `${T}.${k & string}`]: Models[k]
	} {
		const prefixed: Record<string, AnySchema> = nullObject()
		for (const key in models) prefixed[`${prefix}.${key}`] = models[key]

		return prefixed as any
	},
	{
		capitalize: function prefixModelsCapitalize<
			T extends string,
			Models extends Record<string, AnySchema>
		>(
			prefix: T,
			models: Models
		): {
			[k in keyof Models as `${T}.${Capitalize<k & string>}`]: Models[k]
		} {
			const prefixed: Record<string, AnySchema> = nullObject()

			for (const key in models)
				prefixed[
					`${prefix}.${key.charAt(0).toUpperCase() + key.slice(1)}`
				] = models[key]

			return prefixed as any
		}
	}
)

// A function or symbol is tagged `\0ref:`, which older copies never wrote:
// their per-copy `\0fn:` ids count from 1 too
export function serializeMacroSeed(_key: string, value: unknown) {
	const t = typeof value
	if (t === 'bigint') return '\0bigint:' + value
	if (t === 'undefined') return '\0undefined'
	if (t === 'symbol') {
		// A registered symbol can't be a WeakMap key, but its key names it
		const key = Symbol.keyFor(value as symbol)
		if (key !== undefined) return '\0symfor:' + key
	} else if (t !== 'function') return value

	return '\0ref:' + realmId(value as WeakKey)
}

export const throwLifecycleErrors = (errors: unknown[]) => {
	if (errors.length === 1) throw errors[0]
	if (errors.length)
		throw new AggregateError(errors, 'Multiple lifecycle failures')
}

const isRef = (v: unknown): boolean =>
	v != null && (typeof v === 'object' || isFn(v))

export const isDisposable = (value: any) => {
	if (!isRef(value)) return false

	try {
		return isFn(value[Symbol.asyncDispose]) || isFn(value[Symbol.dispose])
	} catch {
		return false
	}
}

const singletons = new WeakSet<object>()
export const isSingleton = (value: object) => singletons.has(value)

export const markSingletons = (
	value: unknown,
	depth = 4,
	propertiesOnly = false
) => {
	const seen = new Set<object>()

	// mark and queue `v` once, however many paths reach it
	const enqueue = (v: unknown, into: object[]) => {
		if (!isRef(v) || seen.has(v as object)) return
		seen.add(v as object)
		singletons.add(v as object)
		into.push(v as object)
	}

	const pushHeld = (object: object, into: object[]) => {
		if (ArrayBuffer.isView(object)) return

		let all = false
		try {
			all =
				!isFn(object) &&
				object !== globalThis &&
				!(object instanceof Error)
		} catch {}

		try {
			for (const key of all
				? Reflect.ownKeys(object)
				: [...keys(object), ...Object.getOwnPropertySymbols(object)]) {
				const descriptor = getOwnPropertyDescriptor(object, key)
				if (descriptor && 'value' in descriptor)
					enqueue(descriptor.value, into)
			}
		} catch {}
	}

	let level: object[] = []
	if (propertiesOnly) pushHeld(value as object, level)
	else enqueue(value, level)

	while (level.length && depth-- > 0) {
		const next: object[] = []
		for (const object of level) pushHeld(object, next)
		level = next
	}
}

export const isSocketQuiet = (socket: {
	readyState: number
	data: { inflight?: number; opening?: unknown; settling?: number }
}) =>
	socket.readyState === 3 &&
	!socket.data.inflight &&
	!socket.data.opening &&
	!socket.data.settling

export const isHTMLBundle = (value: unknown): value is BunHTMLBundlelike =>
	Object.prototype.toString.call(value) === '[object HTMLBundle]' ||
	(isObject(value) &&
		isStr((value as any).index) &&
		isArray((value as any).files))

interface FrozenRootView {
	readonly '~config': AnyElysia['~config']
	readonly '~ext': AnyElysia['~ext']
	readonly '~hookChain': ChainNode | undefined
	readonly '~scopeChildren': boolean | undefined
	readonly '~applyMacro': AnyElysia['~applyMacro']
	readonly '~programId': ProgramId
}

export interface Generation extends FrozenRootView {
	readonly routeTable: RouteTable
	readonly '~wsConfig'?: WSOptions
}

interface GenerationHolder {
	'~generation'?: Generation
}

export const frozenRootOf = (root: AnyElysia) =>
	(root as unknown as GenerationHolder)['~generation'] ?? root

export const resolvedTraceOf = (root: AnyElysia): TraceCapability | undefined =>
	frozenRootOf(root)['~ext']?.capability?.trace?.provider

export const traceCapabilityRequired =
	"[Elysia] .trace() requires the trace capability: import { trace } from 'elysia/trace' and .use(trace())"

export const resolvedWsOf = (
	root: AnyElysia
): { provider: WSCapability; config: WSOptions | undefined } | undefined => {
	const frozen = frozenRootOf(root)
	const provider = frozen['~ext']?.capability?.ws?.provider
	if (!provider) return undefined

	return { provider, config: frozen['~wsConfig'] }
}

export const wsCapabilityRequired =
	"[Elysia] .ws() requires the WebSocket capability: import { websocket } from 'elysia/websocket' and .use(websocket())"

/** a schema value (TypeBox, Elysia ACL or Standard Schema), not a status map */
export const isSingleSchema = (schema: object) =>
	'~kind' in schema || '~elyAcl' in schema || '~standard' in schema

export function isAsyncFunction(fn: Function) {
	const name = fn.constructor.name
	return name === 'AsyncFunction' || name === 'AsyncGeneratorFunction'
}

const fnToString = Function.prototype.toString

// Only simple headers are proof: defaults, comments and opaque functions
// remain conservative. A block without a return token cannot return a Promise.
const matchArrow = /^(?:[\w$]+|\([\w$\s,.[\]{}:]*\))\s*=>([\s\S]*)$/
const matchFunction =
	/^(?:function(?:\s+[\w$]+)?|[\w$]+)\s*\([\w$\s,.[\]{}:]*\)\s*(\{[\s\S]*\})$/
const matchLiteral = /^(?:true|false|null|-?\d+(?:\.\d+)?|'[^'\\]*'|"[^"\\]*")$/

let mayReturnPromiseCache = new WeakMap<Function, boolean>()

export const resetMayReturnPromiseCache = () => {
	mayReturnPromiseCache = new WeakMap()
}

export function mayReturnPromise(fn: Function): boolean {
	let result = mayReturnPromiseCache.get(fn)
	if (result !== undefined) return result

	const literal = fnToString.call(fn).trim()
	const arrow = matchArrow.exec(literal)
	const body = (arrow?.[1] ?? matchFunction.exec(literal)?.[1])?.trimStart()
	result =
		literal.includes('[native code]') ||
		!(
			(body?.startsWith('{') &&
				body.endsWith('}') &&
				!/\breturn\b/.test(body)) ||
			(arrow && matchLiteral.test(body!))
		)
	mayReturnPromiseCache.set(fn, result)

	return result
}

export const isAsyncLifecycle = (handlers: MaybeArray<Function> | undefined) =>
	!!handlers && list(handlers).some(isAsyncFunction)

export { prefix }

// releases what a stream that is never sent holds, such as an open file
export function dropBody(body: any) {
	try {
		if (body instanceof ReadableStream) body.cancel().catch(() => {})
		else if (typeof body?.pipe === 'function') {
			body.on('error', () => {})
			body.destroy()
		}
	} catch {}
}
