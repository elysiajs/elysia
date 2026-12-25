import type { TSchema } from 'typebox/type'

import { schemaSome } from './clean-safe'
import { cloneNode, isObj, replaceNodes } from '../shared'
import { NextStack, ResolveRef, Stack } from '../typebox-value'
import { hasOwn, isArray, isStr, nullObject } from '../../utils'

interface Scope {
	document: unknown
	stack: ReturnType<typeof Stack>
	// one schema may be in several documents, and mean something else in each
	names: Map<unknown, Map<unknown, string>>
}

const documentScope = (document: any): Scope => ({
	document,
	stack: Stack(nullObject(), document),
	names: new Map()
})

const isReference = (node: any) => isStr(node.$ref)

const isSchema = (node: any) =>
	typeof node === 'boolean' || (isObj(node) && !isArray(node))

const isCyclic = (node: any) => node['~kind'] === 'Cyclic'

// a `t.Cyclic` names what it refers to, only the check can follow the others
function hasForeignReference(root: any): boolean {
	const own = isCyclic(root) ? root.$defs : undefined
	const isNested = (node: any) => node !== root && isCyclic(node)

	return schemaSome(
		root,
		(node) => {
			// where these lead depends on the value
			for (const key of ['$dynamicRef', '$recursiveRef'])
				if (node[key] !== undefined)
					throw new Error(`[Elysia] ${key} isn't supported, use $ref`)

			return isNested(node)
				? hasForeignReference(node)
				: isReference(node) && !(own && hasOwn(own, node.$ref))
		},
		undefined,
		isNested,
		true
	)
}

// TypeBox would take the last definition of that name, which may be a sibling's
const isDocument = (node: any) =>
	'~unsafe' in node ||
	(!!(node.$defs ?? node.definitions) && node['~kind'] !== undefined)

function withoutDefinitions(node: any) {
	const copy: any = cloneNode(node, node)
	for (const key in copy)
		if ((key[0] === '$' && key !== '$ref') || key === 'definitions')
			delete copy[key]

	return copy
}

const objectKeys = ['properties', 'patternProperties', 'additionalProperties']
const fieldKeys = [objectKeys, ['items'], ['anyOf'], ['oneOf'], ['allOf']]

const isWritten = (node: any, keys: string[]) =>
	keys.some((key) => (node[key] ?? true) !== true)

const declaresFields = (node: any, keys: string[]) =>
	isWritten(node, keys) &&
	(keys === objectKeys ||
		schemaSome(
			{ [keys[0]]: node[keys[0]] },
			(schema) =>
				schema.properties ||
				schema.patternProperties ||
				isReference(schema)
		))

const declaresTwice = (node: any) =>
	fieldKeys.filter((keys) => isWritten(node, keys)).length > 1

// a node is cleaned by one of the keywords that declare fields, so each gets
// its own. A bound next to a `$ref` can be written onto the target
function separate(node: any, type: unknown, model?: string) {
	const declared = fieldKeys.filter((keys) => declaresFields(node, keys))
	const isOpen =
		node.unevaluatedProperties === undefined &&
		node.unevaluatedItems === undefined

	if (model ? !declared.length && isOpen : declared.length < 2) {
		if (model) {
			node.$ref = model
			node['~kind'] = 'Ref'
		}

		return node
	}

	const allOf: any[] = model ? [{ $ref: model }] : []
	for (const keys of declared) {
		if (keys[0] === 'allOf') continue

		const only =
			keys === objectKeys
				? 'object'
				: keys[0] === 'items'
					? 'array'
					: undefined
		const part: any = only && type ? { type } : {}
		for (const key of keys)
			if (node[key] !== undefined) {
				part[key] = node[key]
				delete node[key]
			}

		// without a value of that type it says nothing
		if (!only || !type || [type].flat().includes(only)) allOf.push(part)
	}

	node.allOf = allOf.concat(node.allOf ?? [])
	node['~kind'] = 'Intersect'

	return node
}

// the schema as `name`, and each definition it refers to as a model
export function ownModels(
	schema: any,
	name: string
): Record<string, TSchema> | undefined {
	if (!schema || !hasForeignReference(schema)) return

	const models: Record<string, any> = nullObject()
	const types: Record<string, unknown> = nullObject()
	let count = 0

	const resolve = (node: any, scopes: Scope[]) => {
		for (let i = 0; i < scopes.length; i++) {
			const { names } = scopes[i]
			const resolved = ResolveRef(scopes[i].stack, node)
			const target: any = resolved.schema
			if (!isSchema(target)) continue

			let known = names.get(resolved.stack.lexicalSchema)
			if (!known)
				names.set(resolved.stack.lexicalSchema, (known = new Map()))

			let model = known.get(target)
			if (!model) {
				known.set(target, (model = `${name}${++count}`))
				types[model] = target.type
				const definition = nameDefinition(target, [
					{ ...scopes[i], stack: resolved.stack },
					...scopes.slice(i + 1)
				])
				types[model] ??= typeOf(definition)
				models[model] = definition
			}

			return model
		}
	}

	const typeOf = (node: any): unknown =>
		node.type ??
		types[node.$ref] ??
		node.allOf?.map(typeOf).find((type: unknown) => type)

	const nameDefinition = (target: any, scopes: Scope[]) => {
		if (typeof target === 'boolean') return target ? {} : { not: {} }

		const node = nameReferences(target, scopes)
		// that is about the property it was written for
		const definition: any = cloneNode(node, node)
		delete definition['~optional']

		return definition
	}

	const nameReferences = (root: any, outer: Scope[]): any => {
		const scopes = (
			isDocument(root) && outer[0].document !== root
				? [documentScope(root), ...outer]
				: outer
		).map((scope) => ({ ...scope, stack: NextStack(scope.stack, root) }))

		const visit = (node: any): any => {
			if (
				node.$id !== undefined ||
				node.$defs ||
				node.definitions ||
				'~unsafe' in node ||
				declaresTwice(node)
			)
				return nameReferences(node, scopes)

			return reference(node)
		}

		const visitInside = (root: any) =>
			replaceNodes(root, (node) =>
				node === root ? undefined : visit(node)
			)

		const reference = (node: any) => {
			if (!isReference(node)) return

			const model = resolve(node, scopes)
			if (!model) return node

			const rest = withoutDefinitions(node)
			delete rest.$ref

			return separate(visitInside(rest), rest.type ?? types[model], model)
		}

		const named = reference(root)
		if (named) return named

		const body = visitInside(withoutDefinitions(root))

		return separate(body, typeOf(body))
	}

	models[name] = nameReferences(schema, [documentScope(schema)])

	return models
}
