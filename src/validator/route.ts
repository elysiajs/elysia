import { Validator, ValidatorOptions, type ToSubTypeValidator } from '.'

import { coercesForSlot, type CoerceSlot } from '../type/bridge'

import type { AnySchema } from '../type'

interface RouteSchema {
	body?: AnySchema
	headers?: AnySchema
	query?: AnySchema
	params?: AnySchema
	cookie?: AnySchema
	response?: Record<number, AnySchema>
}

export interface RouteValidatorOptions
	extends Omit<ValidatorOptions, 'coerces' | 'schemas' | 'slot'> {
	schemas?: RouteSchema[]
}

const isTb = (schema: AnySchema) => '~kind' in schema

function pickMerge<K extends keyof RouteSchema>(
	schemas: RouteSchema[] | undefined,
	key: K
): NonNullable<RouteSchema[K]>[] | undefined {
	if (!schemas) return

	let result: NonNullable<RouteSchema[K]>[] | undefined

	for (let i = 0; i < schemas.length; i++) {
		const v = schemas[i][key]
		if (v) (result ??= []).push(v)
	}

	return result
}

const SLOTS: readonly CoerceSlot[] = [
	'body',
	'headers',
	'query',
	'params',
	'cookie'
]

export class RouteValidator<const in out T extends RouteSchema> {
	body: ToSubTypeValidator<T['body']> | undefined
	headers: ToSubTypeValidator<T['headers']> | undefined
	query: ToSubTypeValidator<T['query']> | undefined
	params: ToSubTypeValidator<T['params']> | undefined
	cookie: ToSubTypeValidator<T['cookie']> | undefined
	response: Map<number, Validator> | undefined

	constructor(route: T, options?: RouteValidatorOptions) {
		if (!route) return

		const mergeSchemas = options?.schemas

		for (const slot of SLOTS) {
			const merge = pickMerge(mergeSchemas, slot)
			if (!route[slot] && !merge?.length) continue

			const reference = Validator.reference(
				(route[slot] ?? merge![0]) as AnySchema,
				options?.models
			)

			const resolvedMerge =
				merge?.length && (slot === 'body' || !isTb(reference))
					? merge.map((s) =>
							Validator.reference(s as any, options?.models)
						)
					: undefined
			const tb = isTb(reference) ? reference : resolvedMerge?.find(isTb)
			const coerces = tb
				? coercesForSlot(slot, tb, resolvedMerge)
				: undefined

			;(this as any)[slot] = Validator.create(route[slot] as any, {
				...options,
				slot,
				schemas: merge,
				coerces
			})
		}

		const responseMerge = pickMerge(mergeSchemas, 'response')

		this.response = Validator.response(route.response, {
			...options,
			schemas: responseMerge
		}) as any
	}
}
