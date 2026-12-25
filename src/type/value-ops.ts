import {
	Build,
	Check as SchemaCheck,
	Compile as SchemaCompile,
	Errors as SchemaErrors,
	NextStack,
	Resolve,
	Stack
} from 'typebox/schema'
import { Guard } from 'typebox/guard'
import { Memory, Settings } from 'typebox/system'

import type { Compile as CompileType } from 'typebox/compile'
import type {
	Check as CheckType,
	Clean as CleanType,
	Clone as CloneType,
	Create as CreateType,
	Decode as DecodeType,
	DecodeUnsafe as DecodeUnsafeType,
	Default as DefaultType,
	Encode as EncodeType,
	EncodeUnsafe as EncodeUnsafeType,
	Errors as ErrorsType,
	HasCodec as HasCodecType
} from 'typebox/value'

import {
	assign as objAssign,
	defineProperty,
	getOwnPropertyDescriptor,
	getPrototypeOf,
	hasOwn,
	isArray as isArr,
	isClassInstance,
	isFn,
	isRecordLike,
	isStr,
	keys as objKeys,
	mergeResults
} from '../utils'
import {
	cloneNode,
	declaredSchema,
	getPatterns,
	isObj,
	objValues,
	ownNames as keysOf,
	ownSymbols,
	plausibleMembers,
	scopeOf,
	scopes,
	setOwn
} from './shared'
import { isScalar, schemaSome } from './validator/clean-safe'
import { loadTypeNamespace } from './typebox-type'

export { Build, NextStack, SchemaCompile, Stack }
export const IsMultipleOf = Guard.IsMultipleOf
export const ResolveRef = Resolve.Ref

// ------------------------------------------------------------------
// Guards & Helpers
// ------------------------------------------------------------------

const isPlainObj = (v: unknown): v is Record<string, any> =>
	isObj(v) && !isArr(v)
const isNum = (v: unknown): v is number => typeof v === 'number'
const isBool = (v: unknown): v is boolean => typeof v === 'boolean'
const isBI = (v: unknown): v is bigint => typeof v === 'bigint'
const assign = Memory.Assign
const kindOf = (t: any) => (t['~kind'] ?? t.type)?.toLowerCase?.()
const isUnsafeKey = (k: string) =>
	k === '__proto__' || k === 'constructor' || k === 'prototype'

// what a class instance is served as: its fields, and the getters a schema names
function toPlain(instance: any, props: Record<string, any> | undefined) {
	const plain = { ...instance }
	if (props)
		for (const k of keysOf(props))
			if (!hasOwn(plain, k) && k in instance && !(k in Object.prototype))
				plain[k] = instance[k]
	return plain
}

// a `Date` or a `URL` has a `toJSON` but no fields
const hidesFields = (value: any) =>
	isFn(value.toJSON) && (isRecordLike(value) || objKeys(value).length > 0)

const isRefLike = (s: any) => isObj(s) && isStr(s.$ref)

const deref = (
	ctx: Record<string, any>,
	s: any
): [Record<string, any>, any] | undefined => {
	const next = scopeOf(ctx, s)
	return hasOwn(next, s.$ref) ? [next, next[s.$ref]] : undefined
}

// interpreted, TypeBox checks every member of a union, exponential when recursive
function accepts(ctx: Record<string, any>, member: any, value: unknown) {
	const known = scopes.get(ctx)?.compiled
	if (!known) return SchemaCheck(ctx, member, value)

	let compiled = known.get(member)
	if (!compiled)
		known.set(member, (compiled = SchemaCompile(ctx, member)))

	return compiled.Check(value)
}

const isArray = (s: any) =>
	isObj(s) &&
	isPlainObj(s.items) &&
	(s['~kind'] === 'Array' || s.type === 'array')
const isTuple = (s: any) =>
	isObj(s) && isArr(s.items) && (s['~kind'] === 'Tuple' || s.type === 'array')
const isObject = (s: any) =>
	isObj(s) &&
	isObj(s.properties) &&
	(s['~kind'] === 'Object' || (s.type ?? 'object') === 'object')
const isRecord = (s: any) =>
	isObj(s) &&
	isObj(s.patternProperties) &&
	(s['~kind'] === 'Record' || (!isObj(s.properties) && s.type === 'object'))
const unionVariants = (s: any): any[] | undefined =>
	isObj(s) ? (isArr(s.anyOf) ? s.anyOf : isArr(s.oneOf) ? s.oneOf : undefined) : undefined
const isIntersect = (s: any) => isObj(s) && isArr(s.allOf)
const isCodec = (s: any) =>
	isObj(s) &&
	isObj(s['~codec']) &&
	isFn(s['~codec'].decode) &&
	isFn(s['~codec'].encode)
const isOptional = (s: any) => isObj(s) && '~optional' in s
const ownsFields = (s: any) =>
	isObject(s) || isRecord(s) || isArray(s) || isTuple(s)

const describesFields = (s: any) =>
	ownsFields(s) || (isObj(s) && !!s.additionalProperties)

const intersections = new WeakMap<object, any[]>()
// what is written next to `allOf` is a member too
function intersectMembers(type: any): any[] {
	let members = intersections.get(type)
	if (!members) {
		members = type.allOf as any[]
		if (describesFields(type) || unionVariants(type)) {
			const own = { ...type }
			for (const key of ['allOf', '~codec', '~refine']) delete own[key]

			members = [...members, own]
		}

		intersections.set(type, members)
	}

	return members
}

// a schema and the `$defs` it is read with, `members` are of an intersect that
// has a schema for the keys they leave
type Scoped = [ctx: Record<string, any>, type: any, members?: Scoped[]]

