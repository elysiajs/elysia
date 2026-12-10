import { compositionKeys, nullObject, refTargets } from '../utils'
import type { AppCookieConfig } from '../cookie/config'

export interface GatheredCookieConfig {
	config: AppCookieConfig
	fields: Record<string, AppCookieConfig>
	encode?: Record<string, (value: unknown) => unknown>
}

// cookie config, object-level and per field
interface Gathered {
	config: AppCookieConfig
	fields: Record<string, AppCookieConfig>
	// each field's schema, past any `$ref`
	schemas?: Record<string, any>
}

const emptyGathered = (): Gathered => ({
	config: nullObject(),
	fields: nullObject()
})

// a string and a one-item list compare equal
const listKey = (value: unknown) =>
	JSON.stringify(typeof value === 'string' ? [value] : value)

// without `sign` and `~unset` (a field's other way to ask for signing),
// sorted keys, `secrets` as a list
const comparableConfig = (config: Record<string, any>) => {
	const out: Record<string, unknown> = nullObject()
	for (const key of Object.keys(config).sort())
		if (key !== 'sign' && key !== '~unset')
			out[key] = key === 'secrets' ? listKey(config[key]) : config[key]
	return out
}

// string key of a candidate's config ignoring `sign`, for equality
const signlessKey = (from: Gathered) => {
	const fields: Record<string, unknown> = nullObject()
	for (const name of Object.keys(from.fields).sort()) {
		const field = comparableConfig(from.fields[name])
		if (Object.keys(field).length) fields[name] = field
	}
	return JSON.stringify([comparableConfig(from.config), fields])
}

const badRefError = () =>
	new Error(
		'[Elysia] Cookie schema `$ref` is unresolvable or ambiguous; use a model name or `$id` instead'
	)

function foldConfig(into: Record<string, any>, config: any) {
	for (const key in config) {
		const value = config[key]
		const prev = into[key]

		if (value === undefined) continue
		if (prev === undefined) into[key] = value
		else if (key === 'sign')
			into.sign =
				prev === true ||
				value === true ||
				([] as unknown[]).concat(prev, value)
		else if (
			(key === 'secrets' || key === 'legacySignature') &&
			listKey(prev) !== listKey(value)
		)
			throw new Error(
				`[Elysia] Merged cookie schemas disagree on \`${key}\``
			)
	}
}

function fieldCodec(schema: any): ((value: unknown) => unknown) | undefined {
	// a TypeBox codec always carries both directions
	const encode = schema?.['~codec']?.encode
	if (encode) return encode

	let found: ((value: unknown) => unknown) | undefined
	for (const member of schema?.anyOf ?? []) {
		const kind = member?.['~kind']
		if (kind === 'Null' || kind === 'Undefined') continue

		const codec = fieldCodec(member)
		if (!codec || found) return
		found = codec
	}

	return found
}

export function gatherCookieConfig(
	routeSchema: unknown,
	models?: Record<string, unknown>,
	// merge guard and macro entries, outermost first
	schemas?: { cookie?: unknown }[]
): GatheredCookieConfig {
	const roots = [
		routeSchema,
		...(schemas ?? []).map((schema) => schema?.cookie).reverse()
	].map((schema) => (typeof schema === 'string' ? models?.[schema] : schema))

	let findTargets: ReturnType<typeof refTargets> | undefined
	const resolve = (name: string) =>
		(findTargets ??= refTargets(roots, models))(name)

	const gather = (
		schema: any,
		into: Gathered,
		// field name, undefined at the cookie object
		field: string | undefined,
		path: Set<unknown>
	): void => {
		if (!schema || path.has(schema)) return
		path.add(schema)

		const ref = schema.$ref
		const targets = typeof ref === 'string' ? [...resolve(ref)] : [ref]

		if (
			(typeof ref === 'string' && !targets.length) ||
			schema.$dynamicRef !== undefined ||
			schema.$recursiveRef !== undefined
		)
			throw badRefError()

		if (field === undefined) {
			foldConfig(into.config, schema.config)
			for (const name in schema.properties)
				gather(schema.properties[name], into, name, new Set())
		} else {
			if (typeof ref !== 'string')
				(into.schemas ??= nullObject())[field] ??= schema
			if (schema.config)
				foldConfig((into.fields[field] ??= nullObject()), schema.config)
		}

		if (targets.length > 1) {
			// ambiguous name: candidates must agree but `sign`
			let first: string | undefined
			for (const target of targets) {
				const from = emptyGathered()
				gather(target, from, field, path)

				const key = signlessKey(from)
				if ((first ??= key) !== key) throw badRefError()

				foldConfig(into.config, from.config)
				for (const name in from.schemas)
					(into.schemas ??= nullObject())[name] ??= from.schemas[name]
				for (const name in from.fields)
					foldConfig(
						(into.fields[name] ??= nullObject()),
						from.fields[name]
					)
			}
		} else gather(targets[0], into, field, path)

		for (const key of compositionKeys)
			if (Array.isArray(schema[key]))
				for (const member of schema[key])
					gather(member, into, field, path)

		// deferred action: its operand, not t.Pick / t.Omit keys
		if (schema['~kind'] === 'Deferred')
			for (const operand of [].concat(schema.parameters?.[0]))
				gather(operand, into, field, path)

		path.delete(schema)
	}

	const route = emptyGathered()
	for (const root of roots) gather(root, route, undefined, new Set())

	let encode: Record<string, (value: unknown) => unknown> | undefined
	for (const name in route.schemas) {
		const codec = fieldCodec(route.schemas[name])
		if (codec) (encode ??= nullObject())[name] = codec
	}

	return {
		config: route.config,
		fields: route.fields,
		encode
	}
}
