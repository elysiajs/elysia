import type { TSchema } from 'typebox/type'
import type { Validator as BaseTypeBoxValidator } from 'typebox/schema'

import { isBuiltinCoercions, type CoerceOption } from '../coerce'
import { ELYSIA_TYPES } from '../constants'

import { nullObject, evictOldestHalf } from '../../utils'
import { isCloudflareWorker } from '../../constants'

const DEFAULT_CACHE_LIMIT = 1024
const DEFAULT_GC_TIME = 1 * 60 * 1000

export interface SchemaMeta {
	// A codec or an opaque node, eg. Refine function, may only be served by identity
	special: boolean
	hasRef: boolean
	hasFileType: boolean
	hasBodyCoerce: boolean
	// Byte-identical to `JSON.stringify(schema, serializeKey)`
	key: string | undefined
}

const fnIds = new WeakMap<Function, number>()
let nextFnId = 0

export function fnKey(fn: Function) {
	let id = fnIds.get(fn)
	if (id === undefined) fnIds.set(fn, (id = ++nextFnId))

	return '<fn:' + id + '>'
}

// eslint-disable-next-line no-control-regex
const needsEscape = /["\\\u0000-\u001f\ud800-\udfff]/

const quote = (value: string) =>
	needsEscape.test(value) ? JSON.stringify(value) : '"' + value + '"'

// `t.Cyclic` closes its loop through a `$ref` string, never an object edge
const MAX_DEPTH = 512

interface WalkState {
	isOpaque: boolean
	hasRef: boolean
	hasFileType: boolean
	hasBodyCoerce: boolean
	hasCodec: boolean
	buildKey: boolean
	forceKey: boolean
	depth: number
}

function walk(
	value: any,
	key: string | number,
	state: WalkState,
	root = false
) {
	if (value !== null && typeof value === 'object') {
		const elyTyp = value['~elyTyp']
		const proto = Object.getPrototypeOf(value)

		if (
			!state.isOpaque &&
			(value['~refine'] ||
				elyTyp === ELYSIA_TYPES.NoValidate ||
				// enumerable keys can not describe an instance: a RegExp
				// `pattern` keys as `{}` whatever it matches, and a `toJSON`
				// only says how it prints
				(proto !== Object.prototype &&
					proto !== null &&
					proto !== Array.prototype))
		) {
			state.isOpaque = true
			// the structural key is dead the moment the schema is opaque
			if (!state.forceKey) state.buildKey = false
		}

		if (!state.hasRef && value['$ref']) state.hasRef = true

		if (
			!state.hasFileType &&
			(elyTyp === ELYSIA_TYPES.File || elyTyp === ELYSIA_TYPES.Files)
		)
			state.hasFileType = true

		if (!state.hasBodyCoerce) {
			const kind = value['~kind']
			if (
				kind === 'Integer' ||
				(root &&
					(kind === 'Number' ||
						kind === 'Boolean' ||
						kind === 'Cyclic'))
			)
				state.hasBodyCoerce = true
		}

		if (!state.hasCodec) {
			const codec = value['~codec']
			if (
				codec !== null &&
				typeof codec === 'object' &&
				'encode' in codec &&
				'decode' in codec
			) {
				state.hasCodec = true
				if (!state.forceKey) state.buildKey = false
			}
		}

		const toJSON = value.toJSON
		if (typeof toJSON === 'function')
			value = toJSON.call(value, typeof key === 'number' ? '' + key : key)
	}

	if (typeof value === 'function')
		return state.buildKey ? quote(fnKey(value)) : ''

	if (value !== null && typeof value === 'object') {
		if (
			value instanceof Number ||
			value instanceof String ||
			value instanceof Boolean
		)
			value = value.valueOf()
		else {
			if (++state.depth > MAX_DEPTH)
				throw new TypeError('Converting circular structure to JSON')

			const optional = value['~optional'] === true
			const serialized =
				!optional && Array.isArray(value)
					? walkArray(value, state, root)
					: walkObject(value, state, optional, root)

			state.depth--

			return serialized
		}
	} else if (value === null) return 'null'

	switch (typeof value) {
		case 'string':
			return state.buildKey ? quote(value) : ''

		case 'number':
			return state.buildKey ? (isFinite(value) ? '' + value : 'null') : ''

		case 'boolean':
			return value ? 'true' : 'false'

		case 'bigint':
			return state.buildKey ? quote(value + 'n') : ''

		default:
			return
	}
}

function walkObject(
	value: any,
	state: WalkState,
	optional: boolean,
	root: boolean
): string {
	// `join` builds a flat string; a `+=` key stays a rope whose fibers the
	// meta cache would pin for the schema's lifetime
	const parts = ['{']
	let emittedOptional = false

	for (const key in value) {
		if (!optional && !Object.hasOwn(value, key)) continue
		if (key === '~optional') emittedOptional = true

		const piece = walk(
			value[key],
			key,
			state,
			root && (key === 'anyOf' || key === 'oneOf' || key === 'allOf')
		)
		if (piece === undefined) continue

		if (state.buildKey) {
			if (parts.length > 1) parts.push(',')
			parts.push(quote(key), ':', piece)
		}
	}

	if (optional && !emittedOptional && state.buildKey) {
		if (parts.length > 1) parts.push(',')
		parts.push('"~optional":true')
	}

	parts.push('}')

	return parts.join('')
}

function walkArray(value: any[], state: WalkState, root: boolean): string {
	const parts = ['[']

	for (let i = 0; i < value.length; i++) {
		const piece = walk(value[i], i, state, root)

		if (state.buildKey) {
			if (i) parts.push(',')
			parts.push(piece === undefined ? 'null' : piece)
		}
	}

	parts.push(']')

	return parts.join('')
}

export function computeSchemaMeta(
	schema: TSchema,
	forceKey: boolean
): SchemaMeta {
	const state: WalkState = {
		isOpaque: false,
		hasRef: false,
		hasFileType: false,
		hasBodyCoerce: false,
		hasCodec: false,
		forceKey,
		buildKey: true,
		depth: 0
	}

	const key = walk(schema, '', state, true)
	const special = state.hasCodec || state.isOpaque

	return {
		special,
		hasRef: state.hasRef,
		hasFileType: state.hasFileType,
		hasBodyCoerce: state.hasBodyCoerce || state.hasRef,
		key: forceKey ? key : special ? '' : key
	}
}

export const mayHaveFileType = (schema: object) =>
	!('~standard' in schema) &&
	TypeBoxValidatorCache.meta(schema as TSchema).hasFileType

type ClearWeak = (ref: WeakRef<TypeBoxValidatorCache>) => void
let clearWeak: ClearWeak | undefined

type Coercions = CoerceOption[] | {}
// Mutable box: `#cache` and `#referenceCache` alias the same Bucket, so
// promoting from inline 1-entry `{ k, v }` to `WeakMap` happens in place.
// User-supplied coercions arrays always use `WeakMap` so they stay GC-able.
interface Bucket {
	k?: Coercions
	v?: BaseTypeBoxValidator
	m?: WeakMap<Coercions, BaseTypeBoxValidator>
}

interface RefEntry {
	n?: string
	b?: Bucket
	m?: Map<string, Bucket>
}

const EMPTY: Coercions = nullObject()

const makeBucket = (c: Coercions, v: BaseTypeBoxValidator): Bucket =>
	c === EMPTY || isBuiltinCoercions(c)
		? { k: c, v }
		: { m: new WeakMap([[c, v]]) }

const bucketHas = (b: Bucket, c: Coercions) => (b.m ? b.m.has(c) : b.k === c)

const bucketGet = (b: Bucket, c: Coercions) =>
	b.m ? b.m.get(c) : b.k === c ? b.v : undefined

const bucketSet = (b: Bucket, c: Coercions, v: BaseTypeBoxValidator) => {
	if (b.m) b.m.set(c, v)
	else if (b.k === c) b.v = v
	else {
		b.m = new WeakMap([
			[b.k!, b.v!],
			[c, v]
		])
		b.k = b.v = undefined
	}
}

const getRefBucket = (e: RefEntry | undefined, n: string) =>
	e && (e.m ? e.m.get(n) : e.n === n ? e.b : undefined)

const touch = <K, V>(map: Map<K, V>, key: K, value: V) => {
	if (map.size >= DEFAULT_CACHE_LIMIT) {
		map.delete(key)
		map.set(key, value)
	}
}

const modelsIds = new WeakMap<object, number>()
let nextModelsId = 0
let lastSchema: TSchema | undefined
let lastMeta: SchemaMeta | undefined
let metaCache = new WeakMap<TSchema, SchemaMeta>()

const modelsToken = (models: object | undefined, hasRef: boolean): string => {
	if (!hasRef || !models) return ''

	let id = modelsIds.get(models)
	if (id === undefined) modelsIds.set(models, (id = ++nextModelsId))
	return '@m' + id
}

export class TypeBoxValidatorCache {
	#cache = new Map<string, Bucket>()

	#referenceCache = new WeakMap<TSchema, RefEntry>()

	#gc: ReturnType<typeof setTimeout> | undefined
	#gcTime: number

	static meta(schema: TSchema): SchemaMeta {
		if (lastSchema === schema && lastMeta) return lastMeta

		let meta = metaCache.get(schema)
		if (!meta) metaCache.set(schema, (meta = computeSchemaMeta(schema, false)))

		lastSchema = schema
		lastMeta = meta

		return meta
	}

	constructor(gcTime: number = DEFAULT_GC_TIME) {
		this.#gcTime = gcTime
	}

	get(
		schema: TSchema,
		coercions: Coercions = EMPTY,
		normalize = '',
		models?: object
	) {
		const meta = TypeBoxValidatorCache.meta(schema)
		normalize += modelsToken(models, meta.hasRef)

		const entry = this.#referenceCache.get(schema)
		const refBucket = getRefBucket(entry, normalize)
		if (refBucket && bucketHas(refBucket, coercions)) {
			if (entry!.m) touch(entry!.m, normalize, refBucket)
			return bucketGet(refBucket, coercions)
		}

		if (meta.special) return

		const key = meta.key + '\0' + normalize
		const bucket = this.#cache.get(key)
		if (bucket) {
			touch(this.#cache, key, bucket)
			return bucketGet(bucket, coercions)
		}
	}

	#setRefBucket(schema: TSchema, normalize: string, cache: Bucket) {
		const e = this.#referenceCache.get(schema)
		if (!e) this.#referenceCache.set(schema, { n: normalize, b: cache })
		else if (e.m) {
			if (!e.m.has(normalize) && e.m.size >= DEFAULT_CACHE_LIMIT)
				evictOldestHalf(e.m)
			e.m.set(normalize, cache)
		} else if (e.n === normalize) e.b = cache
		else {
			e.m = new Map([
				[e.n!, e.b!],
				[normalize, cache]
			])
			e.n = e.b = undefined
		}
	}

	set(
		schema: TSchema,
		coercions: Coercions = EMPTY,
		validator?: BaseTypeBoxValidator,
		normalize = '',
		models?: object
	) {
		if (!isCloudflareWorker) {
			if (this.#gc) clearTimeout(this.#gc)

			// global-scope callback: a closure from this module pins the module
			// graph under `bun --hot` for gcTime; the arrow is the no-eval fallback
			this.#gc = setTimeout(
				(clearWeak ??= (() => {
					try {
						return Function('r', 'r.deref()?.clear()') as ClearWeak
					} catch {
						return (ref) => ref.deref()?.clear()
					}
				})()),
				this.#gcTime,
				new WeakRef(this)
			)
			;(this.#gc as any).unref?.()
		}

		const meta = TypeBoxValidatorCache.meta(schema)
		normalize += modelsToken(models, meta.hasRef)

		if (meta.special) {
			const existing = getRefBucket(
				this.#referenceCache.get(schema),
				normalize
			)
			if (existing) bucketSet(existing, coercions, validator!)
			else
				this.#setRefBucket(
					schema,
					normalize,
					makeBucket(coercions, validator!)
				)
			return
		}

		const key = meta.key + '\0' + normalize
		let cache = this.#cache.get(key)
		if (cache) {
			bucketSet(cache, coercions, validator!)
			const ref = getRefBucket(
				this.#referenceCache.get(schema),
				normalize
			)
			if (ref) {
				if (ref !== cache) bucketSet(ref, coercions, validator!)
			} else this.#setRefBucket(schema, normalize, cache)
			return
		}

		if (this.#cache.size >= DEFAULT_CACHE_LIMIT)
			evictOldestHalf(this.#cache)

		cache = makeBucket(coercions, validator!)
		this.#cache.set(key, cache)
		this.#setRefBucket(schema, normalize, cache)
	}

	clear() {
		if (this.#gc) {
			clearTimeout(this.#gc)
			this.#gc = undefined
		}

		this.#cache.clear()
		this.#referenceCache = new WeakMap()

		// the 1-slot fast path is process-wide now, so it has to be released here
		// or `clear()` will keep last schema alive on its own
		lastSchema = undefined
		lastMeta = undefined
		// a live schema would otherwise pin its serialized key forever
		metaCache = new WeakMap()
	}
}