// Adds the schemas that name the fields of a value. One that only checks it, or
// takes anything, names none
function addNodes(
	nodes: Scoped[],
	ctx: Record<string, any>,
	type: any,
	value: unknown,
	seen: Seen
) {
	if (isRefLike(type)) {
		const r = deref(ctx, type)
		if (r) addNodes(nodes, r[0], r[1], value, seen)
		return
	}

	// a recursive schema gets to the same one through each member
	const add = (node: Scoped) => {
		if (!nodes.some(([c, t]) => c === node[0] && t === node[1]))
			nodes.push(node)
	}

	const isJoined = isIntersect(type)
	if (isJoined) {
		const members = nodesOf(
			intersectMembers(type).map((member) => [ctx, member]),
			value,
			seen
		)
		members.forEach(add)
		if (type.unevaluatedProperties) add([ctx, type, members])
	} else if (describesFields(type)) {
		add([ctx, type])
		if (ownsFields(type)) return
	}

	if (!isJoined && unionVariants(type))
		for (const member of pickMembers(ctx, type, value, seen))
			addNodes(nodes, ctx, member, value, seen)
}

function nodesOf(
	claims: Scoped[],
	value: unknown,
	seen: Seen = new Map()
) {
	const nodes: Scoped[] = []
	for (const [ctx, type] of claims) addNodes(nodes, ctx, type, value, seen)

	return nodes
}

const isFilled = (list: unknown[]) => list.length > 0

// a value that doesn't fit is claimed too, for the check to refuse
function claimsAt(nodes: Scoped[], key: string): Scoped[] {
	const claims: Scoped[] = []
	for (const [ctx, type, members] of nodes) {
		const claim = members
			? !claimsAt(members, key).length && type.unevaluatedProperties
			: (declaredSchema(type, key) ?? type.additionalProperties)
		if (claim) claims.push([ctx, claim])
	}

	return claims
}

function itemsAt(nodes: Scoped[], index: number) {
	const claims: Scoped[] = []
	for (const [ctx, { items }] of nodes) {
		const item = isArr(items) ? items[index] : items
		if (isObj(item)) claims.push([ctx, item])
	}

	return claims
}

const propertiesOf = (nodes: Scoped[]) =>
	nodes.reduce((all, [, type]) => ({ ...all, ...type.properties }), {})

const matchPattern = (patterns: [RegExp, any][], key: string) => {
	for (const [re, v] of patterns) if (re.test(key)) return v
}

const EMPTY_CTX: Record<string, any> = Object.freeze({})

const w3 = (fn: (c: any, t: any, v: any) => any) =>
	function (a: any, b: any, c?: any) {
		return arguments.length === 3 ? fn(a, b, c) : fn(EMPTY_CTX, a, b)
	}
const w2 = (fn: (c: any, t: any) => any) =>
	function (a: any, b?: any) {
		return arguments.length === 2 ? fn(a, b) : fn(EMPTY_CTX, a)
	}

class ValueAssertError extends Error {
	constructor(source: string, value: unknown, errors: unknown[]) {
		super(source)
		defineProperty(this, 'cause', {
			value: { source, errors, value }
		})
	}
}

// ------------------------------------------------------------------
// UnionPrioritySort
// ------------------------------------------------------------------

function mapValues(
	obj: Record<string, any>,
	fn: (v: any) => any
): Record<string, any> {
	const out: Record<string, any> = {}
	for (const k of keysOf(obj)) setOwn(out, k, fn(obj[k]))
	return out
}

function sortUnionPriority(type: any): any {
	if (!isObj(type)) return type
	if (isArray(type)) return assign(type, { items: sortUnionPriority(type.items) })
	if (isIntersect(type))
		return assign(type, { allOf: type.allOf.map(sortUnionPriority) })
	const variants = unionVariants(type)
	if (variants)
		return assign(type, {
			[isArr(type.anyOf) ? 'anyOf' : 'oneOf']: loadTypeNamespace()
				.type.Priority(variants)
				.map(sortUnionPriority)
		})
	if (isObject(type))
		return assign(type, {
			properties: mapValues(type.properties, sortUnionPriority)
		})
	if (isRecord(type))
		return assign(type, {
			patternProperties: mapValues(
				type.patternProperties,
				sortUnionPriority
			)
		})
	if (isTuple(type))
		return assign(type, { items: type.items.map(sortUnionPriority) })
	return type
}

const maybeSort = (type: any) =>
	Settings.Get().unionPrioritySort ? sortUnionPriority(type) : type

// ------------------------------------------------------------------
// Check, Errors, Clone, HasCodec
// ------------------------------------------------------------------

export const Check = w3(accepts) as typeof CheckType

