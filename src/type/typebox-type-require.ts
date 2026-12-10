import type * as TypeBoxType from 'typebox/type'
import type { Memory as MemoryNamespace } from 'typebox/system'

import { syncRequire } from './sync-require'

const STRING_KEY = '^.*$'
const NUMBER_KEY = '^-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?$'
const INTEGER_KEY = '^-?(?:0|[1-9][0-9]*)$'
const COMPLEX_MOD = new Set([
	'Deferred',
	'Call',
	'Dependent',
	'Constructor',
	'Rest'
])
const EVAL_BAIL = new Set([
	'Dependent',
	'Enum',
	'TemplateLiteral',
	'Union',
	'Deferred'
])
const NARROW_LEAF = new Set([
	'BigInt',
	'Boolean',
	'Integer',
	'Null',
	'Number',
	'String'
])
const NARROW_FLAGS = new Set(['~kind', '~optional', '~readonly'])
const LITERAL_BASE: Record<string, string> = {
	string: 'String',
	number: 'Number',
	boolean: 'Boolean'
}
const PRIMITIVES = [
	'BigInt',
	'Boolean',
	'Integer',
	'Null',
	'Number',
	'String',
	'Symbol',
	'Undefined',
	'Void'
]

const isArr = Array.isArray
const hasOwn = Object.hasOwn
const keysOf = Object.keys
const ownNames = Object.getOwnPropertyNames
const setOwn = (obj: Record<string, any>, k: string, v: any) =>
	k === '__proto__'
		? Object.defineProperty(obj, k, {
				value: v,
				enumerable: true,
				writable: true,
				configurable: true
			})
		: (obj[k] = v)
const isObj = (v: unknown): v is Record<string, any> =>
	typeof v === 'object' && v !== null
const isPlainObject = (s: any) =>
	isObj(s) && s['~kind'] === 'Object' && isObj(s.properties)
// a codec, refine, unsafe or Elysia marker changes what Evaluate keeps
const isNarrowable = (s: any) =>
	isObj(s) &&
	(NARROW_LEAF.has(s['~kind']) ||
		s['~kind'] === 'Literal' ||
		isPlainObject(s)) &&
	ownNames(s).every((k) => k[0] !== '~' || NARROW_FLAGS.has(k))
const literalBase = (s: any) => LITERAL_BASE[typeof s.const]
const isRefine = (v: any): boolean =>
	isObj(v) &&
	'~refine' in v &&
	isArr(v['~refine']) &&
	v['~refine'].every(
		(r: any) =>
			isObj(r) &&
			!isArr(r) &&
			typeof r.check === 'function' &&
			typeof r.error === 'function'
	)
const codecOf = (v: any) =>
	isObj(v) &&
	'~codec' in v &&
	isObj(v['~codec']) &&
	'encode' in v['~codec'] &&
	'decode' in v['~codec']
		? v['~codec']
		: null
const chainCodec = (
	prev: any,
	decode: (v: any) => any,
	encode: (v: any) => any
) => ({
	decode: prev ? (v: any) => decode(prev.decode(v)) : decode,
	encode: prev ? (v: any) => prev.encode(encode(v)) : encode
})

let fullType: typeof TypeBoxType | undefined

const tryLoadFullType = (): typeof TypeBoxType | undefined => {
	if (fullType !== undefined) return fullType
	try {
		const req = syncRequire(import.meta.url)
		if (req) return (fullType = req('typebox/type'))
	} catch {}
}

const loadFullType = (): typeof TypeBoxType => {
	const full = tryLoadFullType()
	if (full) return full
	throw new Error(
		"This TypeBox type builder isn't bundled in the lite type surface. Register full `typebox/type` via setupTypebox({ typebox: { type, system } }) or build with `aot(entry)`."
	)
}

