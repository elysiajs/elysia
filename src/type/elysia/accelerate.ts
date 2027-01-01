import type { Type } from 'typebox'

import { assign } from '../../utils'
import { isFrozen } from '../shared'
import type { StandardJSONSchemaV1Like, StandardSchemaV1Like } from '../types'

export function Accelerate<Schema extends StandardJSONSchemaV1Like>(
	schema: Schema
): Type.TUnsafe<
	Schema extends StandardSchemaV1Like
		? NonNullable<Schema['~standard']['types']>['output']
		: unknown
> {
	const raw =
		// @ts-expect-error
		schema.toJSONSchema?.() ??
		// @ts-expect-error
		schema.toJsonSchema?.() ??
		schema['~standard'].jsonSchema.input({
			target: 'draft-2020-12'
		})

	const jsonSchema = isFrozen(raw) ? assign({}, raw) : raw
	jsonSchema['~elyAcl'] = true

	return jsonSchema
}