// TypeBox lists the errors of every member, exponential when recursive. One that
// can't take the value (`deep` is false) only tells what is wrong with it
function narrowErrors(
	ctx: Record<string, any>,
	type: any,
	value: any,
	deep = true
): any {
	if (!isObj(type)) return type

	const node = cloneNode(type as any, type)
	// the original in `$defs` is the one TypeBox has to find by its name
	delete node.$id

	if (isRefLike(type)) {
		const r = deref(ctx, type)
		// TypeBox refuses it as well, after a search through the whole schema
		if (!r) return false

		delete node.$ref
		node.allOf = [
			narrowErrors(r[0], r[1], value, deep),
			...(type.allOf ?? [])
		]
		return node
	}

	const child = (type: any, value: unknown) =>
		deep || !isObj(value) || !isObj(type) || isScalar(type)
			? narrowErrors(ctx, type, value)
			: {}

	for (const key of ['anyOf', 'oneOf']) {
		if (!isArr(type[key])) continue

		const plausible = plausibleMembers(ctx, type[key], value)
		if (plausible !== type[key] && plausible.length > 1) {
			const taking = plausible.filter((member) =>
				accepts(ctx, member, value)
			)
			// several might have taken it, the first one speaks for them
			node[key] = taking.length
				? taking.map(() => ({}))
				: [narrowErrors(ctx, plausible[0], value, deep)]
			continue
		}

		node[key] = type[key].map((member: any) =>
			narrowErrors(
				ctx,
				member,
				value,
				deep && plausible !== type[key] && plausible.includes(member)
			)
		)
	}

	if (isArr(type.allOf))
		node.allOf = type.allOf.map((member: any) =>
			narrowErrors(ctx, member, value, deep)
		)

	if (isArr(value)) {
		if (isArr(type.items))
			node.items = type.items.map((item: any, i: number) =>
				i < value.length ? child(item, value[i]) : item
			)
		else if (isObj(type.items) && value.length)
			node.items = value.map((item) => child(type.items, item))

		return node
	}

	if (
		!isObj(value) ||
		(!isObj(type.properties) && !isObj(type.patternProperties))
	)
		return node

	node.properties = { ...type.properties }
	delete node.patternProperties
	for (const k of keysOf(value)) {
		const declared = declaredSchema(type, k) ?? type.additionalProperties
		if (declared !== undefined)
			setOwn(node.properties, k, child(declared, value[k]))
	}

	return node
}

function listErrors(ctx: Record<string, any>, type: any, value: unknown) {
	// TypeBox looks through the whole schema for a name it isn't given
	const names: Record<string, any> = {}
	schemaSome(type, (node) => {
		objAssign(names, node.$defs)
		return false
	})
	if (!keysOf(names).length) return SchemaErrors(ctx, type, value)[1]

	return SchemaErrors(
		{ ...ctx, ...names },
		narrowErrors(ctx, type, value),
		value
	)[1]
}

export const Errors: typeof ErrorsType = w3(listErrors)

function deepClone(v: any): any {
	if (!isObj(v)) return v
	if (ArrayBuffer.isView(v))
		return v instanceof DataView
			? new DataView(
					v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)
				)
			: (v as Uint8Array).slice()
	if (v instanceof RegExp) return new RegExp(v.source, v.flags)
	if (v instanceof Map) return new Map(deepClone([...v.entries()]))
	if (v instanceof Set) return new Set(deepClone([...v.values()]))

	return copyData(v, deepClone)
}

// shares a Map or bytes, so that an untouched one is known as such
const cloneData = (v: any): any => copyData(v, cloneData)

function copyData(v: any, clone: (v: any) => any): any {
	if (!isObj(v)) return v
	if (isArr(v)) return v.map(clone)
	const proto = getPrototypeOf(v)
	if (
		proto &&
		isFn(proto.constructor) &&
		proto.constructor !== Object &&
		proto.constructor.name !== 'Object'
	)
		return v
	const out: Record<PropertyKey, any> = {}
	const isSchema = '~kind' in v || '~unsafe' in v
	// a hidden field of a value must not come out enumerable, so serialized
	for (const k of isSchema ? keysOf(v) : objKeys(v)) {
		if (isUnsafeKey(k)) continue
		if (isSchema) {
			const d = getOwnPropertyDescriptor(v, k)!
			d.value = clone(d.value)
			if (d.enumerable) out[k] = d.value
			else defineProperty(out, k, d)
		} else out[k] = clone(v[k])
	}
	if (!isSchema)
		for (const s of ownSymbols(v))
			out[s] = clone((v as Record<PropertyKey, any>)[s])
	return out
}

export const Clone = deepClone as typeof CloneType

function hasCodecWalk(
	ctx: Record<string, any>,
	type: any,
	visited: Set<object>
): boolean {
	if (!isObj(type)) return false
	if (isCodec(type)) return true
	if (isRefLike(type)) {
		const r = deref(ctx, type)
		if (!r || visited.has(r[1])) return false
		visited.add(r[1])
		return hasCodecWalk(r[0], r[1], visited)
	}
	if (isIntersect(type))
		return intersectMembers(type).some((t) => hasCodecWalk(ctx, t, visited))
	if (unionVariants(type)?.some((t) => hasCodecWalk(ctx, t, visited)))
		return true
	if (isArray(type)) return hasCodecWalk(ctx, type.items, visited)
	const map =
		type['~kind'] === 'Object' ||
		(type.type === 'object' && 'properties' in type)
			? type.properties
			: isRecord(type)
				? type.patternProperties
				: undefined
	if (map !== undefined)
		return [
			...objValues(map),
			...objValues(type.patternProperties ?? {}),
			type.additionalProperties
		].some((t) => isObj(t) && hasCodecWalk(ctx, t, visited))

	return (
		isTuple(type) &&
		type.items.some((t: any) => hasCodecWalk(ctx, t, visited))
	)
}

const decoding = new WeakMap<object, boolean>()
function mayDecode(member: any) {
	if (!isObj(member)) return false

	let known = decoding.get(member)
	if (known === undefined) {
		known = schemaSome(
			member,
			(s) => !!s['~codec'] || s.$ref !== undefined
		)
		decoding.set(member, known)
	}

	return known
}

export const HasCodec: typeof HasCodecType = w2((c, t) =>
	hasCodecWalk(c, t, new Set())
)

// ------------------------------------------------------------------
// Default
// ------------------------------------------------------------------

