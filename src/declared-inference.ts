// Not in sucrose.ts because of circular dependency
import type { Sucrose } from './sucrose'

const declarable = [
	'query',
	'headers',
	'body',
	'cookie',
	'set',
	'route',
	'afterResponse'
] as const

export function declaredInference(fn: unknown) {
	if (typeof fn !== 'function') return

	const value = Object.getOwnPropertyDescriptor(fn, '~inference')?.value
	if (value === null || typeof value !== 'object') return

	const declared: Sucrose.Inference = {
		query: false,
		headers: false,
		body: false,
		cookie: false,
		set: false,
		route: false
	}

	for (const field of declarable)
		if (value[field] === true) declared[field] = true

	return Object.freeze(declared)
}
