// ! This module must be typebox free
import { dangerousKeys } from '../../constants'
import { ELYSIA_TYPES } from '../constants'
import { hasOwn, isArray as isArr, isPlainObject, keys } from '../../utils'
import { isObj } from '../shared'

export function schemaSome(
	schema: any,
	test: (node: any) => boolean,
	seen: WeakSet<object> = new WeakSet(),
	// stop descending below a matching node (the node itself is still tested)
	prune?: (node: any) => boolean,
	// also descend if/then/else and inherited `properties` keys
	// (default-precompute walkers)
	conditional = false
) {
	const walk = (n: any): boolean => {
		if (!isObj(n) || seen.has(n)) return false
		seen.add(n)

		if (test(n)) return true
		if (prune?.(n)) return false

		for (const map of [n.properties, n.patternProperties, n.$defs])
			if (map)
				for (const k in map)
					if (
						(conditional ||
							map !== n.properties ||
							hasOwn(map, k)) &&
						walk(map[k])
					)
						return true

		const items = n.items
		if (isArr(items)) {
			for (const it of items) if (walk(it)) return true
		} else if (walk(items)) return true

		for (const k of ['anyOf', 'allOf', 'oneOf']) {
			const arr = n[k]
			if (isArr(arr)) for (const x of arr) if (walk(x)) return true
		}

		if (
			(typeof n.additionalProperties === 'object' &&
				walk(n.additionalProperties)) ||
			walk(n.not)
		)
			return true

		if (conditional)
			for (const k of ['if', 'then', 'else']) if (walk(n[k])) return true

		return false
	}

	return walk(schema)
}

function declaresDangerousProperty({ properties }: any) {
	if (!properties) return false

	for (const key of dangerousKeys) if (hasOwn(properties, key)) return true

	return false
}

export function isScalar(node: any) {
	const t = node?.type

	return (
		!node?.['~codec'] &&
		(node?.const !== undefined ||
			t === 'string' ||
			t === 'number' ||
			t === 'integer' ||
			t === 'boolean' ||
			t === 'null')
	)
}

const isPlainObjectNode = (node: any) =>
	node?.['~kind'] === 'Object' && !node['~codec'] && !!node.properties

// every decoded object passes the check of one that requires nothing
const acceptsAnyObject = (node: any): boolean =>
	node?.['~kind'] === 'Object'
		? !node.required?.length
		: node?.['~kind'] === 'Record' || !!node?.anyOf?.some(acceptsAnyObject)

// several members can take the same value at every level of it
export const isRecursiveUnion = (schema: any) =>
	schemaSome(schema, (node) => node.$defs) &&
	schemaSome(
		schema,
		({ allOf, anyOf }) =>
			!!allOf ||
			anyOf?.filter((member: any) => !isScalar(member)).length > 1
	)

// `t.Nullable` and `t.MaybeEmpty` hold a schema as it was given
const isElysiaCodec = ({ '~elyTyp': type }: any) =>
	type !== undefined &&
	type !== ELYSIA_TYPES.Nullable &&
	type !== ELYSIA_TYPES.MaybeEmpty

// Elysia's own codecs are on a `t.Date` or a string member
const hasCustomCodec = (schema: any) =>
	schemaSome(
		schema,
		(node) =>
			(node['~codec'] && node['~elyTyp'] !== ELYSIA_TYPES.Date) ||
			(isElysiaCodec(node) &&
				!!node.anyOf?.some(
					(member: any) =>
						member['~codec'] && member.type !== 'string'
				)),
		undefined,
		isElysiaCodec
	)

// `a` requires a literal that `b` has another one for
const refusedBy = (a: any, b: any) =>
	!!a.required?.some((key: string) => {
		const tag = a.properties?.[key]?.const
		const other = b.properties?.[key]?.const

		return tag !== undefined && other !== undefined && tag !== other
	})

const sharesCodecs = ({ properties }: any, other: any) =>
	keys(properties).every((key) => {
		const mine = properties[key]
		const theirs = other.properties[key]

		return (
			mine === theirs ||
			!schemaSome(mine, (node) => node['~codec']) ||
			(!!theirs &&
				!!mine['~codec'] &&
				mine['~codec'] === theirs['~codec'] &&
				'~optional' in mine === '~optional' in theirs)
		)
	})

