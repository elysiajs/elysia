// Not in sucrose.ts because of circular dependency
import type { Sucrose } from './sucrose'
import {
	freeze,
	getOwnPropertyDescriptor,
	hasOwn,
	isFn
} from './utils'

export const inferenceKeys = [
	'query',
	'headers',
	'body',
	'cookie',
	'set',
	'route',
	'afterResponse',
	'url',
	'request'
] as const

export const defaultInference = (fill = false): Sucrose.Inference => {
	const out: any = {}
	for (let i = 0; i < (fill ? inferenceKeys.length : 6); i++)
		out[inferenceKeys[i]] = fill

	return out
}

export function declaredInference(fn: unknown) {
	if (!isFn(fn)) return

	const value = getOwnPropertyDescriptor(fn, '~inference')?.value
	if (value === null || typeof value !== 'object') return

	const declared = defaultInference()

	for (const field of inferenceKeys)
		if (value[field] === true) declared[field] = true

	// may be written before this field existed
	if (!hasOwn(value, 'url') || value.url !== false) declared.url = true

	return freeze(declared)
}
