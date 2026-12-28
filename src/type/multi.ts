import type { TSchema } from 'typebox/type'

import type { AnySchema } from '.'
import type { ValidatorOptions } from '../validator'
import { Clone } from './typebox-value'
import type { TypeBoxValidator } from './validator'

export type CompiledMultiTypeBoxMember = Pick<
	TypeBoxValidator<TSchema>,
	'schema' | 'isAsync' | 'Check' | 'Errors' | 'From' | 'EncodeFrom'
>

// The other members read the same value, defaults and codecs write to it
const cloneForMember = (value: any) =>
	value !== null && typeof value === 'object' ? Clone(value) : value

export function compileMultiTypeBoxMember(
	schemas: TSchema[],
	options: ValidatorOptions,
	createValidator: (
		schema: TSchema,
		options: ValidatorOptions
	) => TypeBoxValidator<TSchema>
): CompiledMultiTypeBoxMember {
	const validator = createValidator(schemas[0], {
		...options,
		schemas: schemas.slice(1) as AnySchema[],
		// a manifest holds whole validators, not a member of one
		aot: undefined
	})

	return {
		schema: validator.schema,
		isAsync: validator.isAsync,
		Check: (value) => validator.Check(value),
		Errors: (value) => validator.Errors(value),
		From: (value, type) => validator.From(cloneForMember(value), type),
		EncodeFrom: (value, type) =>
			validator.EncodeFrom(cloneForMember(value), type)
	}
}
