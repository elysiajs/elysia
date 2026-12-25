import { Decode, Refine } from '../typebox-type'
import type { Type } from 'typebox'
import type { TSchemaOptions } from 'typebox'

import { elyType, getMeta, isAllowed } from './utils'
import { freeze, isArray, isEmpty } from '../../utils'
import { ELYSIA_TYPES } from '../constants'
import { pureRefine } from '../shared'

import { BooleanType } from './boolean'
import { coerced } from './numeric'
import { StringType } from './string'
import { Union } from './union'

type BooleanStringSchema = Type.TUnion<
	[Type.TBoolean, Type.TCodec<Type.TRefine<Type.TString>, boolean>]
>

let StringifiedBoolean: Type.TCodec<Type.TRefine<Type.TString>, boolean>
let emptyBooleanString: Readonly<BooleanStringSchema>
export function BooleanString(
	property?: TSchemaOptions
): Readonly<BooleanStringSchema> {
	StringifiedBoolean ??= pureRefine(
		Decode(
			Refine(
				StringType(),
				(value) => value === 'true' || value === 'false',
				() => 'must be boolean'
			),
			(value) => (value === 'true' ? true : false)
		)
	)

	if (!property || isEmpty(property))
		return (emptyBooleanString ??= freeze(
			elyType(
				ELYSIA_TYPES.BooleanString,
				Union([BooleanType(), StringifiedBoolean])
			)
		))

	const [, meta] = getMeta(property)
	const boolean = BooleanType(property)

	if (property.const === undefined && !isArray(property.enum))
		return elyType(
			ELYSIA_TYPES.BooleanString,
			Union([boolean, StringifiedBoolean], meta)
		)

	return coerced(
		ELYSIA_TYPES.BooleanString,
		boolean,
		StringifiedBoolean,
		meta,
		(value) => value === 'true',
		(value) => isAllowed(value, property),
		'must be boolean'
	)
}
