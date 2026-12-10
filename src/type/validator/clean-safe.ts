// ! This module must be typebox free
import { dangerousKeys } from '../../constants'
import { isPlainObject } from '../../utils'

export function schemaSome(
	schema: any,
	test: (node: any) => boolean,
	seen: WeakSet<object> = new WeakSet(),
	// stop descending below a matching node (the node itself is still tested)
	prune?: (node: any) => boolean,
	// also descend if/then/else and inherited `properties` keys
	// (default-precompute walkers)
	conditional = false
): boolean {
	const walk = (n: any): boolean => {
		if (!n || typeof n !== 'object' || seen.has(n)) return false
		seen.add(n)

		if (test(n)) return true
		if (prune?.(n)) return false

		for (const map of [n.properties, n.patternProperties])
			if (map)
				for (const k in map)
					if (
						(conditional ||
							map !== n.properties ||
							Object.hasOwn(map, k)) &&
						walk(map[k])
					)
						return true

		const items = n.items
		if (Array.isArray(items)) {
			for (const it of items) if (walk(it)) return true
		} else if (walk(items)) return true

		for (const k of ['anyOf', 'allOf', 'oneOf']) {
			const arr = n[k]
			if (Array.isArray(arr))
				for (const x of arr) if (walk(x)) return true
		}

		if (
			typeof n.additionalProperties === 'object' &&
			walk(n.additionalProperties)
		)
			return true

		if (walk(n.not)) return true

		if (conditional)
			for (const k of ['if', 'then', 'else'])
				if (walk(n[k])) return true

		return false
	}

	return walk(schema)
}

export const schemaHasDangerousProperties = (schema: any) =>
	schemaSome(schema, (node) => {
		const properties = node.properties
		if (!properties) return false

		for (const key of dangerousKeys)
			if (Object.hasOwn(properties, key)) return true

		return false
	})

export function isFullyClosedObject(schema: any) {
	if (
		!schema ||
		typeof schema !== 'object' ||
		(schema['~kind'] !== 'Object' && schema.type !== 'object')
	)
		return false

	const visiting = new WeakSet<object>()
	const clean = new WeakSet<object>()

	const walk = (node: any): boolean => {
		if (!node || typeof node !== 'object' || clean.has(node)) return true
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
			Array.isArray(node.anyOf) ||
			Array.isArray(node.allOf) ||
			Array.isArray(node.oneOf) ||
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
						Object.hasOwn(node.properties, k) &&
						!walk(node.properties[k])
					) {
						safe = false
						break
					}
		} else if (kind === 'Array' || node.type === 'array') {
			const items = node.items
			safe = !Array.isArray(items) && items !== undefined && walk(items)
		}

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
	if (cleaned === value || cleaned === null || typeof cleaned !== 'object')
		return value

	const isArray = Array.isArray(cleaned)

	// a leaf such as a Date, which a cleaner working on a copy hands back new
	if (!isArray && !isPlainObject(cleaned)) return value

	if (
		value === null ||
		typeof value !== 'object' ||
		isArray !== Array.isArray(value)
	)
		throw notStripped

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
