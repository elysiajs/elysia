import { Default } from '../typebox-value'
import type { TSchema } from 'typebox/type'

import { EmptyObject, nullObject } from '../../utils'
import { schemaSome } from './clean-safe'
import { isProduction } from '../../universal/is-production'

type DefaultCloner = () => unknown
type ObjectDefaultMerger = (
	value: Record<string, unknown>
) => Record<string, unknown>

const isBailKind = (k: unknown) =>
	k === 'Union' ||
	k === 'Intersect' ||
	k === 'Ref' ||
	k === 'This' ||
	k === 'Cyclic'

const isObjSchema = (n: any) => n['~kind'] === 'Object' || n.type === 'object'

const someCond = (node: any, test: (n: any) => boolean) =>
	schemaSome(node, test, undefined, undefined, true)

function isPrecomputeSafe(schema: any, depth = 0) {
	if (!schema || typeof schema !== 'object') return true
	if (isBailKind(schema['~kind']) || schema['~codec'] || schema['~refine'])
		return false

	// Nested Object without its own default = not preallocatable.
	if (depth > 0 && isObjSchema(schema))
		if (schema.default === undefined || nestedOwnDefaultDiverges(schema))
			return false

	for (const map of [schema.properties, schema.patternProperties])
		if (map)
			for (const key in map)
				if (
					Object.hasOwn(map, key) &&
					!isPrecomputeSafe(map[key], depth + 1)
				)
					return false

	if (schema.items) {
		if (Array.isArray(schema.items)) {
			for (const v of schema.items)
				if (!isPrecomputeSafe(v, depth + 1)) return false
		} else if (!isPrecomputeSafe(schema.items, depth + 1)) return false
	}

	if (
		typeof schema.additionalProperties === 'object' &&
		!isPrecomputeSafe(schema.additionalProperties, depth + 1)
	)
		return false

	return true
}