const holdsTuple = (schema: any) =>
	schemaSome(schema, ({ items }) => isArr(items))

// exact-mirror encodes a value with the codecs of every member of a union
const mayEncodeWrongMember = (schema: any) =>
	hasCustomCodec(schema) &&
	(isRecursiveUnion(schema) ||
		schemaSome(schema, (node) => {
			const [scalars, members]: [any[], any[]] = [[], []]
			for (const member of node.anyOf ?? [])
				(isScalar(member) ? scalars : members).push(member)

			return (
				members.some((member) =>
					members.some(
						(other) =>
							other !== member &&
							(holdsTuple(member) ||
								!refusedBy(member, other) ||
								!sharesCodecs(member, other))
					)
				) ||
				members.some(
					(member) =>
						member['~codec'] &&
						scalars.some(({ type }) => type === member.type)
				)
			)
		}))

function hasSharedProperty(members: any[]) {
	const seen = new Set<string>()

	return members.some(({ properties }) =>
		keys(properties).some((key) => seen.has(key) || !seen.add(key))
	)
}

/**
 * Shapes exact-mirror (1.2.8) loses data on, or hands back uncleaned
 *
 * - an intersect of anything but objects that share no key
 * - an `allOf` or a record written as plain JSON Schema
 * - fields next to an intersect, or to a union with a codec
 * - an array of intersects or of `t.Cyclic`
 * - an optional tuple with an object in it, once it is left out
 * - a schema for unknown keys, or for keys that match a pattern
 * - a codec next to an object that takes what it decodes to
 * - a codec over an object, a list of more than scalars, a reference, or
 *   another codec
 * - a tuple with an object in it, next to other members
 */
function isMirrorUnsafe(node: any, sanitize?: unknown): boolean {
	const { allOf, anyOf, items, patternProperties } = node
	const ownsFields = node.properties || patternProperties || items

	if (
		isArr(allOf) &&
		(node['~kind'] !== 'Intersect' ||
			ownsFields ||
			anyOf ||
			!allOf.every(isPlainObjectNode) ||
			hasSharedProperty(allOf))
	)
		return true

	if (
		ownsFields &&
		(anyOf ?? node.oneOf)?.some(
			(member: any) =>
				sanitize ||
				schemaSome(
					member,
					(inner) => inner['~codec'] || inner.$ref !== undefined
				)
		)
	)
		return true

	// it takes the value whole, or without what `unevaluatedProperties` allows
	if (
		(node.properties && node.type === undefined) ||
		(anyOf && node.type === 'object' && !ownsFields) ||
		node.oneOf?.some((member: any) => !isScalar(member)) ||
		node.unevaluatedProperties
	)
		return true

	if (items?.allOf || items?.['~kind'] === 'Cyclic') return true

	if (
		isArr(items) &&
		'~optional' in node &&
		schemaSome(node, ({ properties }) => !!properties)
	)
		return true

	if (
		typeof node.additionalProperties === 'object' &&
		(sanitize || !isScalar(node.additionalProperties))
	)
		return true

	if (patternProperties)
		for (const pattern in patternProperties)
			if (
				node['~kind'] !== 'Record' ||
				(pattern !== '^.*$' && pattern !== '^(.*)$')
			)
				return true

	if (
		node['~codec'] &&
		schemaSome(
			node,
			(inner) =>
				inner.$ref !== undefined ||
				inner.properties ||
				inner.type === 'object' ||
				(inner.items && !isScalar(inner.items)) ||
				(inner !== node && inner['~codec'])
		)
	)
		return true

	if (!isArr(anyOf)) return false

	if (
		anyOf.some(
			(member) =>
				isArr(member.items) &&
				schemaSome(member, (inner) => inner.properties)
		)
	)
		return true

	return (
		// t.ObjectString cleans what it decodes with its own object member
		node['~elyTyp'] !== ELYSIA_TYPES.ObjectString &&
		anyOf.some((member: any) => member['~codec']) &&
		anyOf.some(acceptsAnyObject)
	)
}

const MIRROR_LEVELS = 7