function defaultWalk(ctx: Record<string, any>, type: any, value: any): any {
	if (!isObj(type)) return value
	const def =
		'default' in type && value === undefined
			? isFn(type.default)
				? type.default()
				: deepClone(type.default)
			: value

	if (isIntersect(type))
		return intersectMembers(type).reduce(
			(v: any, member: any) => defaultWalk(ctx, member, v),
			def
		)
	if (isArray(type)) {
		if (isArr(def))
			for (let i = 0; i < def.length; i++)
				def[i] = defaultWalk(ctx, type.items, def[i])
		return def
	}
	if (isRefLike(type)) {
		const r = deref(ctx, type)
		return r ? defaultWalk(r[0], r[1], def) : def
	}
	if (isObject(type)) {
		if (!isPlainObj(def)) return def
		const props = type.properties
		const known = keysOf(props)
		for (const k of known) {
			const p = props[k]
			// an inherited `constructor` or `toString` was not sent. Any other
			// inherited member may be a class getter, which is a value
			const sent = hasOwn(def, k) || !(k in Object.prototype)
			const v = defaultWalk(ctx, p, sent ? def[k] : undefined)
			if (v !== undefined || (!isOptional(p) && 'default' in p))
				setOwn(def, k, v)
		}
		if (isObj(type.additionalProperties)) {
			const set = new Set(known)
			for (const k of keysOf(def))
				if (!set.has(k))
					def[k] = defaultWalk(ctx, type.additionalProperties, def[k])
		}
		return def
	}
	if (isRecord(type)) {
		if (!isObj(def)) return def
		const patterns = getPatterns(type)
		const keys = keysOf(def)
		for (const [re, rv] of patterns)
			if (isObj(rv) && 'default' in rv)
				for (const k of keys)
					if (re.test(k)) def[k] = defaultWalk(ctx, rv, def[k])
		if (isObj(type.additionalProperties))
			for (const k of keys)
				if (!matchPattern(patterns, k))
					def[k] = defaultWalk(ctx, type.additionalProperties, def[k])
		return def
	}
	if (isTuple(type)) {
		if (isArr(def))
			for (let i = 0; i < type.items.length; i++)
				def[i] = defaultWalk(ctx, type.items[i], def[i])
		return def
	}
	const variants = unionVariants(type)
	if (variants) {
		const members = plausibleMembers(ctx, variants, def, 'defaulted')
		if (isObj(def) && members.length === 1)
			return defaultWalk(ctx, members[0], def)

		for (const inner of members) {
			const res = defaultWalk(ctx, inner, deepClone(def))
			if (accepts(ctx, inner, res)) return res
		}
	}
	return def
}

export const Default: typeof DefaultType = w3(defaultWalk)

// ------------------------------------------------------------------
// Clean
// ------------------------------------------------------------------

// What each schema made of a value during one Clean. The members of a recursive
// union ask for the same nested value again, `$defs` can change what it means
type Seen = Map<object, Map<unknown, Map<object, any>>>

function once<T>(
	seen: Seen,
	ctx: object,
	value: unknown,
	key: object,
	make: () => T
): T {
	let values = seen.get(ctx)
	if (!values) seen.set(ctx, (values = new Map()))
	let known = values.get(value)
	if (!known) values.set(value, (known = new Map()))
	if (!known.has(key)) known.set(key, make())

	return known.get(key)
}

// Keeps what the claims declare, key by key
function cleanClaims(claims: Scoped[], value: any, seen: Seen): any {
	if (!isObj(value)) return value

	const nodes = nodesOf(claims, value, seen)
	if (!nodes.length) return value

	const [[ctx, type]] = nodes
	if (nodes.length === 1 && ownsFields(type) && !isIntersect(type))
		return cleanWalk(ctx, type, value, seen)

	if (isArr(value))
		return value.map((item, i) =>
			cleanClaims(itemsAt(nodes, i), item, seen)
		)

	let changed = isClassInstance(value)
	if (changed) value = toPlain(value, propertiesOf(nodes))
	else changed = hidesFields(value)

	const cleaned: Record<string, any> = {}
	for (const k of objKeys(value)) {
		const claims = claimsAt(nodes, k)
		if (!claims.length) {
			changed = true
			continue
		}

		const v = cleanClaims(claims, value[k], seen)
		if (v !== value[k]) changed = true
		setOwn(cleaned, k, v)
	}

	return changed ? cleaned : value
}

// Never writes to `value`: a response is the handler's own object
function cleanWalk(
	ctx: Record<string, any>,
	type: any,
	value: any,
	seen: Seen
): any {
	if (!isObj(type)) return value
	if (isIntersect(type)) {
		const clean = () => cleanClaims([[ctx, type]], value, seen)

		// only a union asks twice
		return seen.size ? once(seen, ctx, value, type, clean) : clean()
	}
	if (isArray(type))
		return isArr(value) ? value.map((v) => cleanWalk(ctx, type.items, v, seen)) : value
	if (isRefLike(type)) {
		const r = deref(ctx, type)
		return r ? cleanWalk(r[0], r[1], value, seen) : value
	}
	if (
		isObject(type) ||
		isRecord(type) ||
		(isObj(type.additionalProperties) && !unionVariants(type))
	) {
		if (!isPlainObj(value)) return value
		const ap = type.additionalProperties
		const props = isObject(type) ? type.properties : undefined
		const cleaned: Record<string, any> = {}
		let changed = isClassInstance(value)
		if (changed) value = toPlain(value, props)
		else changed = hidesFields(value)
		for (const k of objKeys(value)) {
			const sub = declaredSchema(type, k) ?? ap
			if (!sub) {
				changed = true
				continue
			}
			const v = cleanWalk(ctx, sub, value[k], seen)
			if (v !== value[k]) changed = true
			setOwn(cleaned, k, v)
		}
		return changed ? cleaned : value
	}
	if (isTuple(type))
		return isArr(value)
			? value
					.slice(0, type.items.length)
					.map((v, i) => cleanWalk(ctx, type.items[i], v, seen))
			: value
	if (!unionVariants(type) || !isObj(value)) return value

	return once(seen, ctx, value, type, () => {
		const members = pickMembers(ctx, type, value, seen)

		return members.length === 1
			? cleanWalk(ctx, members[0], value, seen)
			: value
	})
}

