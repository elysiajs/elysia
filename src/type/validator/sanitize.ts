import { Check } from '../typebox-value'
import { assignOwn, isRecordLike } from '../../utils'

type Definitions = Record<string, unknown>
type Node = [schema: any, definitions: Definitions]

const isSchema = (node: unknown): node is Record<string, any> =>
	typeof node === 'object' && node !== null

/**
 * The plain nodes that describe a value: references followed, intersections
 * taken apart, unions narrowed to the member that accepts the value
 */
function resolveNodes([node, definitions]: Node, value: unknown): Node[] {
	if (!isSchema(node)) return []

	if (node.$ref !== undefined) {
		const scope = { ...definitions, ...node.$defs }

		return Object.hasOwn(scope, node.$ref)
			? resolveNodes([scope[node.$ref], scope], value)
			: []
	}

	if (node.allOf)
		return node.allOf.flatMap((member: unknown) =>
			resolveNodes([member, definitions], value)
		)

	const members = node.anyOf ?? node.oneOf
	if (!members) return [[node, definitions]]

	const member = members.find((member: any) =>
		Check(definitions as any, member, value)
	)

	return resolveNodes([member, definitions], value)
}

// a key can match several patterns, and each of them describes the value
function propertyNodes(node: any, key: string): unknown[] {
	const nodes = []
	if (node.properties && Object.hasOwn(node.properties, key))
		nodes.push(node.properties[key])

	for (const pattern in node.patternProperties)
		if (new RegExp(pattern).test(key))
			nodes.push(node.patternProperties[pattern])

	return nodes.length ? nodes : [node.additionalProperties]
}

/**
 * Escapes the strings a schema declares, for a value exact-mirror can't clean
 *
 * Follows its rule: a literal or a `trusted` string stays, so does a string
 * under a node that says nothing about it. Never writes to `value`
 */
export function sanitizeValue(
	nodes: Node[],
	value: any,
	escape: (value: string) => string
): any {
	const isString = typeof value === 'string'
	if (!isString && !Array.isArray(value) && !isRecordLike(value)) return value

	nodes = nodes.flatMap((node) => resolveNodes(node, value))

	if (isString)
		return nodes.some(([node]) => node.type === 'string') &&
			!nodes.some(([node]) => node.const !== undefined || node.trusted)
			? escape(value)
			: value

	if (Array.isArray(value))
		return value.map((item, i) =>
			sanitizeValue(
				nodes.map(([{ items }, definitions]) => [
					Array.isArray(items) ? items[i] : items,
					definitions
				]),
				item,
				escape
			)
		)

	const sanitized = {}
	for (const key of Object.keys(value))
		assignOwn(sanitized, {
			[key]: sanitizeValue(
				nodes.flatMap(([node, definitions]) =>
					propertyNodes(node, key).map(
						(property): Node => [property, definitions]
					)
				),
				value[key],
				escape
			)
		})

	return sanitized
}
