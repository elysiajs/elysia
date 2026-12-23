import {
	Composite,
	Evaluate,
	Interface,
	loadTypeNamespace,
	Mapped,
	Omit,
	Partial,
	Pick,
	ReadonlyObject,
	Required
} from '../typebox-type'
import { compositionKeys } from '../../utils'

// holds what cookie signing reads: `config`, `$ref` or a deferred action
const mayCarryCookieConfig = (
	schema: any,
	isProperty = false,
	seen = new Set<unknown>()
): boolean => {
	if (!schema || typeof schema !== 'object' || seen.has(schema)) return false
	seen.add(schema)

	if (
		schema.config !== undefined ||
		schema.$ref !== undefined ||
		schema['~kind'] === 'Deferred'
	)
		return true

	for (const key of compositionKeys)
		if (Array.isArray(schema[key]))
			for (const member of schema[key])
				if (mayCarryCookieConfig(member, isProperty, seen)) return true

	// `for..in` like the walk, inherited fields included
	if (!isProperty)
		for (const name in schema.properties)
			if (mayCarryCookieConfig(schema.properties[name], true)) return true

	return false
}

const withSources = (schema: any, sources: unknown[]): any =>
	Object.defineProperty(
		Object.create(
			Object.getPrototypeOf(schema),
			Object.getOwnPropertyDescriptors(schema)
		),
		'~cookieFrom',
		{ value: sources, writable: true, configurable: true }
	)

// its members are known once the `t.Ref` in it resolves
const isPending = (type: any): boolean => {
	if (!type || typeof type !== 'object') return false
	if (Array.isArray(type)) return type.some(isPending)

	return (
		type['~kind'] === 'Deferred' ||
		type['~kind'] === 'Ref' ||
		(type['~kind'] === 'Intersect' && isPending(type.allOf)) ||
		(type['~kind'] === 'Union' && isPending(type.anyOf))
	)
}

// TypeBox waits for a direct `t.Ref` only, and takes any other pending operand
// for an object without properties
function defer(action: string, parameters: any[], options: unknown) {
	const { Deferred, Literal, Union } = loadTypeNamespace().type as any
	const [type, keys] = parameters

	return Deferred(
		action,
		(action === 'Pick' || action === 'Omit') && Array.isArray(keys)
			? [type, Union(keys.map((key) => Literal(key)))]
			: parameters,
		options ?? {}
	)
}

// TypeBox rebuilds the result and drops cookie config: record the inputs
// under a non-enumerable `~cookieFrom`, read like `allOf`
const keep = <F extends (...args: any[]) => any>(
	action: string,
	build: F,
	arity: number,
	sourcesOf: (...args: any[]) => unknown[]
): F =>
	((...args: any[]) => {
		const sources = sourcesOf(...args)
		const operands = action === 'Mapped' ? args[1] : args.slice(0, arity)
		const result = isPending(operands)
			? defer(action, args.slice(0, arity), args[arity])
			: build(...args)
		if (!sources.some((source) => mayCarryCookieConfig(source)))
			return result

		const built = withSources(result, sources)
		const ref = built.$ref
		const replaced = (sources[0] as any)?.$defs?.[ref]

		// t.Cyclic: the rewritten `$defs` entry records the one it replaced
		if (replaced && built.$defs?.[ref] && built.$defs[ref] !== replaced)
			built.$defs = {
				...built.$defs,
				[ref]: withSources(built.$defs[ref], [replaced])
			}

		return built
	}) as F

const operand = (type: unknown, options: unknown) => [type, options]
const indexed = (type: unknown, _: unknown, options: unknown) => [type, options]

export const CompositeType: typeof Composite = /* @__PURE__ */ keep(
	'Composite',
	Composite,
	2,
	(left, right) => [left, right]
)
export const EvaluateType: typeof Evaluate = /* @__PURE__ */ keep(
	'Evaluate',
	Evaluate,
	1,
	operand
)
export const InterfaceType: typeof Interface = /* @__PURE__ */ keep(
	'Interface',
	Interface,
	2,
	(heritage, properties, options) => [...heritage, { properties }, options]
)
export const MappedType: typeof Mapped = /* @__PURE__ */ keep(
	'Mapped',
	Mapped,
	4,
	(_, type, __, property, options) => [type, property, options]
)
export const OmitType: typeof Omit = /* @__PURE__ */ keep(
	'Omit',
	Omit,
	2,
	indexed
)
export const PartialType: typeof Partial = /* @__PURE__ */ keep(
	'Partial',
	Partial,
	1,
	operand
)
export const PickType: typeof Pick = /* @__PURE__ */ keep(
	'Pick',
	Pick,
	2,
	indexed
)
export const ReadonlyObjectType: typeof ReadonlyObject = /* @__PURE__ */ keep(
	'ReadonlyObject',
	ReadonlyObject,
	1,
	operand
)
export const RequiredType: typeof Required = /* @__PURE__ */ keep(
	'Required',
	Required,
	1,
	operand
)
