import type { TSchema } from 'typebox/type'

import { Intersect } from '../elysia/intersect'
import {
	cloneNode,
	defineHidden,
	isObj,
	originalFunction,
	ownNames
} from '../shared'
import {
	assignOwn,
	getPrototypeOf,
	hasOwn,
	isArray,
	isFn,
	keys as keysOf,
	nullObject
} from '../../utils'

const lowerBounds = new Set([
	'minimum',
	'exclusiveMinimum',
	'minLength',
	'minItems',
	'minContains',
	'minProperties'
])

const upperBounds = new Set([
	'maximum',
	'exclusiveMaximum',
	'maxLength',
	'maxItems',
	'maxContains',
	'maxProperties'
])

// says nothing about which values are valid
const annotations = new Set([
	'$id',
	'config',
	'default',
	'deprecated',
	'description',
	'detail',
	'error',
	'examples',
	'title'
])

// what a keyword on a `t.Ref` leaves of the same keyword on its model, undefined
// when one value can't say both
export function narrowKeyword(key: string, model: any, own: any) {
	if (model === undefined || annotations.has(key)) return own
	if (lowerBounds.has(key)) return model > own ? model : own
	if (upperBounds.has(key)) return model < own ? model : own
	if (key === 'additionalProperties') return own === false ? own : model
	if (isSame(model, own)) return model
}

function isSame(a: any, b: any): boolean {
	if (a === b) return true
	if (isFn(a) && isFn(b)) return originalFunction(a) === originalFunction(b)
	if (!isObj(a) || !isObj(b)) return false

	const proto = getPrototypeOf(a)
	if (
		proto !== getPrototypeOf(b) ||
		(proto !== Object.prototype &&
			proto !== Array.prototype &&
			proto !== null)
	)
		return false

	const keys = ownNames(a)

	return (
		keys.length === ownNames(b).length &&
		keys.every((key) => hasOwn(b, key) && isSame(a[key], b[key]))
	)
}

// accepts every value and changes none
const isAny = (node: any) =>
	(node['~kind'] === 'Any' || node['~kind'] === 'Unknown') &&
	!node['~refine'] &&
	!node['~codec'] &&
	node['~elyTyp'] === undefined &&
	node.default === undefined &&
	keysOf(node).every((key) => annotations.has(key))

// an object that its properties, bounds and refinements fully describe
const isFlatObject = (node: any): boolean =>
	node?.['~kind'] === 'Object' &&
	node['~elyTyp'] === undefined &&
	!node['~codec'] &&
	!!node.properties &&
	keysOf(node).every(
		(key) =>
			key === 'type' ||
			key === 'properties' ||
			key === 'required' ||
			key === 'minProperties' ||
			key === 'maxProperties' ||
			(key === 'additionalProperties' &&
				typeof node.additionalProperties === 'boolean') ||
			annotations.has(key)
	)

// an `anyOf` or `allOf` of objects, with no keyword of its own
const isGroup = (node: any, key: 'anyOf' | 'allOf'): boolean =>
	!!node?.[key]?.length &&
	node['~elyTyp'] === undefined &&
	!node['~codec'] &&
	!node['~refine'] &&
	keysOf(node).every((k) => k === key || annotations.has(k)) &&
	node[key].every(isObjectLike)

const isObjectLike = (node: any): boolean =>
	isFlatObject(node) || isGroup(node, 'anyOf') || isGroup(node, 'allOf')

const refinementsOf = (a: any, b: any): unknown[] | undefined =>
	a['~refine'] && b['~refine']
		? [...a['~refine'], ...b['~refine']]
		: (a['~refine'] ?? b['~refine'])

function keepOwn(node: any, a: any, b: any) {
	const own = cloneNode(node, node) as any
	for (const key of ['default', 'error']) {
		const value = a[key] ?? b[key]
		if (value !== undefined) own[key] = value
	}

	return own
}

function mergeObjects(a: any, b: any): any {
	const properties = assignOwn({}, a.properties) as Record<string, any>
	for (const key of keysOf(b.properties)) {
		const property = b.properties[key]

		assignOwn(properties, {
			[key]: hasOwn(properties, key)
				? mergePair(properties[key], property)
				: property
		})
	}

	const node: any = { type: 'object', properties }

	const required = [
		...new Set([...(a.required ?? []), ...(b.required ?? [])])
	]
	if (required.length) node.required = required

	const minProperties = Math.max(a.minProperties ?? 0, b.minProperties ?? 0)
	if (minProperties) node.minProperties = minProperties

	const maxProperties = Math.min(
		a.maxProperties ?? Infinity,
		b.maxProperties ?? Infinity
	)
	if (maxProperties !== Infinity) node.maxProperties = maxProperties

	// one closed side closes it, else one open side opens it
	const isOpen = [a.additionalProperties, b.additionalProperties]
	if (isOpen.includes(false)) node.additionalProperties = false
	else if (isOpen.includes(true)) node.additionalProperties = true

	const refinements = refinementsOf(a, b)
	if (refinements) defineHidden(node, '~refine', refinements)

	return defineHidden(keepOwn(node, a, b), '~kind', 'Object')
}

