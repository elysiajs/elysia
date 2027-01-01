import { isArray, nullObject } from '../utils'
import { ELYSIA_TYPES } from './constants'
import { isObj } from './shared'

const schemaBranches = ['anyOf', 'allOf', 'oneOf'] as const
const anyOfOnly = ['anyOf'] as const
const allOfOnly = ['allOf'] as const

function walkSchemaBranches(
	node: any,
	visit: (n: any) => any,
	keys: readonly (typeof schemaBranches)[number][],
	seen?: WeakSet<object>
): any {
	if (!isObj(node) || seen?.has(node)) return
	if (seen) seen.add(node)

	const hit = visit(node)
	if (hit) return hit

	for (const key of keys) {
		const arr = node[key]
		if (isArray(arr)) {
			seen ??= new WeakSet()
			seen.add(node)
			for (const x of arr) {
				const r = walkSchemaBranches(x, visit, keys, seen)
				if (r) return r
			}
		}
	}
}

const arrayItemSchema = (v: any) =>
	walkSchemaBranches(
		v,
		(n) => (n.type === 'array' || n['~kind'] === 'Array') && n.items,
		anyOfOnly
	)

const isArraySchema = (n: any) =>
	n.type === 'array' ||
	n['~kind'] === 'Array' ||
	n['~elyTyp'] === ELYSIA_TYPES.ArrayString

const needsJsonItems = (v: any, root: boolean) => {
	const item = arrayItemSchema(v)
	if (!item) return false

	// A union of queries or arrays can also accept comma-separated scalars.
	// Only the directly declared array can opt into these extra JSON shapes.
	const direct = root && isArraySchema(v)
	if (direct && isArraySchema(item)) return true

	return !!walkSchemaBranches(
		item,
		(n) => n.type === 'object' || n['~kind'] === 'Object',
		// An object alternative inside an intersection can still allow
		// scalar items. Only follow required branches of the intersection.
		direct && item.allOf ? allOfOnly : anyOfOnly
	)
}

const containsArray = (v: any) =>
	!!walkSchemaBranches(v, isArraySchema, schemaBranches)

export interface QueryWalkState {
	array: Record<string, 1> | undefined
	object: Record<string, 1> | undefined
}

// gather metadata for `parseQueryFromURL`
const queryParseChannelsCache = new WeakMap<object, QueryWalkState | null>()

export function getQueryParseChannels(
	querySchema: any
): QueryWalkState | undefined {
	if (!isObj(querySchema)) return

	const cached = queryParseChannelsCache.get(querySchema)
	if (cached !== undefined) return cached ?? undefined

	const state: QueryWalkState = {
		array: undefined,
		object: undefined
	}

	walkSchemaBranches(
		querySchema,
		(node) => {
			const props = node.properties
			if (!props) return

			for (const k in props) {
				const v = props[k]
				const isArray = containsArray(v)

				if (isArray) (state.array ??= nullObject())[k] = 1
				if (
					(isArray && needsJsonItems(v, node === querySchema)) ||
					v?.['~elyTyp'] === ELYSIA_TYPES.ObjectString
				)
					(state.object ??= nullObject())[k] = 1
			}
		},
		schemaBranches,
		new WeakSet()
	)

	const result = state.array || state.object ? state : null
	queryParseChannelsCache.set(querySchema, result)

	return result ?? undefined
}

const mediaKinds: Record<string, number> = /* @__PURE__ */ Object.assign(
	nullObject(),
	{
		Object: 1,
		Array: 1,
		FormData: 1,
		object: 1,
		array: 1,
		File: 3,
		String: 2,
		Number: 2,
		Integer: 2,
		Boolean: 2,
		Null: 2,
		Undefined: 2,
		Literal: 2,
		string: 2,
		number: 2,
		integer: 2,
		boolean: 2,
		null: 2
	}
)

export function schemaMediaKind(schema: any): number | undefined {
	if (!isObj(schema) || '~standard' in schema) return

	const elyType = schema['~elyTyp']
	if (elyType === ELYSIA_TYPES.File || elyType === ELYSIA_TYPES.Files)
		return 3
	if (elyType === ELYSIA_TYPES.Form) return 1

	const direct = mediaKinds[schema['~kind']] ?? mediaKinds[schema.type]
	if (direct) return direct

	const branches = schema.anyOf ?? schema.oneOf ?? schema.allOf
	if (!isArray(branches) || !branches.length) return

	let result: number | undefined
	for (let i = 0; i < branches.length; i++) {
		const branch = schemaMediaKind(branches[i])

		if (branch === undefined || (result !== undefined && result !== branch))
			return

		result = branch
	}

	return result
}

export const isMaybeEmptySchema = (schema: any): boolean =>
	schema?.['~elyTyp'] === ELYSIA_TYPES.MaybeEmpty