// the first member that takes the value as it was sent, as exact-mirror does
const memberOf = (ctx: Record<string, any>, members: any[], value: unknown) =>
	members.length === 1
		? members[0]
		: members.find((member) => accepts(ctx, member, value))

type Encoded = Map<object, Map<any[], any>>

// the union member a value was encoded as, for the clean of the same response
const encodings = new WeakMap<object, Encoded>()
let encodedAs: Encoded | undefined

function within(encoded: Encoded | undefined, walk: () => unknown) {
	const outer = encodedAs
	encodedAs = encoded

	try {
		return walk()
	} finally {
		encodedAs = outer
	}
}

function markEncoded(variants: any[], member: any, value: any) {
	if (!encodedAs || !isObj(value)) return value

	const known = encodedAs.get(value)
	if (known) known.set(variants, member)
	else encodedAs.set(value, new Map([[variants, member]]))

	return value
}

function markJoined(joined: any, parts: any[]) {
	for (const part of parts)
		for (const [variants, member] of encodedAs?.get(part) ?? [])
			markEncoded(variants, member, joined)

	return joined
}

// one that takes the value, as sent or once cleaned, else all that might
function pickMembers(
	ctx: Record<string, any>,
	type: any,
	value: unknown,
	seen: Seen
): any[] {
	const variants = unionVariants(type)!

	return once(seen, ctx, value, variants, () => {
		const members = plausibleMembers(ctx, variants, value)
		if (members.length === 1) return members

		const isSent = (member: any) => accepts(ctx, member, value)
		const isCleaned = (member: any) =>
			accepts(ctx, member, cleanWalk(ctx, member, value, seen))

		// what its codec wrote may not fit it
		const encoded = encodedAs?.get(value as object)?.get(variants)
		if (encoded && (isSent(encoded) || isCleaned(encoded)))
			return [encoded]

		const member = members.find(isSent) ?? members.find(isCleaned)

		return member ? [member] : members
	})
}

export const Clean: typeof CleanType = w3((c, t, v) =>
	within(encodings.get(c), () => cleanWalk(c, maybeSort(t), v, new Map()))
)

// ------------------------------------------------------------------
// Convert
// ------------------------------------------------------------------

const FAIL = Symbol()
const MAX_BI = BigInt(Number.MAX_SAFE_INTEGER)
const MIN_BI = BigInt(Number.MIN_SAFE_INTEGER)
const NUM_STR_RE = /^-?(?:0|[1-9]\d*)(?:n|\.\d+)?$/
const EMPTY_RE = /^(undefined|null|0|)$/i
const inSafeBI = (v: bigint) => v <= MAX_BI && v >= MIN_BI

const parseBoolStr = (s: string) => {
	const l = s.toLowerCase()
	return l === 'false' ? 0 : l === 'true' ? 1 : -1
}

function tryBigInt(v: unknown): bigint | typeof FAIL {
	if (isBI(v)) return v
	if (isBool(v)) return v ? 1n : 0n
	if (isNum(v)) return Number.isFinite(v) ? BigInt(Math.trunc(v)) : FAIL
	if (v == null) return 0n
	if (isStr(v)) {
		if (NUM_STR_RE.test(v))
			return BigInt(v.endsWith('n') ? v.slice(0, -1) : v.split('.')[0])
		const b = parseBoolStr(v)
		if (b >= 0) return BigInt(b)
	}
	return FAIL
}

function tryBoolean(v: unknown): boolean | typeof FAIL {
	if (isBool(v)) return v
	if (v == null || v === 0 || v === 0n || v === '0') return false
	if (v === 1 || v === 1n || v === '1') return true
	if (isStr(v)) {
		const b = parseBoolStr(v)
		if (b >= 0) return !!b
	}
	return FAIL
}

const tryEmpty = (v: unknown) =>
	v == null ||
	v === 0 ||
	v === 0n ||
	v === false ||
	(isStr(v) && EMPTY_RE.test(v))

function tryNumber(v: unknown): number | typeof FAIL {
	if (isNum(v)) return Number.isFinite(v) ? v : FAIL
	if (isBI(v)) return inSafeBI(v) ? Number(v) : FAIL
	if (isBool(v)) return +v
	if (v == null) return 0
	if (isStr(v)) {
		const n = +v
		if (Number.isFinite(n)) return n
		const b = parseBoolStr(v)
		if (b >= 0) return b
		const bi = tryBigInt(v)
		if (bi !== FAIL && inSafeBI(bi)) return Number(bi)
	}
	return FAIL
}

const tryString = (v: unknown): string | typeof FAIL =>
	isStr(v)
		? v
		: isBI(v) || isBool(v)
			? '' + v
			: isNum(v)
				? Number.isFinite(v)
					? '' + v
					: FAIL
				: v === null
					? 'null'
					: v === undefined
						? ''
						: FAIL

function tryPrimitive(k: string | undefined, v: unknown): unknown {
	if (k === 'bigint') return tryBigInt(v)
	if (k === 'boolean') return tryBoolean(v)
	if (k === 'number') return tryNumber(v)
	if (k === 'integer') {
		const n = tryNumber(v)
		return n !== FAIL ? Math.trunc(n) : FAIL
	}
	if (k === 'string') return tryString(v)
	if (k === 'null') return tryEmpty(v) ? null : FAIL
	if (k === 'undefined' || k === 'void')
		return tryEmpty(v) ? undefined : FAIL
	return FAIL
}

function convertLiteral(c: unknown, v: unknown): unknown {
	if (c === v || c == null) return v
	const r = tryPrimitive(typeof c, v)
	return r === c ? r : v
}

