import {
	Build,
	Check as SchemaCheck,
	Compile as SchemaCompile,
	Errors as SchemaErrors
} from 'typebox/schema'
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

import { loadTypeNamespace } from './typebox-type'

export { Build, SchemaCompile }

// ------------------------------------------------------------------
// Guards & Helpers
// ------------------------------------------------------------------

const isArr = Array.isArray
const isObj = (v: unknown): v is Record<string, any> =>
	typeof v === 'object' && v !== null
const isPlainObj = (v: unknown): v is Record<string, any> =>
	isObj(v) && !isArr(v)
const isStr = (v: unknown): v is string => typeof v === 'string'
const isNum = (v: unknown): v is number => typeof v === 'number'
const isBool = (v: unknown): v is boolean => typeof v === 'boolean'
const isBI = (v: unknown): v is bigint => typeof v === 'bigint'
const isFn = (v: unknown): v is Function => typeof v === 'function'
const assign = Memory.Assign
const kindOf = (t: any) => (t['~kind'] ?? t.type)?.toLowerCase?.()
const isUnsafeKey = (k: string) =>
	k === '__proto__' || k === 'constructor' || k === 'prototype'
const hasOwn = Object.hasOwn
const setOwn = (obj: Record<string, any>, k: string, v: any) =>
	k === '__proto__'
		? Object.defineProperty(obj, k, {
				value: v,
				enumerable: true,
				writable: true,
				configurable: true
			})
		: (obj[k] = v)
const keysOf = Object.getOwnPropertyNames
const isRefLike = (s: any) => isObj(s) && isStr(s.$ref)

const deref = (
	ctx: Record<string, any>,
	s: any
): [Record<string, any>, any] | undefined => {
	const next = isObj(s.$defs) ? { ...ctx, ...s.$defs } : ctx
	return hasOwn(next, s.$ref) ? [next, next[s.$ref]] : undefined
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
	(s['~kind'] === 'Object' || s.type === 'object')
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

const patternCache = new WeakMap<object, [RegExp, any][]>()
const getPatterns = (s: any): [RegExp, any][] => {
	const pp = s.patternProperties
	let cached = patternCache.get(pp)
	if (!cached) {
		cached = keysOf(pp).map((p) => [new RegExp(p), pp[p]])
		patternCache.set(pp, cached)
	}
	return cached
}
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

function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true
	if (isArr(a))
		return (
			isArr(b) &&
			a.length === b.length &&
			a.every((v, i) => deepEqual(v, b[i]))
		)
	if (isPlainObj(a) && isPlainObj(b)) {
		const ka = keysOf(a)
		return (
			ka.length === keysOf(b).length &&
			ka.every((k) => deepEqual(a[k], b[k]))
		)
	}
	return false
}

class ValueAssertError extends Error {
	constructor(source: string, value: unknown, errors: unknown[]) {
		super(source)
		Object.defineProperty(this, 'cause', {
			value: { source, errors, value }
		})
	}
}

// ------------------------------------------------------------------
// Intersect flattening & UnionPrioritySort
// ------------------------------------------------------------------

function collectIntersectObjects(
	ctx: Record<string, any>,
	nodes: any[],
	out: any[],
	seen: Set<string>
): boolean {
	for (let m of nodes) {
		let cur = ctx
		while (isRefLike(m)) {
			if (seen.has(m.$ref)) return false
			const r = deref(cur, m)
			if (!r) return false
			seen.add(m.$ref)
			;[cur, m] = r
		}
		if (isIntersect(m)) {
			if (!collectIntersectObjects(cur, m.allOf, out, seen)) return false
		} else if (isObject(m)) out.push(m)
		else return false
	}
	return true
}