function countLevels(node: any, known = new Map<object, number>()): number {
	if (!isObj(node)) return 0

	const counted = known.get(node)
	if (counted !== undefined) return counted

	const deepest = (children: any) => {
		let levels = 0
		for (const key in children)
			levels = Math.max(levels, countLevels(children[key], known))

		return levels
	}

	const { properties, anyOf, items } = node
	const levels = Math.max(
		properties || anyOf
			? Math.max(deepest(properties), deepest(anyOf)) + 1
			: 0,
		isArr(items) ? deepest(items) : countLevels(items, known),
		deepest(node.allOf),
		deepest(node.patternProperties),
		deepest(node.$defs)
	)

	known.set(node, levels)

	return levels
}

export const needsTypeboxClean = (
	schema: any,
	sanitize?: unknown,
	encodes?: boolean
) =>
	countLevels(schema) > MIRROR_LEVELS ||
	// exact-mirror cleans and checks every member of a value none accepts
	(hasClosedObject(schema) && isRecursiveUnion(schema)) ||
	schemaSome(
		schema,
		(node) =>
			declaresDangerousProperty(node) || isMirrorUnsafe(node, sanitize)
	) ||
	(encodes
		? mayEncodeWrongMember(schema)
		: // it leaves the strings a codec makes as they are
			!!sanitize && hasCustomCodec(schema))

export function isFullyClosedObject(schema: any) {
	if (
		!isObj(schema) ||
		(schema['~kind'] !== 'Object' && schema.type !== 'object')
	)
		return false

	const visiting = new WeakSet<object>()
	const clean = new WeakSet<object>()

	const walk = (node: any): boolean => {
		if (!isObj(node) || clean.has(node)) return true
		if (visiting.has(node)) return false // cycle: bail (Ref/This/Cyclic territory)

		visiting.add(node)
		let safe = true
		const kind = node['~kind']

		// A codec/refine can rewrite the value → Clean is not redundant.
		if (
			node['~codec'] ||
			node['~refine'] ||
			node['~elyTyp'] !== undefined ||
			kind === 'Union' ||
			kind === 'Intersect' ||
			kind === 'Ref' ||
			kind === 'This' ||
			kind === 'Cyclic' ||
			node.$ref !== undefined ||
			isArr(node.anyOf) ||
			isArr(node.allOf) ||
			isArr(node.oneOf) ||
			node.not !== undefined ||
			node.if !== undefined ||
			node.patternProperties !== undefined
		)
			safe = false
		else if (kind === 'Object' || node.type === 'object') {
			// Must be closed: an open object lets excess keys pass Check.
			if (node.additionalProperties !== false) safe = false
			else if (node.properties)
				for (const k in node.properties)
					if (
						hasOwn(node.properties, k) &&
						!walk(node.properties[k])
					) {
						safe = false
						break
					}
		} else if (kind === 'Array' || node.type === 'array') {
			const items = node.items
			safe = !isArr(items) && items !== undefined && walk(items)
		} else if (
			node.properties ||
			node.items ||
			isObj(node.additionalProperties)
		)
			safe = false

		visiting.delete(node)
		if (safe) clean.add(node)

		return safe
	}

	return walk(schema)
}

export const hasClosedObject = (schema: unknown) =>
	schemaSome(schema, (node) => node.additionalProperties === false)

const notStripped = new TypeError()

function keptKeys(cleaned: any, value: any): unknown {
	if (cleaned === value || !isObj(cleaned)) return value

	const isArray = isArr(cleaned)

	// a leaf such as a Date, which a cleaner working on a copy hands back new
	if (!isArray && !isPlainObject(cleaned)) return value

	if (!isObj(value) || isArray !== isArr(value)) throw notStripped

	if (isArray) {
		if (cleaned.length !== value.length) throw notStripped

		return cleaned.map((item, i) => keptKeys(item, value[i]))
	}

	const kept: Record<string, unknown> = {}
	for (const key in cleaned) {
		if (key === '__proto__') throw notStripped

		const property = keptKeys(cleaned[key], value[key])
		if (property !== undefined) kept[key] = property
	}

	return kept
}

/**
 * Under normalize a closed object strips what its Check rejects
 *
 * Returns the value without the keys `clean` drops, for the caller to check
 * again, or undefined when there is nothing to retry
 */
export function stripRejected(
	clean: (value: unknown) => unknown,
	value: unknown
) {
	try {
		const cleaned = clean(value)

		if (cleaned !== value) return keptKeys(cleaned, value)
	} catch {}
}