function createLite(M: typeof MemoryNamespace): Record<string, any> {
	const Codec = (type: any) => ({
		Decode(decodeCb: (v: any) => any) {
			return {
				Encode(encodeCb: (v: any) => any) {
					return M.Update(
						type,
						{ '~codec': chainCodec(codecOf(type), decodeCb, encodeCb) },
						{}
					)
				}
			}
		}
	})

	const lite: Record<string, any> = {
		Any: (o?: any) => M.Create({ '~kind': 'Any' }, {}, o),
		Unknown: (o?: any) => M.Create({ '~kind': 'Unknown' }, {}, o),
		Never: (o?: any) => M.Create({ '~kind': 'Never' }, { not: {} }, o),
		This: (o?: any) => M.Create({ '~kind': 'This' }, { $ref: '#' }, o),
		Ref: (ref: string, o?: any) =>
			M.Create({ '~kind': 'Ref' }, { $ref: ref }, o),
		Array: (items: any, o?: any) =>
			M.Create({ '~kind': 'Array' }, { type: 'array', items }, o),
		Union: (anyOf: any, o?: any) =>
			M.Create({ '~kind': 'Union' }, { anyOf }, o),
		Intersect: (types: any, o?: any) =>
			M.Create({ '~kind': 'Intersect' }, { allOf: types }, o),
		Function: (parameters: any, returnType: any, o?: any) =>
			M.Create(
				{ '~kind': 'Function' },
				{ type: 'function', parameters, returnType },
				o
			),
		Rest: (type: any) =>
			M.Create({ '~kind': 'Rest' }, { type: 'rest', items: type }, {}),
		Tuple: (types: any[], o?: any) =>
			M.Create(
				{ '~kind': 'Tuple' },
				{
					type: 'array',
					additionalItems: false,
					items: types,
					minItems: types.length
				},
				o
			),
		Object(properties: Record<string, any>, o?: any) {
			const required = ownNames(properties).filter(
				(k) => !(isObj(properties[k]) && '~optional' in properties[k])
			)
			return M.Create(
				{ '~kind': 'Object' },
				required.length
					? { type: 'object', required, properties }
					: { type: 'object', properties },
				o
			)
		},
		Literal(value: any, o?: any) {
			const t = typeof value
			const type =
				t === 'bigint' || t === 'boolean' || t === 'string'
					? t
					: Number.isFinite(value)
						? 'number'
						: ''
			if (!type) {
				const err = new Error('Invalid Literal value')
				Object.defineProperty(err, 'cause', {
					value: { value },
					writable: false,
					configurable: false,
					enumerable: false
				})
				throw err
			}
			return M.Create({ '~kind': 'Literal' }, { type, const: value }, o)
		},
		Enum(value: any, o?: any) {
			const values =
				isObj(value) && !isArr(value)
					? ownNames(value)
							.filter((k) => isNaN(k as any))
							.map((k) => value[k])
					: value
			return M.Create({ '~kind': 'Enum' }, { enum: values }, o)
		},
		Cyclic($defs: Record<string, any>, $ref: string, o?: any) {
			const defs: Record<string, any> = {}
			for (const k of ownNames($defs))
				setOwn(defs, k, M.Update($defs[k], {}, { $id: k }))
			return M.Create({ '~kind': 'Cyclic' }, { $defs: defs, $ref }, o)
		},
		Optional: (type: any) => M.Update(type, { '~optional': true }, {}),
		Readonly: (type: any) => M.Update(type, { '~readonly': true }, {}),
		Unsafe: (schema: any) => M.Update(schema, { '~unsafe': null }, {}),
		Refine(...args: any[]) {
			const n = args.length
			if (n !== 2 && n !== 3) throw new Error('Invalid Arguments')
			const [type, check] = args
			const ref = {
				check,
				error: n === 3 ? args[2] : () => 'Refine Error'
			}
			return M.Update(
				type,
				{
					'~refine': isRefine(type)
						? [...type['~refine'], ref]
						: [ref]
				},
				{}
			)
		},
		Codec,
		Decode: (type: any, cb: (v: any) => any) =>
			Codec(type)
				.Decode(cb)
				.Encode(() => {
					throw new Error('Encode not implemented')
				}),
		Encode: (type: any, cb: (v: any) => any) =>
			Codec(type)
				.Decode(() => {
					throw new Error('Decode not implemented')
				})
				.Encode(cb)
	}

	for (const k of PRIMITIVES) {
		const type = k.toLowerCase()
		lite[k] = (o?: any) => M.Create({ '~kind': k }, { type }, o)
	}

	return lite
}

function extractKeys(indexer: any): string[] | null {
	if (isArr(indexer))
		return indexer.every((k) => typeof k === 'string') ? indexer : null
	if (!isObj(indexer)) return null
	if (indexer['~kind'] === 'Literal')
		return typeof indexer.const === 'string' ||
			typeof indexer.const === 'number'
			? [String(indexer.const)]
			: null
	if (indexer['~kind'] === 'Union' && isArr(indexer.anyOf)) {
		const out: string[] = []
		for (const m of indexer.anyOf) {
			const sub = extractKeys(m)
			if (!sub) return null
			out.push(...sub)
		}
		return out
	}
	return null
}