function convertWalk(ctx: Record<string, any>, type: any, value: any): any {
	if (!isObj(type)) return value
	if ('const' in type) return convertLiteral(type.const, value)
	if (isArr(type.enum)) {
		if (type.enum.includes(value)) return value
		for (const c of type.enum) {
			const r = convertLiteral(c, value)
			if (r === c) return r
		}
		return value
	}
	if (type['~kind'] === 'TemplateLiteral')
		return convertWalk(ctx, loadTypeNamespace().type.Evaluate(type), value)
	if (isIntersect(type))
		return intersectMembers(type).reduce(
			(v: any, member: any) => convertWalk(ctx, member, v),
			value
		)
	if (isArray(type))
		return (isArr(value) ? value : [value]).map((v) =>
			convertWalk(ctx, type.items, v)
		)
	if (isRefLike(type)) {
		const r = deref(ctx, type)
		return r ? convertWalk(r[0], r[1], value) : value
	}
	if (isObject(type) || isRecord(type)) {
		if (!isPlainObj(value)) return value
		const ap = isObj(type.additionalProperties)
			? type.additionalProperties
			: undefined
		for (const k of keysOf(value)) {
			const declared = declaredSchema(type, k)
			if (isOptional(declared) && value[k] === undefined) continue

			const schema = declared ?? ap
			if (schema) value[k] = convertWalk(ctx, schema, value[k])
		}
		return value
	}
	if (isTuple(type)) {
		if (isArr(value))
			for (let i = 0; i < Math.min(type.items.length, value.length); i++)
				value[i] = convertWalk(ctx, type.items[i], value[i])
		return value
	}
	const variants = unionVariants(type)
	if (variants) {
		if (variants.some((s) => accepts(ctx, s, value))) return value
		for (const s of variants) {
			const c = convertWalk(ctx, s, deepClone(value))
			if (accepts(ctx, type, c)) return c
		}
		return value
	}

	const r = tryPrimitive(kindOf(type), value)
	return r !== FAIL ? r : value
}

export const Convert = w3(convertWalk) as (...args: unknown[]) => unknown

// ------------------------------------------------------------------
// Codec (DecodeUnsafe, EncodeUnsafe, Decode, Encode)
// ------------------------------------------------------------------

const runCodec = (isDecode: boolean, type: any, value: any) =>
	isCodec(type)
		? isDecode
			? type['~codec'].decode(value)
			: cloneData(type['~codec'].encode(value))
		: value

// a codec gets all of an open object, not only the keys it names
const readsKey = (nodes: Scoped[], key: string) =>
	nodes.some(
		([, type]) => isCodec(type) || declaredSchema(type, key) !== undefined
	)

// The part of a clean value that each member decodes, `members` has their nodes
function viewsOf(members: Scoped[][], value: any, wire: any): any[] {
	let named = 0
	for (const nodes of members) if (nodes.length) named++
	if (!isObj(value) || named < 2) return members.map(() => value)

	const isList: boolean = isArr(value)
	const views: any[] = members.map((nodes) =>
		nodes.length ? (isList ? [] : {}) : value
	)
	for (const k of objKeys(value)) {
		const child = value[k]
		let takers = members.map((nodes) =>
			isList ? itemsAt(nodes, +k) : claimsAt(nodes, k)
		)
		let parts: any[] | undefined
		if (isObj(child)) {
			const nodes = takers.map((claims) => nodesOf(claims, wire[k]))
			parts = viewsOf(nodes, child, wire[k])
			// left to the members that name it or its fields
			if (nodes.some(isFilled))
				takers = takers.map((claims, i) =>
					nodes[i].length || readsKey(members[i], k) ? claims : []
				)
		}

		const isTaken = !isList && takers.some(isFilled)
		for (let i = 0; i < members.length; i++)
			if (members[i].length && (!isTaken || takers[i].length))
				setOwn(views[i], k, parts ? parts[i] : child)
	}

	return views
}

function decodeIntersect(
	ctx: Record<string, any>,
	type: any,
	value: any,
	wire: any
) {
	const members = intersectMembers(type)
	const nodes = members.map((member) => nodesOf([[ctx, member]], wire))
	const views = viewsOf(nodes, value, wire)
	const read = [...members.keys()].filter(
		(i) => nodes[i].length || mayDecode(members[i])
	)
	if (!read.length) return value

	const [first, ...rest] = read.map((i) =>
		codecWalk(true, ctx, members[i], cloneData(views[i]), wire)
	)

	// a part that comes back as it was gives way to what a codec made
	return rest.reduce(
		(joined, part, i) => mergeResults(joined, part, views[read[i + 1]]),
		first
	)
}

// The check comes before the clean, and can ask for a key no member declares
function encodeIntersect(ctx: Record<string, any>, type: any, value: any) {
	const members = intersectMembers(type)

	return joinEncoded(
		members.map((member) => nodesOf([[ctx, member]], value)),
		members.map((member) =>
			mayDecode(member)
				? codecWalk(false, ctx, member, cloneData(value))
				: value
		),
		value
	)
}

