import type { TSchema } from 'typebox/type'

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
import {
	TypeBoxValidatorCache,
	mayHaveFileType
} from './validator/validator-cache'

export type CoerceSlot = 'body' | 'headers' | 'query' | 'params' | 'cookie'

const FILE_TYPES = [ELYSIA_TYPES.File, ELYSIA_TYPES.Files]

export function coercesForSlot(
	slot: CoerceSlot,
	schema: AnySchema,
	merged?: AnySchema[]
): CoerceOption[] | undefined {
	switch (slot) {
		case 'body': {
			// a t.Form body is multipart: its fields arrive as strings like a query's
			let needs = false
			for (let i = -1, len = merged?.length ?? 0; i < len; i++) {
				const s = i < 0 ? schema : merged![i]
				if (!s || (i >= 0 && (s === schema || !('~kind' in s))))
					continue
				if (
					(s as any)['~elyTyp'] === ELYSIA_TYPES.Form ||
					(mayHaveFileType(s) && hasTypes(FILE_TYPES, s))
				)
					return coerceFormData()
				needs ||= TypeBoxValidatorCache.meta(s as TSchema).hasBodyCoerce
			}

			return needs ? coerceBody() : undefined
		}
		case 'query':
			return coerceQuery()
		case 'params':
			return coerceRoot()
		default:
			return coerceStringToStructure()
	}
}