function optionsOf(node: Record<string, any>, exclude: string[]) {
	const out: Record<string, any> = {}
	for (const k of keysOf(node)) if (!exclude.includes(k)) out[k] = node[k]
	return out
}

function collectPlainObjects(nodes: any[], out: any[]): boolean {
	for (const m of nodes) {
		if (isObj(m) && m['~kind'] === 'Intersect' && isArr(m.allOf)) {
			if (!collectPlainObjects(m.allOf, out)) return false
		} else if (isPlainObject(m)) out.push(m)
		else return false
	}
	return true
}

function mergeObjects(objs: any[]): Record<string, any> | null {
	const props: Record<string, any> = {}
	for (const obj of objs)
		for (const k of keysOf(obj.properties)) {
			if (hasOwn(props, k)) return null
			setOwn(props, k, obj.properties[k])
		}
	return props
}

function flattenUnion(types: any[], out: any[] = []): any[] {
	for (const t of types)
		if (isObj(t) && t['~kind'] === 'Union' && isArr(t.anyOf))
			flattenUnion(t.anyOf, out)
		else out.push(t)
	return out
}

function childNodes(n: any): any[] {
	const k = n['~kind']
	if (k === 'Array') return [n.items]
	if (k === 'Object' && isObj(n.properties)) return Object.values(n.properties)
	if (k === 'Union' && isArr(n.anyOf)) return n.anyOf
	if (k === 'Intersect' && isArr(n.allOf)) return n.allOf
	if (k === 'Tuple' && isArr(n.items)) return n.items
	if (k === 'Record' && isObj(n.patternProperties))
		return Object.values(n.patternProperties)
	if (k === 'Function') return [...(n.parameters ?? []), n.returnType]
	return []
}

function hasComplex(n: any, seen: Set<unknown>): boolean {
	if (!isObj(n) || seen.has(n)) return false
	seen.add(n)
	return (
		COMPLEX_MOD.has(n['~kind']) ||
		'~immutable' in n ||
		childNodes(n).some((c) => hasComplex(c, seen))
	)
}

function isCyclicDef(
	stack: string[],
	decls: Record<string, any>,
	n: any
): boolean {
	if (!isObj(n)) return false
	if (n['~kind'] === 'Ref')
		return (
			stack.includes(n.$ref) ||
			(hasOwn(decls, n.$ref) &&
				isCyclicDef([...stack, n.$ref], decls, decls[n.$ref]))
		)
	return childNodes(n).some((c) => isCyclicDef(stack, decls, c))
}

function collectCyclicDeps(
	decls: Record<string, any>,
	n: any,
	deps: Set<string>
): void {
	if (!isObj(n)) return
	if (n['~kind'] === 'Ref') {
		if (!deps.has(n.$ref) && hasOwn(decls, n.$ref)) {
			deps.add(n.$ref)
			collectCyclicDeps(decls, decls[n.$ref], deps)
		}
		return
	}
	for (const c of childNodes(n)) collectCyclicDeps(decls, c, deps)
}

const descOf = (source: object, key: PropertyKey) => ({
	value: (source as any)[key],
	enumerable: Reflect.getOwnPropertyDescriptor(source, key)!.enumerable,
	writable: true,
	configurable: true
})

const fallback = (name: keyof typeof TypeBoxType, ...args: any[]) =>
	(loadFullType()[name] as any)(...args)

