import type { AnySchema } from '.'
import {
	coerceBody,
	coerceFormData,
	coerceQuery,
	coerceRoot,
	coerceStringToStructure,
	type CoerceOption
} from './coerce'
import { ELYSIA_TYPES } from './constants'
import { hasTypes } from './utils'
import { mayHaveFileType } from './validator/validator-cache'

export type CoerceSlot = 'body' | 'headers' | 'query' | 'params' | 'cookie'

const FILE_TYPES = [ELYSIA_TYPES.File, ELYSIA_TYPES.Files]

export function coercesForSlot(
	slot: CoerceSlot,
	schema: AnySchema
): CoerceOption[] {
	switch (slot) {
		case 'body':
			// a t.Form body is multipart: its fields arrive as strings like a query's
			return (schema as any)['~elyTyp'] === ELYSIA_TYPES.Form ||
				(mayHaveFileType(schema) && hasTypes(FILE_TYPES, schema))
				? coerceFormData()
				: coerceBody()
		case 'query':
			return coerceQuery()
		case 'params':
			return coerceRoot()
		default:
			return coerceStringToStructure()
	}
}
