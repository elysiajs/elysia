// Not in sucrose.ts because of circular dependency
import type { Sucrose } from './sucrose'

export const inferenceKeys = [
	'query',
	'headers',
	'body',
	'cookie',
	'set',
	'route',
	'afterResponse',
	'url'
] as const

export const defaultInference = (fill = false): Sucrose.Inference => ({
	query: fill,
	headers: fill,
	body: fill,
	cookie: fill,
	set: fill,
	route: fill,
	...(fill ? { afterResponse: true, url: true } : {})
})

export function declaredInference(fn: unknown) {
	if (typeof fn !== 'function') return

	const value = Object.getOwnPropertyDescriptor(fn, '~inference')?.value
	if (value === null || typeof value !== 'object') return

	const declared = defaultInference()

	for (const field of inferenceKeys)
		if (value[field] === true) declared[field] = true

	// may be written before this field existed
	if (!Object.hasOwn(value, 'url') || value.url !== false)
		declared.url = true

	return Object.freeze(declared)
}