function evaluateIntersect(
	ctx: Record<string, any>,
	type: any,
	reinterpret: boolean
): any {
	const objs: any[] = []
	const hasUp = reinterpret && 'unevaluatedProperties' in type
	if (
		type.allOf.length &&
		collectIntersectObjects(ctx, type.allOf, objs, new Set())
	) {
		if (objs.length === 1)
			return hasUp
				? assign(objs[0], {
						additionalProperties: type.unevaluatedProperties
					})
				: objs[0]

		const properties: Record<string, any> = {}
		const req = new Set<string>()
		let overlap = false
		for (const obj of objs) {
			for (const k of keysOf(obj.properties)) {
				if (hasOwn(properties, k)) {
					overlap = true
					break
				}
				setOwn(properties, k, obj.properties[k])
			}
			if (overlap) break
			if (isArr(obj.required)) for (const r of obj.required) req.add(r)
		}
		if (!overlap) {
			const merged: Record<string, any> = { type: 'object', properties }
			if (req.size) merged.required = [...req]
			if (hasUp) merged.additionalProperties = type.unevaluatedProperties
			return Object.defineProperty(merged, '~kind', {
				value: 'Object',
				writable: true,
				configurable: true
			})
		}
	}
	const tb = loadTypeNamespace().type
	// Instantiate is full TypeBox only, and a no-op without refs to resolve
	const ev = tb.Evaluate(keysOf(ctx).length ? tb.Instantiate(ctx, type) : type)
	return hasUp && isObject(ev)
		? assign(ev, { additionalProperties: type.unevaluatedProperties })
		: ev
}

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

export const Check = w3(SchemaCheck) as typeof CheckType
export const Errors: typeof ErrorsType = w3(
	(c, t, v) => SchemaErrors(c, t, v)[1]
)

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
	if (isArr(v)) return v.map(deepClone)
	const proto = Object.getPrototypeOf(v)
	if (
		proto &&
		isFn(proto.constructor) &&
		proto.constructor !== Object &&
		proto.constructor.name !== 'Object'
	)
		return v
	const out: Record<PropertyKey, any> = {}
	const isSchema = '~kind' in v || '~unsafe' in v
	for (const k of keysOf(v)) {
		if (isUnsafeKey(k)) continue
		if (isSchema) {
			const d = Object.getOwnPropertyDescriptor(v, k)!
			d.value = deepClone(d.value)
			if (d.enumerable) out[k] = d.value
			else Object.defineProperty(out, k, d)
		} else out[k] = deepClone(v[k])
	}
	if (!isSchema)
		for (const s of Object.getOwnPropertySymbols(v))
			out[s] = deepClone((v as Record<PropertyKey, any>)[s])
	return out
}

export const Clone = deepClone as typeof CloneType