// member by member: an intersect of whole groups strips a nested object to what
// one side declares
function mergeObjectLike(a: any, b: any): any {
	if (a.allOf) return keepOwn(mergeTypes(mergeSchemas(a.allOf), b), a, b)
	if (b.allOf) return keepOwn(mergeTypes(a, mergeSchemas(b.allOf)), a, b)

	if (!a.anyOf && !b.anyOf) return mergeObjects(a, b)

	const group = a.anyOf ? a : b
	const node = cloneNode(group, group) as any
	node.anyOf = group.anyOf.map((member: any) =>
		group === a ? mergePair(member, b) : mergePair(a, member)
	)

	return keepOwn(node, a, b)
}

// as in TypeScript, `A & unknown` is A but `A & any` also has fields A never
// declared
function mergeWithAny(node: any, any: any): any {
	if (
		any['~kind'] === 'Unknown' ||
		!isFlatObject(node) ||
		node.additionalProperties !== undefined
	)
		return node

	const open = cloneNode(node, node) as any
	open.additionalProperties = true
	open.properties = assignOwn({}, node.properties)
	for (const key of keysOf(node.properties))
		assignOwn(open.properties, {
			[key]: mergeWithAny(node.properties[key], any)
		})

	return open
}

// the values of a record and the items of a tuple, undefined when the keys differ
function mergeEach(a: any, b: any) {
	const keys = keysOf(a)
	if (
		keys.length !== keysOf(b).length ||
		!keys.every((key) => hasOwn(b, key))
	)
		return

	const merged: any = isArray(a) ? [] : nullObject()
	for (const key of keys) merged[key] = mergeSchemas([a[key], b[key]])

	return merged
}

// one node with the stricter bound of each side, undefined when it can't be told
function narrow(a: any, b: any): any {
	if (a['~kind'] === 'Number' && b['~kind'] === 'Integer') [a, b] = [b, a]

	const kind = a['~kind']
	const isIntegerOfNumber = kind === 'Integer' && b['~kind'] === 'Number'
	if (
		!kind ||
		(kind !== b['~kind'] && !isIntegerOfNumber) ||
		a['~elyTyp'] !== b['~elyTyp'] ||
		a['~codec'] ||
		b['~codec']
	)
		return

	const node = cloneNode(a, a) as any
	for (const key of keysOf(b)) {
		const value = b[key]

		if (node[key] === undefined) node[key] = value
		else if (lowerBounds.has(key) || upperBounds.has(key))
			node[key] = narrowKeyword(key, node[key], value)
		else if (key === 'items' && !isArray(node.items) && !isArray(value))
			node.items = mergeSchemas([node.items, value])
		else if (
			key === 'patternProperties' ||
			(key === 'items' && isArray(value))
		) {
			node[key] = mergeEach(node[key], value)
			if (!node[key]) return
		} else if (
			!annotations.has(key) &&
			!(key === 'type' && isIntegerOfNumber) &&
			!isSame(node[key], value)
		)
			return
	}

	const refinements = refinementsOf(a, b)
	if (refinements) defineHidden(node, '~refine', refinements)

	return node
}

function mergeTypes(a: any, b: any): any {
	if (isSame(a, b)) return a
	if (isAny(b)) return mergeWithAny(a, b)
	if (isAny(a)) return mergeWithAny(b, a)
	if (isObjectLike(a) && isObjectLike(b)) return mergeObjectLike(a, b)

	const defaultValue = a.default ?? b.default

	return (
		narrow(a, b) ??
		Intersect(
			[a, b],
			defaultValue === undefined ? undefined : { default: defaultValue }
		)
	)
}

function withoutModifier(node: any) {
	const target = cloneNode(node, node) as any
	delete target['~optional']

	return target
}

function mergePair(a: any, b: any): any {
	const isOptional = '~optional' in a && '~optional' in b

	const merged = withoutModifier(
		mergeTypes(withoutModifier(a), withoutModifier(b))
	)
	if (isOptional) defineHidden(merged, '~optional', true)

	return merged
}

/**
 * One schema that accepts what every member accepts
 *
 * `Evaluate(Intersect(...))` keeps one side of a shared key and drops the
 * bounds and refinements an object has of its own
 */
export const mergeSchemas = (members: any[]): TSchema =>
	members.reduce(mergePair)