// A key comes from the members that name it. One that nobody names is gone when
// a codec used it up
function joinEncoded(members: Scoped[][], encoded: any[], value: any): any {
	if (encoded.length === 1 || encoded.every((part) => part === value))
		return encoded[0]

	if (
		isArr(value) &&
		encoded.every((part) => isArr(part) && part.length === value.length)
	)
		return value.map((item, i) =>
			joinEncoded(
				members.map((nodes) => nodesOf(itemsAt(nodes, i), item)),
				encoded.map((part) => part[i]),
				item
			)
		)

	// two codecs made the key
	if (value === undefined && encoded.every(isRecordLike)) value = {}
	if (!isPlainObj(value) || !encoded.every(isPlainObj))
		return encoded.reduce((a, b) => mergeResults(a, b, value))

	const props = propertiesOf(members.flat())
	const plain = (part: any) =>
		isClassInstance(part) ? toPlain(part, props) : part
	const joined: Record<string, any> = markJoined({}, encoded)
	encoded = encoded.map(plain)
	value = plain(value)

	for (const k of new Set([value, ...encoded].flatMap(objKeys))) {
		const child = value[k]
		const isSent = hasOwn(value, k)
		const claims = members.map((nodes) =>
			isSent ? claimsAt(nodes, k) : []
		)
		const isTaken = claims.some(isFilled)
		const makers = [...encoded.keys()].filter(
			(i) => hasOwn(encoded[i], k) && (!isTaken || claims[i].length)
		)
		if (
			!makers.length ||
			(isSent && !isTaken && makers.length < encoded.length)
		)
			continue

		setOwn(
			joined,
			k,
			joinEncoded(
				makers.map((i) => nodesOf(claims[i], child)),
				makers.map((i) => encoded[i][k]),
				child
			)
		)
	}

	return joined
}

function codecWalk(
	isDecode: boolean,
	ctx: Record<string, any>,
	type: any,
	value: any,
	wire: any = value
): any {
	if (!isObj(type)) return value

	if (isRefLike(type)) {
		const cyclic = isObj(type.$defs)
		const v = isDecode || cyclic ? value : runCodec(false, type, value)
		const r = deref(ctx, type)
		const res = r ? codecWalk(isDecode, r[0], r[1], v, wire) : v
		return isDecode || cyclic ? runCodec(isDecode, type, res) : res
	}

	const variants = unionVariants(type)
	if (variants && !ownsFields(type) && !isIntersect(type)) {
		if (isDecode) {
			const member =
				memberOf(ctx, plausibleMembers(ctx, variants, wire), wire) ??
				memberOf(ctx, variants, value)

			return member
				? runCodec(true, type, codecWalk(true, ctx, member, value, wire))
				: value
		}
		const ext = runCodec(false, type, value)
		// a codec next to it can turn it into text
		if (
			ext === null &&
			variants.some((s) => isScalar(s) && accepts(ctx, s, null))
		)
			return null

		const members = plausibleMembers(ctx, variants, ext)
		if (isObj(ext) && members === variants) {
			// a value a nullable codec has yet to rename doesn't look like it
			const [only, other] = variants.filter((s) => !isScalar(s))
			// none of several can take the value, the check refuses it later
			return only && !other ? codecWalk(false, ctx, only, ext) : ext
		}
		if (isObj(ext) && members.length === 1)
			return markEncoded(
				variants,
				members[0],
				codecWalk(false, ctx, members[0], ext)
			)

		let refused: { error: unknown } | undefined
		for (const s of members)
			try {
				const variant = codecWalk(false, ctx, s, cloneData(ext))
				if (accepts(ctx, s, variant))
					return markEncoded(variants, s, variant)
			} catch (error) {
				// an `encode` written for its own type, given another member's
				refused ??= { error }
			}

		if (refused) throw refused.error
		return ext
	}

	const input = isDecode ? value : runCodec(false, type, value)
	const joins = !isIntersect(type) && !!variants?.some(mayDecode)
	const chosen = joins
		? codecWalk(isDecode, ctx, { anyOf: variants }, cloneData(input), wire)
		: undefined
	let out = joins ? cloneData(input) : input

	if (isIntersect(type)) {
		out = isDecode
			? decodeIntersect(ctx, type, input, wire)
			: encodeIntersect(ctx, type, input)
	} else if (isArray(type) || isTuple(type)) {
		if (!isArr(out)) return joins ? chosen : out
		const tup = isTuple(type)
		const len = tup ? Math.min(type.items.length, out.length) : out.length
		for (let i = 0; i < len; i++)
			out[i] = codecWalk(
				isDecode,
				ctx,
				tup ? type.items[i] : type.items,
				out[i],
				isArr(wire) ? wire[i] : out[i]
			)
	} else if (isObject(type) || isRecord(type)) {
		if (!isPlainObj(out)) return joins ? chosen : out
		const props = isObject(type) ? type.properties : undefined
		if (isClassInstance(out)) out = cloneData(toPlain(out, props))
		for (const k of keysOf(out)) {
			const declared = declaredSchema(type, k)
			if (!declared || (isOptional(declared) && out[k] === undefined))
				continue
			out[k] = codecWalk(
				isDecode,
				ctx,
				declared,
				out[k],
				isObj(wire) ? wire[k] : out[k]
			)
		}
	}

	if (joins) out = mergeResults(out, chosen, input)

	return isDecode ? runCodec(true, type, out) : out
}

function normalizeAndAssert(
	source: string,
	ctx: Record<string, any>,
	type: any,
	value: unknown
) {
	const v = cleanWalk(
		ctx,
		maybeSort(type),
		convertWalk(ctx, type, defaultWalk(ctx, type, value)),
		new Map()
	)
	if (!accepts(ctx, type, v))
		throw new ValueAssertError(source, v, listErrors(ctx, type, v))
	return v
}

export const DecodeUnsafe = ((c: any, t: any, v: unknown, wire = v) =>
	codecWalk(true, c, maybeSort(t), v, wire)) as typeof DecodeUnsafeType