export const typeNamespace = (
	memory: typeof MemoryNamespace
): typeof TypeBoxType => {
	const lite = createLite(memory)

	// TypeBox Evaluate of one overlapping key, only for shapes checked against it
	const narrow = (a: any, b: any): any => {
		if (!isNarrowable(a) || !isNarrowable(b)) return null
		const ka = a['~kind']
		const kb = b['~kind']
		let r
		if (ka === 'Object' && kb === 'Object') {
			const props = evaluateProps([a, b])
			if (!props) return null
			r = lite.Object(props)
		} else if (ka === kb && (NARROW_LEAF.has(ka) || a.const === b.const))
			r = b
		else if (ka === 'Integer' && kb === 'Number') r = a
		else if (ka === 'Number' && kb === 'Integer') r = b
		else if (ka === 'Literal' && literalBase(a) === kb) r = a
		else if (kb === 'Literal' && literalBase(b) === ka) r = b
		else return null

		r = memory.Discard(r, ['~optional', '~readonly'])
		if ('~optional' in a && '~optional' in b) r = lite.Optional(r)
		if ('~readonly' in a && '~readonly' in b) r = lite.Readonly(r)
		return r
	}

	const evaluateProps = (objs: any[]): Record<string, any> | null => {
		const props: Record<string, any> = {}
		for (const obj of objs)
			for (const k of keysOf(obj.properties)) {
				const prop = hasOwn(props, k)
					? narrow(props[k], obj.properties[k])
					: obj.properties[k]
				if (!prop) return null
				setOwn(props, k, prop)
			}
		return props
	}

	const makeRecord = (pattern: string, value: any, options?: any) =>
		memory.Create(
			{ '~kind': 'Record' },
			{ type: 'object', patternProperties: { [pattern]: value } },
			options
		)

	const pickOrOmit =
		(isPick: boolean) => (schema: any, keys: any, options?: any) => {
			const list = extractKeys(keys)
			if (!isPlainObject(schema) || !list)
				return fallback(isPick ? 'Pick' : 'Omit', schema, keys, options)
			const set = new Set(list)
			const props: Record<string, any> = {}
			for (const k of keysOf(schema.properties))
				if (set.has(k) === isPick)
					setOwn(props, k, schema.properties[k])
			return lite.Object(props, options)
		}

	const mapProps =
		(name: 'Partial' | 'Required' | 'ReadonlyObject', fn: (p: any) => any) =>
		(schema: any, options?: any) => {
			if (!isPlainObject(schema)) return fallback(name, schema, options)
			const props: Record<string, any> = {}
			for (const k of keysOf(schema.properties))
				setOwn(props, k, fn(schema.properties[k]))
			return lite.Object(props, options)
		}

	const inst = (
		decls: Record<string, any>,
		visited: string[],
		n: any
	): any => {
		if (!isObj(n)) return n
		const k = n['~kind']
		const sub = (c: any) => inst(decls, visited, c)
		let next: any = n
		if (k === 'Ref') {
			if (!visited.includes(n.$ref) && hasOwn(decls, n.$ref))
				next = inst(decls, [...visited, n.$ref], decls[n.$ref])
		} else if (k === 'Array') {
			next = lite.Array(sub(n.items), optionsOf(n, ['type', 'items']))
		} else if (k === 'Object' && isObj(n.properties)) {
			const props: Record<string, any> = {}
			for (const pk of keysOf(n.properties))
				setOwn(props, pk, sub(n.properties[pk]))
			next = lite.Object(
				props,
				optionsOf(n, ['type', 'properties', 'required'])
			)
		} else if (k === 'Union' && isArr(n.anyOf)) {
			next = lite.Union(n.anyOf.map(sub), optionsOf(n, ['anyOf']))
		} else if (k === 'Intersect' && isArr(n.allOf)) {
			next = lite.Intersect(n.allOf.map(sub), optionsOf(n, ['allOf']))
		} else if (k === 'Tuple' && isArr(n.items)) {
			next = lite.Tuple(
				n.items.map(sub),
				optionsOf(n, ['type', 'items', 'minItems', 'additionalItems'])
			)
		} else if (k === 'Record' && isObj(n.patternProperties)) {
			const p = keysOf(n.patternProperties)[0]
			next = makeRecord(p, sub(n.patternProperties[p]))
		} else if (k === 'Function' && isArr(n.parameters)) {
			next = lite.Function(
				n.parameters.map(sub),
				sub(n.returnType),
				optionsOf(n, ['type', 'parameters', 'returnType'])
			)
		}
		if (next !== n) {
			if ('~optional' in n) next = lite.Optional(next)
			if ('~readonly' in n) next = lite.Readonly(next)
		}
		return next
	}

	const liteHelpers: Record<string, any> = {
		Omit: pickOrOmit(false),
		Pick: pickOrOmit(true),
		Partial: mapProps('Partial', lite.Optional),
		Required: mapProps('Required', (p) => memory.Discard(p, ['~optional'])),
		ReadonlyObject: mapProps('ReadonlyObject', lite.Readonly),

		Composite(left: any, right: any, options?: any) {
			const props =
				isPlainObject(left) &&
				isPlainObject(right) &&
				mergeObjects([left, right])
			return props
				? lite.Object(props, options)
				: fallback('Composite', left, right, options)
		},

		Evaluate(schema: any, options?: any) {
			if (!isObj(schema)) return schema
			const kind = schema['~kind']
			if (kind === 'Intersect' && isArr(schema.allOf)) {
				const objs: any[] = []
				if (
					schema.allOf.length &&
					collectPlainObjects(schema.allOf, objs)
				) {
					if (objs.length === 1)
						return memory.Update(objs[0], {}, options ?? {})
					const props = evaluateProps(objs)
					if (props) return lite.Object(props, options)
				}
				return fallback('Evaluate', schema, options)
			}
			if (EVAL_BAIL.has(kind)) return fallback('Evaluate', schema, options)
			return options ? memory.Update(schema, {}, options) : schema
		},

		Record(key: any, value: any, options?: any) {
			if (!isObj(key)) return fallback('Record', key, value, options)
			const kind = key['~kind']
			if (kind === 'String')
				return makeRecord(
					hasOwn(key, 'pattern') &&
						(typeof key.pattern === 'string' ||
							key.pattern instanceof RegExp)
						? key.pattern.toString()
						: STRING_KEY,
					value,
					options
				)
			if (kind === 'Number') return makeRecord(NUMBER_KEY, value, options)
			if (kind === 'Integer')
				return makeRecord(INTEGER_KEY, value, options)
			if (kind === 'Literal') {
				const c = key.const
				return lite.Object(
					typeof c === 'string' ||
						typeof c === 'number' ||
						typeof c === 'boolean'
						? { [String(c)]: value }
						: {},
					options
				)
			}
			if (kind === 'Enum' && isArr(key.enum)) {
				const props: Record<string, any> = {}
				for (const v of key.enum)
					if (typeof v === 'string' || typeof v === 'number')
						setOwn(props, String(v), value)
				return lite.Object(props, options)
			}
			if (kind === 'Union' && isArr(key.anyOf)) {
				const flat = flattenUnion(key.anyOf)
				let broad = false
				for (const m of flat) {
					const mk = isObj(m) ? m['~kind'] : ''
					if (mk === 'String' || mk === 'Number' || mk === 'Integer')
						broad = true
					else if (mk !== 'Literal')
						return fallback('Record', key, value, options)
				}
				if (broad) return makeRecord(STRING_KEY, value, options)
				const props: Record<string, any> = {}
				for (const m of flat)
					if (
						typeof m.const === 'string' ||
						typeof m.const === 'number'
					)
						setOwn(props, String(m.const), value)
				return lite.Object(props, options)
			}
			return fallback('Record', key, value, options)
		},

		Module(declarations: any, options?: any) {
			if (!isObj(declarations))
				return fallback('Module', declarations, options)
			const seen = new Set<unknown>()
			const keys = keysOf(declarations)
			if (keys.some((k) => hasComplex(declarations[k], seen)))
				return fallback('Module', declarations, options)

			const cyclic = new Set(
				keys.filter((k) => isCyclicDef([k], declarations, declarations[k]))
			)
			const out: Record<string, any> = {}
			for (const k of cyclic) {
				const deps = new Set([k])
				collectCyclicDeps(declarations, declarations[k], deps)
				const defs: Record<string, any> = {}
				for (const dk of keys)
					if (deps.has(dk)) defs[dk] = declarations[dk]
				out[k] = lite.Cyclic(defs, k)
			}
			for (const k of keys)
				if (!cyclic.has(k))
					out[k] = inst(declarations, [], declarations[k])
			return memory.Update(out, {}, options ?? {})
		},

		Interface: (...args: any[]) => fallback('Interface', ...args),
		Mapped: (...args: any[]) => fallback('Mapped', ...args)
	}

	return new Proxy(Object.create(null), {
		get(_, key) {
			if (fullType && hasOwn(fullType, key)) return (fullType as any)[key]
			if (hasOwn(lite, key)) return lite[key as any]
			if (hasOwn(liteHelpers, key)) return liteHelpers[key as any]
			if (typeof key === 'symbol') return undefined
			return (loadFullType() as any)[key]
		},
		has(_, key) {
			if (hasOwn(lite, key) || hasOwn(liteHelpers, key)) return true
			const full = fullType ?? tryLoadFullType()
			return !!full && hasOwn(full, key)
		},
		ownKeys() {
			const full = fullType ?? tryLoadFullType()
			if (full) return Reflect.ownKeys(full)
			return [
				...new Set([
					...Reflect.ownKeys(lite),
					...Reflect.ownKeys(liteHelpers)
				])
			]
		},
		getOwnPropertyDescriptor(_, key) {
			if (fullType && hasOwn(fullType, key)) return descOf(fullType, key)
			if (hasOwn(lite, key)) return descOf(lite, key)
			if (hasOwn(liteHelpers, key)) return descOf(liteHelpers, key)
			const full = tryLoadFullType()
			if (full && hasOwn(full, key)) return descOf(full, key)
		},
		preventExtensions: () => false
	}) as typeof TypeBoxType
}
