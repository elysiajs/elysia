import { primitiveElysiaTypes } from './constants'

function walkComposition(
	schema: any,
	parts: string[],
	seen: WeakSet<object> = new WeakSet()
): unknown {
	if (parts.length === 0) return schema
	if (!schema || typeof schema !== 'object' || seen.has(schema)) return

	seen.add(schema)

	try {
		const branches: any[] | undefined =
			schema.anyOf ?? schema.oneOf ?? schema.allOf

		if (Array.isArray(branches)) {
			for (let i = 0; i < branches.length; i++) {
				const result = walkComposition(branches[i], parts, seen)
				if (result !== undefined) return result
			}
		}

		const [head, ...rest] = parts
		if (schema.properties?.[head])
			return walkComposition(schema.properties[head], rest, seen)

		if (
			schema.additionalProperties &&
			typeof schema.additionalProperties === 'object'
		)
			return walkComposition(schema.additionalProperties, rest, seen)

		if (schema.items) return walkComposition(schema.items, rest, seen)
	} finally {
		seen.delete(schema)
	}
}

// RFC 6901: TypeBox >= 1.3.35 escapes keys in `instancePath` ('~' as '~0',
// '/' as '~1'). Older versions pass keys raw, so there a key holding '/' or
// a literal '~0'/'~1' cannot be told apart and decodes wrong
const decodePointer = (pointer: string) =>
	pointer.replace(/~1/g, '/').replace(/~0/g, '~')

const walkSubSchema = (schema: any, instancePath: string | undefined) =>
	!schema || !instancePath
		? schema
		: walkComposition(
				schema,
				instancePath.split('/').filter(Boolean).map(decodePointer)
			)

export function findSchemaError(schema: unknown, firstIssue: any): unknown {
	if (!schema) return undefined

	let sub: any = walkSubSchema(schema, firstIssue?.instancePath)

	// TypeBox reports a missing required key at its object: use the
	// first missing key that has its own error (only on a plain
	// object, a union's branch keys stay with the union). Not always
	// an array: `scopeIssues` swaps an oversized list for a string
	const missing =
		firstIssue?.keyword === 'required' && sub?.properties
			? firstIssue.params?.requiredProperties
			: undefined

	if (Array.isArray(missing))
		for (const key of missing)
			if (sub.properties[key]?.error !== undefined) {
				sub = sub.properties[key]
				break
			}

	return sub?.error
}

export function collapseCoercionErrors(schema: unknown, errors: any[]) {
	if (!schema || !errors.length) return errors

	let coercionPaths: Map<string, boolean> | undefined
	let seen: Set<string> | undefined
	let out: any[] | undefined

	for (let i = 0; i < errors.length; i++) {
		const e = errors[i]
		const path = e?.instancePath

		if (
			typeof path !== 'string' ||
			typeof e?.schemaPath !== 'string' ||
			(e.keyword !== 'anyOf' && !e.schemaPath.includes('/anyOf'))
		) {
			out?.push(e)
			continue
		}

		coercionPaths ??= new Map()
		let isCoercion = coercionPaths.get(path)
		if (isCoercion === undefined) {
			const sub: any = walkSubSchema(schema, path)
			isCoercion =
				!!sub?.['~elyTyp'] && primitiveElysiaTypes.has(sub['~elyTyp'])
			coercionPaths.set(path, isCoercion)
		}

		if (!isCoercion) {
			out?.push(e)
			continue
		}

		out ??= errors.slice(0, i)
		seen ??= new Set()

		if (seen.has(path)) continue
		seen.add(path)

		const internal = e.keyword === '~refine' || e.keyword === 'anyOf'
		out.push({
			...e,
			keyword: internal ? 'type' : e.keyword,
			schemaPath: e.schemaPath.replace(/\/anyOf(\/\d+)?$/, ''),
			params: internal ? {} : e.params,
			message: internal ? (e.params?.message ?? e.message) : e.message
		})
	}

	return out ?? errors
}
