import { Create } from './typebox-value'
import { freeze, getPrototypeOf, isArray, isFn } from '../utils'
import { isObj } from './shared'

const expectedCache = new WeakMap<object, unknown>()

function freezeExpected(value: unknown) {
	if (!isObj(value)) return !isFn(value)
	if (!isArray(value) && (value as any).constructor !== Object) return

	for (const key in value as any)
		if (!freezeExpected((value as any)[key])) return

	return freeze(value)
}

function isCacheableExpected(value: unknown, visited = new Set<object>()) {
	if (value === null || value === undefined) return true

	const t = typeof value
	if (t === 'string' || t === 'number' || t === 'boolean' || t === 'bigint')
		return true

	if (t !== 'object') return false
	const obj = value as object

	if (visited.has(obj)) return true

	const proto = getPrototypeOf(obj)
	if (proto !== Object.prototype && proto !== null && !isArray(obj))
		return false

	visited.add(obj)

	for (const key in obj)
		if (!isCacheableExpected((obj as any)[key], visited)) return false

	return true
}

export function expectedForSchema(schema: unknown): unknown {
	if (!schema) return undefined

	if (typeof schema === 'object' && expectedCache.has(schema))
		return expectedCache.get(schema)

	try {
		const created = Create(schema as any)

		if (isCacheableExpected(created))
			try {
				const snapshot = structuredClone(created)
				if (typeof schema === 'object' && freezeExpected(snapshot))
					expectedCache.set(schema, snapshot)

				return snapshot
			} catch {
				return created
			}

		// just recreate exotic value (class instance, Date, etc.)
		return created
	} catch {
		return undefined
	}
}