// Nested Object with `default` is precompute-safe only when default agrees
// field by field, with the defaults its children would fill in
function nestedOwnDefaultDiverges(objectSchema: any) {
	const own = objectSchema.default
	if (!isRecord(own)) return false

	const props = objectSchema.properties
	if (!props) return false

	for (const key in props) {
		const child = props[key]
		if (!child || typeof child !== 'object') continue

		if ('default' in child) {
			if (
				!Object.hasOwn(own, key) ||
				stableStringify(own[key]) !== stableStringify(child.default)
			)
				return true
		} else if (isObjSchema(child)) {
			if (Object.hasOwn(own, key)) {
				if (nestedOwnDefaultDiverges({ ...child, default: own[key] }))
					return true
			} else if (hasDefaultBelow(child)) return true
		}
	}

	return false
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
	v !== null && typeof v === 'object' && !Array.isArray(v)

// recursive merge precompute default
export function applyPrecomputed(
	defaults: Record<string, unknown>,
	value: Record<string, unknown>
): Record<string, unknown> {
	const out: Record<string, unknown> = new EmptyObject()

	// clone in case of a shared reference default value
	for (const k in defaults) {
		if (!Object.hasOwn(defaults, k)) continue
		const d = defaults[k]
		const v = Object.hasOwn(value, k) ? value[k] : undefined

		if (v === undefined)
			out[k] =
				d !== null && typeof d === 'object' ? structuredClone(d) : d
		else if (isRecord(v) && isRecord(d)) out[k] = applyPrecomputed(d, v)
		else out[k] = v
	}

	for (const k in value) {
		if (!Object.hasOwn(value, k) || Object.hasOwn(defaults, k)) continue

		const v = value[k]
		if (v !== undefined) out[k] = v
	}

	return out
}

// `conditional`: a default/ref under if/then/else must still decline precompute
const subtreeHasDefault = (node: any) => someCond(node, (n) => 'default' in n)

const hasDefaultBelow = (node: any) =>
	someCond(node, (n) => n !== node && 'default' in n)

// TypeBox's Default() treats inherited Object.prototype members as present
// values while our merger only reads own keys, so the build-time probe can't
// compare them
const hasPrototypeShadowedDefault = (node: any) =>
	someCond(node, (n) => {
		const properties = n.properties
		if (!properties) return false

		for (const key in properties)
			if (
				Object.hasOwn(properties, key) &&
				Object.hasOwn(Object.prototype, key) &&
				subtreeHasDefault(properties[key])
			)
				return true

		return false
	})

const hasUnemittableDefaultValue = (node: any) =>
	someCond(node, (n) => 'default' in n && !isEmittable(n.default, undefined, true))

const containsRefLike = (node: any) =>
	someCond(
		node,
		(n) =>
			n.$ref !== undefined ||
			n['~kind'] === 'Ref' ||
			n['~kind'] === 'This' ||
			n['~kind'] === 'Cyclic'
	)

function structuralPreallocatable(schema: any, depth = 0) {
	if (!schema || typeof schema !== 'object') return true

	if (
		!(
			isObjSchema(schema) &&
			!schema['~codec'] &&
			!schema['~refine'] &&
			!Array.isArray(schema.anyOf) &&
			!Array.isArray(schema.allOf) &&
			!Array.isArray(schema.oneOf) &&
			schema.$ref === undefined &&
			schema.if === undefined &&
			schema.not === undefined
		)
	) {
		const ownKey =
			'default' in schema ? stableStringify(schema.default) : undefined

		return !someCond(
			schema,
			(n) =>
				n !== schema &&
				'default' in n &&
				(ownKey === undefined || stableStringify(n.default) !== ownKey)
		)
	}

	if (depth > 0 && schema.default === undefined && hasDefaultBelow(schema))
		return false

	if (
		typeof schema.additionalProperties === 'object' &&
		subtreeHasDefault(schema.additionalProperties)
	)
		return false

	if (schema.patternProperties)
		for (const k in schema.patternProperties)
			if (subtreeHasDefault(schema.patternProperties[k])) return false

	if (schema.properties)
		for (const k in schema.properties)
			if (!structuralPreallocatable(schema.properties[k], depth + 1))
				return false

	return true
}

// `constructor` and `prototype` are inert when emitted through quoted keys and
// bracket assignment. `__proto__` is special object-literal setter syntax.
const isUnsafeEmittedKey = (key: string) => key === '__proto__'

function emitLiteral(
	v: unknown,
	seen: Set<unknown> = new Set(),
	top = false
): string | undefined {
	if (v === undefined) return top ? 'undefined' : undefined
	if (v === null) return 'null'

	const t = typeof v
	if (t === 'number')
		return Number.isFinite(v as number) && !Object.is(v, -0)
			? JSON.stringify(v)
			: undefined
	if (t === 'string' || t === 'boolean') return JSON.stringify(v)
	if (t !== 'object' || seen.has(v)) return

	seen.add(v)
	try {
		if (Array.isArray(v)) {
			if (Object.getOwnPropertySymbols(v).length) return
			const values: string[] = []
			for (let i = 0; i < v.length; i++) {
				if (!(i in v)) return
				const item = emitLiteral(v[i], seen)
				if (item === undefined) return
				values.push(item)
			}

			return '[' + values.join(',') + ']'
		}

		const proto = Object.getPrototypeOf(v)
		if (
			(proto !== Object.prototype && proto !== null) ||
			Object.getOwnPropertySymbols(v).length
		)
			return
		const keys = Object.keys(v)
		if (Object.getOwnPropertyNames(v).length !== keys.length) return

		const entries: string[] = []
		for (const k of keys) {
			const d = Object.getOwnPropertyDescriptor(v, k)
			if (
				!d ||
				d.get ||
				d.set ||
				!d.enumerable ||
				isUnsafeEmittedKey(k)
			)
				return
			const val = emitLiteral((v as Record<string, unknown>)[k], seen)
			if (val === undefined) return
			entries.push(JSON.stringify(k) + ':' + val)
		}

		return '{' + entries.join(',') + '}'
	} finally {
		seen.delete(v)
	}
}

export function isEmittable(
	v: unknown,
	seen: Set<unknown> = new Set(),
	top = false
): boolean {
	return emitLiteral(v, seen, top) !== undefined
}

export function buildDefaultClonerSource(value: unknown) {
	const expression = emitLiteral(value, new Set(), true)
	if (expression === undefined) return

	return `function(){return ${expression}}`
}

const OBJ_GUARD =
	"if(v===null||typeof v!=='object'||Array.isArray(v))return v;"
const isObjExpr = (v: string) =>
	`${v}!==null&&typeof ${v}==='object'&&!Array.isArray(${v})`

interface MergeAcc {
	temps: string
	body: string
	guard: string[]
	handled: string[]
	n: number
}

function appendMergeField(
	acc: MergeAcc,
	key: string,
	absent: string | undefined,
	child: string,
	isObject: boolean
) {
	acc.handled.push(key)
	const access = JSON.stringify(key)
	const i = acc.n++
	const val = `_v${i}`
	acc.temps += `const ${val}=Object.hasOwn(v,${access})?v[${access}]:undefined;`
	let rhs = val

	if (child) {
		const tmp = `_t${i}`
		acc.temps += `const ${tmp}=${isObject ? isObjExpr(val) : `Array.isArray(${val})`}?${child}(${val}):${val};`
		acc.guard.push(
			absent === undefined
				? `(${val}!==undefined&&${tmp}!==${val})`
				: `(${val}===undefined||${tmp}!==${val})`
		)
		rhs = tmp
	} else if (absent !== undefined) acc.guard.push(`${val}===undefined`)

	acc.body +=
		absent === undefined
			? `if(${val}!==undefined)out[${access}]=${rhs};`
			: `out[${access}]=${val}===undefined?${absent}:${rhs};`
}

function emitObjectMergeFn(name: string, acc: MergeAcc) {
	const fastPath = acc.guard.length
		? `if(!(${acc.guard.join('||')}))return v;`
		: ''
	let rest =
		'for(const k in v){if(!Object.hasOwn(v,k))continue;x=v[k];if(x!==undefined'
	for (const key of acc.handled) rest += `&&k!==${JSON.stringify(key)}`
	rest += ')out[k]=x}return out'

	return `function ${name}(v){${OBJ_GUARD}${acc.temps}${fastPath}const out=Object.create(null);let x;${acc.body}${rest}}`
}

const newAcc = (): MergeAcc => ({
	temps: '',
	body: '',
	guard: [],
	handled: [],
	n: 0
})

const wrapHelpers = (helpers: string[], root: string) =>
	`(function(){${helpers.join(';')};return ${root}})()`

function buildObjectMergeFunction(
	defaults: Record<string, unknown>,
	helpers: string[]
) {
	const idx = helpers.length
	const name = `_m${idx}`
	helpers.push('')

	const acc = newAcc()

	for (const key of Object.keys(defaults)) {
		const d = defaults[key]
		const value = emitLiteral(d)
		if (value === undefined) return

		const nested = isRecord(d) ? buildObjectMergeFunction(d, helpers) : ''
		if (nested === undefined) return

		appendMergeField(acc, key, value, nested, true)
	}

	helpers[idx] = emitObjectMergeFn(name, acc)

	return name
}

export function buildObjectDefaultMergeSource(
	defaults: Record<string, unknown>
) {
	if (!isEmittable(defaults, undefined, true)) return

	const helpers: string[] = []
	const root = buildObjectMergeFunction(defaults, helpers)
	return root ? wrapHelpers(helpers, root) : undefined
}

let compileFailures = 0

/**
 * How many emitted default-precompute sources have failed to compile.
 *
 * Build-time only. A non-zero count means codegen emitted source that
 * `Function()` rejected, so those routes silently fell back to the interpreted
 * default path — always a bug in this module, never a user error.
 */
export const precomputeCompileFailures = () => compileFailures

// Every caller checks that a source was emitted before reaching here, so a
// throw is never the "declined to emit" case — it is always a codegen bug.
function fromSource<T extends Function>(source: string) {
	try {
		// eslint-disable-next-line sonarjs/code-eval
		return Function(`return ${source}`)() as T
	} catch (error) {
		compileFailures++

		console.warn(
			'[Elysia] default precompute emitted source that does not compile; ' +
				'falling back to the interpreted default path. ' +
				'This is a bug, please report it:',
			error,
			// The source is developer-authored schema defaults, never request
			// data, but a default may still hold a sensitive literal — keep it
			// out of production logs, and truncate since nesting makes it grow.
			...(isProduction()
				? []
				: [
						'\nsource: ' +
							(source.length > 512
								? source.slice(0, 512) + '…'
								: source)
					])
		)
	}
}

export function createDefaultCloner(value: unknown) {
	const source = buildDefaultClonerSource(value)

	return source ? fromSource<DefaultCloner>(source) : undefined
}

export function createObjectDefaultMerger(defaults: Record<string, unknown>) {
	const source = buildObjectDefaultMergeSource(defaults)

	return source ? fromSource<ObjectDefaultMerger>(source) : undefined
}

// Compile a schema-driven merger source (`ms`) for the non-AOT runtime path, so
// it makes the exact same merge decision the frozen manifest baked.
export function createMergerFromSource(source: string) {
	return fromSource<(value: any) => any>(source)
}

type MergeCategory = 'identity' | 'object' | 'array' | 'bail'

function mergeCategory(node: any): MergeCategory {
	if (!node || typeof node !== 'object' || !subtreeHasDefault(node))
		return 'identity'
	if (node['~codec'] || node['~refine'] || isBailKind(node['~kind']))
		return 'bail'
	if (isObjSchema(node)) return 'object'
	if (
		(node['~kind'] === 'Array' || node.type === 'array') &&
		node.items &&
		!Array.isArray(node.items) &&
		subtreeHasDefault(node.items)
	)
		return 'array'

	return 'identity'
}

function mergeExpression(
	schema: any,
	helpers: string[],
	memo: WeakMap<object, string>
) {
	const full = Default(schema, undefined)
	const child = emitMerger(schema, helpers, memo)
	if (child === undefined) return

	const absent = full === undefined ? undefined : emitLiteral(full)
	if (full !== undefined && absent === undefined) return

	return { absent, child, isObject: mergeCategory(schema) === 'object' }
}

function emitMerger(
	node: any,
	helpers: string[],
	memo: WeakMap<object, string> = new WeakMap()
) {
	if (memo.has(node)) return memo.get(node)!

	const category = mergeCategory(node)
	if (category === 'identity') return ''
	if (category === 'bail') return

	const idx = helpers.length
	const name = `_d${idx}`
	helpers.push('')
	memo.set(node, name)

	if (category === 'object') {
		const props = node.properties ?? nullObject()
		const acc = newAcc()

		for (const key in props) {
			if (!Object.hasOwn(props, key)) continue
			const ps = props[key]
			if (!subtreeHasDefault(ps)) continue
			if (isUnsafeEmittedKey(key)) return

			const expr = mergeExpression(ps, helpers, memo)
			if (!expr) return

			appendMergeField(acc, key, expr.absent, expr.child, expr.isObject)
		}

		if (!acc.handled.length) {
			helpers.pop()
			return ''
		}

		helpers[idx] = emitObjectMergeFn(name, acc)
		return name
	}

	const expr = mergeExpression(node.items, helpers, memo)
	if (!expr) return

	const present =
		expr.child === ''
			? 'e'
			: `(${expr.isObject ? isObjExpr('e') : 'Array.isArray(e)'}?${expr.child}(e):e)`

	if (expr.absent === undefined && present === 'e') {
		helpers.pop()
		return ''
	}

	helpers[idx] =
		`function ${name}(v){if(!Array.isArray(v))return v;` +
		`const o=new Array(v.length);let e;` +
		`for(let i=0;i<v.length;i++){e=v[i];o[i]=e===undefined?${expr.absent ?? 'undefined'}:${present}}return o}`

	return name
}

// Build-time differential probes (empty containers, sentinel fills) live in
// build-only `src/compile/aot-capture.ts`
export interface DefaultProbeImpl {
	validateMergeSource(schema: TSchema, source: string): boolean
	validateObjectDefault(
		schema: TSchema,
		pod: Record<string, unknown>
	): boolean
}

let probeImpl: DefaultProbeImpl | undefined

export function setDefaultProbeImpl(impl: DefaultProbeImpl) {
	probeImpl = impl
}

function probe() {
	if (!probeImpl)
		throw new Error(
			'[Elysia] validating a preallocatable default requires the ' +
				'build-only AOT capture module (src/compile/aot-capture)'
		)

	return probeImpl
}

export function stableStringify(v: unknown): string {
	if (v === undefined) return '\0u'
	if (Object.is(v, -0)) return '-0'
	if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? '\0u'
	if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']'

	return (
		'{' +
		Object.keys(v)
			.sort()
			.map(
				(k) =>
					JSON.stringify(k) +
					':' +
					stableStringify((v as Record<string, unknown>)[k])
			)
			.join(',') +
		'}'
	)
}

// ? build-time, check if a default is preallocatable (emittable, JSON-serializable)
export function verifyPreallocatableDefault(schema: TSchema, validate = true) {
	if (hasUnemittableDefaultValue(schema)) return
	const ownDefaultSemantics = hasPrototypeShadowedDefault(schema)

	// preallocated default
	let pd: unknown
	// preallocatable object default raw
	let podRaw: unknown

	try {
		pd = Default(schema, undefined)
		podRaw = Default(schema, nullObject())

		if (ownDefaultSemantics) {
			const rootDefault = (schema as any).default
			const source =
				Object.hasOwn(schema, 'default') && isRecord(rootDefault)
					? rootDefault
					: pd

			if (isRecord(source) && isRecord(podRaw))
				pd = structuredClone(applyPrecomputed(podRaw, source))
		}
	} catch {
		return
	}

	const rootIsObject = isObjSchema(schema)

	const pod =
		rootIsObject &&
		isRecord(podRaw) &&
		// empty pod = no present-object defaults → passthrough, not a no-op copy
		Object.keys(podRaw).length !== 0
			? podRaw
			: undefined

	if (containsRefLike(schema)) return

	if (
		!isEmittable(pd, undefined, true) ||
		(pod !== undefined && !isEmittable(pod, undefined, true))
	)
		return

	const nullDefault = isPrecomputeSafe(schema as any)

	let ms: string | undefined
	const category = mergeCategory(schema)
	if (category === 'object' || category === 'array') {
		const helpers: string[] = []
		const root = emitMerger(schema, helpers)
		if (root) ms = wrapHelpers(helpers, root)
	}

	if (
		ms !== undefined &&
		validate &&
		!(ownDefaultSemantics
			? createMergerFromSource(ms)
			: probe().validateMergeSource(schema, ms))
	)
		ms = undefined

	if (!nullDefault && ms === undefined) {
		if (!rootIsObject) return
		if (!structuralPreallocatable(schema as any)) return

		if (
			validate &&
			!ownDefaultSemantics &&
			pod !== undefined &&
			!probe().validateObjectDefault(schema, pod)
		)
			return
	}

	return { pd, pn: nullDefault, pod, ms }
}