export const EncodeUnsafe = ((c: any, t: any, v: unknown) => {
	const encoded: Encoded = new Map()
	encodings.set(c, encoded)

	return within(encoded, () => codecWalk(false, c, maybeSort(t), v))
}) as typeof EncodeUnsafeType
export const Decode: typeof DecodeType = w3((c, t, v) =>
	DecodeUnsafe(c, t, normalizeAndAssert('Decode', c, t, deepClone(v)))
)
export const Encode: typeof EncodeType = w3((c, t, v) =>
	normalizeAndAssert(
		'Encode',
		c,
		t,
		codecWalk(false, c, maybeSort(t), deepClone(v))
	)
)

// ------------------------------------------------------------------
// Create
// ------------------------------------------------------------------

function createWalk(ctx: Record<string, any>, type: any): any {
	if (!isObj(type)) return undefined
	if ('default' in type) {
		const d = type.default
		return isFn(d) ? d(type) : isObj(d) ? deepClone(d) : d
	}
	if ('const' in type) return type.const
	if (type['~kind'] === 'Enum' || (!type['~kind'] && isArr(type.enum))) {
		if (!type.enum.length) throw new Error('Empty enum')
		return type.enum[0]
	}
	if (type['~kind'] === 'TemplateLiteral') {
		const decoded = loadTypeNamespace().type.Evaluate(type)
		if (decoded?.['~kind'] === 'String')
			throw new Error('Infinite TemplateLiteral')
		return createWalk(ctx, decoded)
	}
	if (isArray(type)) {
		if (type.uniqueItems === true) throw new Error('uniqueItems')
		return Array.from({ length: isNum(type.minItems) ? type.minItems : 0 }, () =>
			createWalk(ctx, type.items)
		)
	}
	if (isTuple(type))
		return Array.from(
			{
				length: isNum(type.minItems)
					? type.minItems
					: type.items.length
			},
			(_, i) => createWalk(ctx, type.items[i])
		)
	if (isRefLike(type)) {
		const r = deref(ctx, type)
		if (!r) throw new Error('Unresolved Ref')
		return createWalk(r[0], r[1])
	}
	if (isIntersect(type))
		return type.allOf
			.map((member: any) => createWalk(ctx, member))
			.reduce((a: any, b: any) => mergeResults(a, b), undefined)
	if (isObject(type)) {
		const out: Record<string, unknown> = {}
		if (isArr(type.required))
			for (const k of type.required)
				out[k] = createWalk(ctx, type.properties[k])
		return out
	}
	if (isRecord(type)) {
		if (isNum(type.minProperties)) throw new Error('minProperties')
		return {}
	}
	const variants = unionVariants(type)
	if (variants) {
		if (!variants.length) throw new Error('Empty union')
		return createWalk(ctx, variants[0])
	}

	switch (kindOf(type)) {
		case 'bigint':
			return type.exclusiveMinimum !== undefined
				? BigInt(type.exclusiveMinimum) + 1n
				: type.minimum !== undefined
					? BigInt(type.minimum)
					: 0n
		case 'boolean':
			return false
		case 'constructor': {
			const inst = createWalk(ctx, type.instanceType)
			return class {
				constructor() {
					objAssign(this, inst)
				}
			}
		}
		case 'function': {
			const ret = createWalk(ctx, type.returnType)
			return () => ret
		}
		case 'integer':
		case 'number':
			return isNum(type.exclusiveMinimum)
				? type.exclusiveMinimum + 1
				: isNum(type.minimum) || isBI(type.minimum)
					? type.minimum
					: 0
		case 'never':
			throw new Error('Never')
		case 'null':
			return null
		case 'string':
			if (isStr(type.pattern) || isStr(type.format))
				throw new Error('pattern/format')
			return ''.padEnd(isNum(type.minLength) ? type.minLength : 0)
		case 'symbol':
			return Symbol()
	}
}

export const Create: typeof CreateType = w2(createWalk)

// ------------------------------------------------------------------
// Compile (replaces `typebox/compile`)
// ------------------------------------------------------------------

class CompiledValidator {
	hasCodec: boolean
	buildResult: ReturnType<typeof Build>
	evaluateResult: ReturnType<ReturnType<typeof Build>['Evaluate']>
	context: Record<string, any>
	schema: any

	constructor(context: Record<string, any>, type: any) {
		this.hasCodec = hasCodecWalk(context, type, new Set())
		const b = (this.buildResult = Build(context, type))
		this.evaluateResult = b.Evaluate()
		this.context = b.Context()
		this.schema = b.Schema()
	}

	IsAccelerated() {
		return this.evaluateResult.IsAccelerated()
	}
	Context() {
		return this.context
	}
	Type() {
		return this.schema
	}
	Code() {
		return this.evaluateResult.Code()
	}
	Check(v: unknown): boolean {
		return this.evaluateResult.Check(v)
	}
	Parse(v: unknown): any {
		if (this.Check(v)) return v
		if (Settings.Get().correctiveParse)
			return normalizeAndAssert(
				'Parse',
				this.context,
				this.schema,
				deepClone(v)
			)
		throw new ValueAssertError('Parse', v, this.Errors(v))
	}
	Errors(v: unknown) {
		return this.IsAccelerated() && this.Check(v)
			? []
			: listErrors(this.context, this.schema, v)
	}
	Clean(v: unknown) {
		return cleanWalk(this.context, maybeSort(this.schema), v, new Map())
	}
	Convert(v: unknown) {
		return convertWalk(this.context, this.schema, v)
	}
	Create() {
		return createWalk(this.context, this.schema)
	}
	Default(v: unknown) {
		return defaultWalk(this.context, this.schema, v)
	}
	Decode(v: unknown) {
		return this.hasCodec
			? Decode(this.context, this.schema, v)
			: this.Parse(v)
	}
	Encode(v: unknown) {
		return this.hasCodec
			? Encode(this.context, this.schema, v)
			: this.Parse(v)
	}
}

export const Compile: typeof CompileType = w2(
	(c, t) => new CompiledValidator(c, t)
)
