import { Refine } from '../typebox-type'
import type { Static, TSchema } from 'typebox'

import { fnv1a, evictOldestHalf } from '../../utils'
import type { BaseSchema } from '../types'
import {
	copyNonEnumerable,
	referenceCache,
	SHARED_REFERENCE_CACHE_LIMIT
} from '../shared'

export { elyType } from './primitives'

export function cloneSchema<T extends TSchema>(schema: T): T {
	const target = { ...schema } as T
	copyNonEnumerable(schema, target)
	return target
}

// `schema`, or a clone of it carrying `property`'s meta (title, default, ...)
export function withMeta<T extends TSchema>(schema: T, property: object): T {
	const [, meta] = getMeta(property as any)

	return meta ? Object.assign(cloneSchema(schema), meta) : schema
}

export function createSharedReference<
	const P extends Record<keyof any, unknown>,
	const T extends TSchema
>(createType: (property: P) => T) {
	const shared = new Map<string, T>()
	referenceCache(shared)

	return (property: P): T => {
		// meta (title, default, error, ...) is per-site, never shared
		if (hasMeta(property)) return createType(property)

		const key = JSON.stringify(property)
		const cached = shared.get(key)

		if (cached) {
			// LRU-touch only at cap: per-hit delete+set permanently grows the
			// JSC heap (bucket churn survives gc/clear)
			if (shared.size >= SHARED_REFERENCE_CACHE_LIMIT) {
				shared.delete(key)
				shared.set(key, cached)
			}

			return cached
		}

		const schema = Object.freeze(createType(property))

		if (shared.size >= SHARED_REFERENCE_CACHE_LIMIT) evictOldestHalf(shared)
		shared.set(key, schema)

		return schema
	}
}

// `const` / `enum` of a number or a boolean, as TypeBox compares a primitive
export const isAllowed = (
	value: number | boolean,
	c: { const?: unknown; enum?: unknown } & object
) =>
	(c.const === undefined || value === c.const) &&
	(!Array.isArray(c.enum) || c.enum.includes(value))

const META_KEYS = [
	'title',
	'description',
	'tags',
	'examples',
	'error',
	'default'
] as const

const hasMeta = (property: Partial<BaseSchema> & Record<keyof any, unknown>) => {
	for (const k of META_KEYS) if (k in property) return true
	return false
}

export function getMeta(
	property: Partial<BaseSchema> & Record<keyof any, unknown>
) {
	if (!hasMeta(property)) return [property] as const

	const rest: Record<string, unknown> = { ...property }
	const meta: Record<string, unknown> = {}

	for (const k of META_KEYS)
		if (k in rest) {
			if (rest[k] !== undefined) meta[k] = rest[k]
			delete rest[k]
		}

	return [rest, meta] as const
}

export const propertyChecksum = (property: object) =>
	fnv1a(JSON.stringify(Object.entries(property)))

export type Refines<T> = [refine: (value: T) => boolean, message: string][]
export function Refines<T extends TSchema>(
	schema: T,
	refines: Refines<Static<T>>
) {
	for (const [refine, message] of refines)
		schema = Refine(schema, refine, () => message)

	return schema
}
