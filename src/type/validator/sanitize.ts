import { Check } from '../typebox-value'
import {
	declaredSchema,
	ownDescriptors,
	plausibleMembers,
	scopeOf
} from '../shared'
import {
	assignOwn,
	create,
	getPrototypeOf,
	hasOwn,
	isArray,
	isRecordLike,
	isStr,
	keys
} from '../../utils'

type Definitions = Record<string, unknown>
type Node = [schema: any, definitions: Definitions]

// what a codec makes, its schema may say nothing about it
const made: any = {}
made.items = made.additionalProperties = made

// a refinement can throw on what a codec makes, and one that points back at
// itself overflows the check
function accepts(definitions: Definitions, node: any, value: unknown) {
	try {
		return Check(definitions as any, node, value)
	} catch {
		return false
	}
}

const isUndescribed = (node: any, definitions: Definitions, value: unknown) =>
	node['~codec'] && !accepts(definitions, node, value)

// `wire` is the value as it was sent, the one a member describes
function pickMember(
	members: any[],
	definitions: Definitions,
	value: unknown,
	wire: unknown
) {
	const plausible = plausibleMembers(definitions, members, wire)
	const describes = (value: unknown) =>
		plausible.find((member) => accepts(definitions, member, value))

	const sent = plausible.length === 1 ? plausible[0] : describes(wire)

	return (
		(sent && !isUndescribed(sent, definitions, value)
			? sent
			: describes(value)) ?? made
	)
}

const childOf = (wire: any, key: string, value: unknown) =>
	typeof wire === 'object' && wire !== null && hasOwn(wire, key)
		? wire[key]
		: value

const isSchema = (node: unknown): node is Record<string, any> =>
	typeof node === 'object' && node !== null

const describesValue = (node: any) =>
	node.properties ||
	node.patternProperties ||
	node.items ||
	isSchema(node.additionalProperties) ||
	isSchema(node.unevaluatedProperties) ||
	node.type === 'string'

/**
 * The plain nodes that describe a value: references followed, intersections
 * taken apart, unions narrowed to the member that accepts the value
 */
function resolveNodes(
	[node, definitions]: Node,
	value: unknown,
	wire: unknown
): Node[] {
	if (!isSchema(node)) return []

	definitions = scopeOf(definitions, node)
	const resolve = (node: unknown) =>
		resolveNodes([node, definitions], value, wire)

	const members = node.anyOf ?? node.oneOf
	let nodes: Node[]

	if (isUndescribed(node, definitions, value)) nodes = []
	else if (node.$ref !== undefined)
		nodes = hasOwn(definitions, node.$ref)
			? resolve(definitions[node.$ref])
			: []
	else {
		const parts = [...(node.allOf ?? [])]
		if (members)
			parts.push(pickMember(members, definitions, value, wire))

		nodes = parts.flatMap(resolve)

		// what is written next to them describes the value too
		if (!parts.length || describesValue(node))
			nodes.push([node, definitions])
	}

	return node['~codec'] ? [[made, definitions], ...nodes] : nodes
}

const itemNode = ({ items }: any, i: number) =>
	isArray(items) ? items[i] : items

/**
 * Escapes the strings a schema declares, for a value exact-mirror can't clean
 *
 * Follows its rule: a literal or a `trusted` string stays, so does a string
 * under a node that says nothing about it, unless a codec made it
 */
export function sanitizeValue(
	nodes: Node[],
	value: any,
	escape: (value: string) => string,
	wire: any = value,
	seen = new Map<object, unknown>()
): any {
	const isString = isStr(value)
	const isList: boolean = isArray(value)
	if (!isString && !isList && !isRecordLike(value)) return value

	nodes = nodes.flatMap((node) => resolveNodes(node, value, wire))
	if (!nodes.length) return value

	if (isString)
		return nodes.some(
			([node]) => node === made || node.type === 'string'
		) && !nodes.some(([node]) => node.const !== undefined || node.trusted)
			? escape(value)
			: value

	// only what a codec makes can point back at itself
	const isMade = nodes.every(([node]) => node === made)
	if (isMade && seen.has(value)) return seen.get(value)

	// the app may own what a codec returns, so it is copied and keeps its class
	const own =
		!isList && nodes.some(([node]) => node === made)
			? ownDescriptors(value)
			: undefined
	const copy: any = isList
		? []
		: own
			? create(getPrototypeOf(value))
			: {}
	if (isMade) seen.set(value, copy)

	let isChanged = false
	for (const key of keys(value)) {
		const current = value[key]
		const child = sanitizeValue(
			nodes.map(
				([node, definitions]): Node => [
					isList
						? itemNode(node, +key)
						: (declaredSchema(node, key) ??
							node.additionalProperties ??
							node.unevaluatedProperties),
					definitions
				]
			),
			current,
			escape,
			childOf(wire, key, current),
			seen
		)
		if (child !== current) isChanged = true

		if (!own) assignOwn(copy, { [key]: child })
		else if (child !== current) {
			const { enumerable, configurable, writable = true } = own[key]
			own[key] = { value: child, enumerable, configurable, writable }
		}
	}

	if (isChanged) return own ? Object.defineProperties(copy, own) : copy
	if (isMade) seen.set(value, value)

	return value
}