function hasCodecWalk(
	ctx: Record<string, any>,
	type: any,
	visited: Set<string>
): boolean {
	if (!isObj(type)) return false
	if (isCodec(type)) return true
	if (isArray(type)) return hasCodecWalk(ctx, type.items, visited)
	if (isRefLike(type)) {
		if (visited.has(type.$ref)) return false
		visited.add(type.$ref)
		const r = deref(ctx, type)
		return !!r && hasCodecWalk(r[0], r[1], visited)
	}
	if (isIntersect(type))
		return type.allOf.some((t: any) => hasCodecWalk(ctx, t, visited))
	const map =
		type['~kind'] === 'Object' ||
		(type.type === 'object' && 'properties' in type)
			? type.properties
			: isRecord(type)
				? type.patternProperties
				: undefined
	if (map !== undefined) {
		for (const k of Object.keys(map))
			if (hasCodecWalk(ctx, map[k], visited)) return true
		return (
			isObj(type.additionalProperties) &&
			hasCodecWalk(ctx, type.additionalProperties, visited)
		)
	}
	if (isTuple(type))
		return type.items.some((t: any) => hasCodecWalk(ctx, t, visited))
	const variants = unionVariants(type)
	return (
		!!variants && variants.some((t: any) => hasCodecWalk(ctx, t, visited))
	)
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
	if (isIntersect(type))
		return defaultWalk(ctx, evaluateIntersect(ctx, type, false), def)
	if (isObject(type)) {
		if (!isObj(def)) return def
		const props = type.properties
		const known = keysOf(props)
		for (const k of known) {
			const p = props[k]
			const v = defaultWalk(ctx, p, def[k])
			if (v !== undefined || (!isOptional(p) && 'default' in p))
				def[k] = v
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
	if (variants)
		for (const inner of variants) {
			const res = defaultWalk(ctx, inner, deepClone(def))
			if (SchemaCheck(ctx, inner, res)) return res
		}
	return def
}

export const Default: typeof DefaultType = w3(defaultWalk)

// ------------------------------------------------------------------
// Clean
// ------------------------------------------------------------------

function cleanWalk(ctx: Record<string, any>, type: any, value: any): any {
	if (!isObj(type)) return value
	if (isArray(type))
		return isArr(value) ? value.map((v) => cleanWalk(ctx, type.items, v)) : value
	if (isRefLike(type)) {
		const r = deref(ctx, type)
		return r ? cleanWalk(r[0], r[1], value) : value
	}
	if (isIntersect(type))
		return cleanWalk(ctx, evaluateIntersect(ctx, type, true), value)
	if (isObject(type) || isRecord(type)) {
		if (!isPlainObj(value)) return value
		const ap = type.additionalProperties
		const props = isObject(type) ? type.properties : undefined
		const patterns = props ? undefined : getPatterns(type)
		for (const k of keysOf(value)) {
			const sub = props
				? hasOwn(props, k) && isObj(props[k])
					? props[k]
					: undefined
				: matchPattern(patterns!, k)
			if (sub) value[k] = cleanWalk(ctx, sub, value[k])
			else if (
				ap === true ||
				(isObj(ap) && SchemaCheck(ctx, ap, value[k]))
			)
				value[k] = cleanWalk(ctx, ap, value[k])
			else delete value[k]
		}
		return value
	}
	if (isTuple(type)) {
		if (!isArr(value)) return value
		const len = Math.min(value.length, type.items.length)
		for (let i = 0; i < len; i++)
			value[i] = cleanWalk(ctx, type.items[i], value[i])
		return value.length > len ? value.slice(0, len) : value
	}
	const variants = unionVariants(type)
	if (variants)
		for (const s of variants) {
			const cleaned = cleanWalk(ctx, s, deepClone(value))
			if (SchemaCheck(ctx, s, cleaned)) return cleaned
		}
	return value
}

export const Clean: typeof CleanType = w3((c, t, v) =>
	cleanWalk(c, maybeSort(t), v)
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
	if (isArray(type))
		return (isArr(value) ? value : [value]).map((v) =>
			convertWalk(ctx, type.items, v)
		)
	if (isRefLike(type)) {
		const r = deref(ctx, type)
		return r ? convertWalk(r[0], r[1], value) : value
	}
	if (isIntersect(type))
		return convertWalk(ctx, evaluateIntersect(ctx, type, false), value)
	if (isObject(type) || isRecord(type)) {
		if (!isPlainObj(value)) return value
		const props = isObject(type) ? type.properties : undefined
		const patterns = props ? undefined : getPatterns(type)
		const ap = isObj(type.additionalProperties)
			? type.additionalProperties
			: undefined
		for (const k of keysOf(value)) {
			if (props && hasOwn(props, k)) {
				const prop = props[k]
				if (isOptional(prop) && value[k] === undefined) continue
				value[k] = convertWalk(ctx, prop, value[k])
			} else {
				const m = (patterns && matchPattern(patterns, k)) ?? ap
				if (m) value[k] = convertWalk(ctx, m, value[k])
			}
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
		if (variants.some((s) => SchemaCheck(ctx, s, value))) return value
		for (const s of variants) {
			const c = convertWalk(ctx, s, deepClone(value))
			if (SchemaCheck(ctx, type, c)) return c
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
			: type['~codec'].encode(value)
		: value

function codecWalk(
	isDecode: boolean,
	ctx: Record<string, any>,
	type: any,
	value: any
): any {
	if (!isObj(type)) return value

	if (isRefLike(type)) {
		const cyclic = isObj(type.$defs)
		const v = isDecode || cyclic ? value : runCodec(false, type, value)
		const r = deref(ctx, type)
		const res = r ? codecWalk(isDecode, r[0], r[1], v) : v
		return isDecode || cyclic ? runCodec(isDecode, type, res) : res
	}

	const variants = unionVariants(type)
	if (variants) {
		if (isDecode) {
			for (const s of variants)
				if (SchemaCheck(ctx, s, value))
					return runCodec(true, type, codecWalk(true, ctx, s, value))
			return value
		}
		const ext = runCodec(false, type, value)
		for (const s of variants) {
			const variant = codecWalk(false, ctx, s, deepClone(ext))
			if (SchemaCheck(ctx, s, variant)) return variant
		}
		return ext
	}

	let out = isDecode ? value : runCodec(false, type, value)

	if (isArray(type) || isTuple(type)) {
		if (!isArr(out)) return out
		const tup = isTuple(type)
		const len = tup ? Math.min(type.items.length, out.length) : out.length
		for (let i = 0; i < len; i++)
			out[i] = codecWalk(
				isDecode,
				ctx,
				tup ? type.items[i] : type.items,
				out[i]
			)
	} else if (isIntersect(type)) {
		if (type.allOf.length) {
			const interiors = type.allOf.map((s: any) =>
				codecWalk(isDecode, ctx, s, cleanWalk(ctx, s, deepClone(out)))
			)
			out = interiors.every(isPlainObj)
				? Object.assign({}, ...interiors)
				: (interiors.find((x: unknown) => !deepEqual(out, x)) ?? out)
		}
	} else if (isObject(type)) {
		if (!isPlainObj(out)) return out
		const props = type.properties
		for (const k of keysOf(props)) {
			const prop = props[k]
			if (
				!hasOwn(out, k) ||
				(isOptional(prop) && out[k] === undefined)
			)
				continue
			out[k] = codecWalk(isDecode, ctx, prop, out[k])
		}
	} else if (isRecord(type)) {
		if (!isPlainObj(out)) return out
		const patterns = getPatterns(type)
		for (const k of keysOf(out)) {
			const m = matchPattern(patterns, k)
			if (m) out[k] = codecWalk(isDecode, ctx, m, out[k])
		}
	}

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
		convertWalk(ctx, type, defaultWalk(ctx, type, value))
	)
	if (!SchemaCheck(ctx, type, v))
		throw new ValueAssertError(source, v, SchemaErrors(ctx, type, v)[1])
	return v
}

export const DecodeUnsafe = ((c: any, t: any, v: unknown) =>
	codecWalk(true, c, maybeSort(t), v)) as typeof DecodeUnsafeType
export const EncodeUnsafe = ((c: any, t: any, v: unknown) =>
	codecWalk(false, c, maybeSort(t), v)) as typeof EncodeUnsafeType
export const Decode: typeof DecodeType = w3((c, t, v) =>
	DecodeUnsafe(c, t, normalizeAndAssert('Decode', c, t, deepClone(v)))
)
export const Encode: typeof EncodeType = w3((c, t, v) =>
	normalizeAndAssert('Encode', c, t, EncodeUnsafe(c, t, deepClone(v)))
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
		return createWalk(ctx, evaluateIntersect(ctx, type, false))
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
					Object.assign(this, inst)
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
			: SchemaErrors(this.context, this.schema, v)[1]
	}
	Clean(v: unknown) {
		return cleanWalk(this.context, maybeSort(this.schema), v)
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
