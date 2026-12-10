import type { TSchema } from 'typebox/type'
import type { TLocalizedValidationError } from 'typebox/error'

import { ValidationError } from '../error'
import type { MaybePromise } from '../types'
import type { ValidatorOptions } from '../validator'
import { Compile } from './bridge'
import { applyCoercions } from './coerce'
import { Intersect } from './elysia/intersect'
import { nonAdditionalProperties } from './shared'
import { Clone, HasCodec } from './typebox-value'
import { hasProperty } from './utils'
import { TypeBoxValidator } from './validator'
import { hasClosedObject, stripRejected } from './validator/clean-safe'

export interface CompiledMultiTypeBoxMember {
	isAsync: boolean
	check(value: unknown): boolean
	errors(value: unknown): Iterable<TLocalizedValidationError>
	from(
		value: unknown,
		shouldClone: boolean,
		type?: string
	): MaybePromise<unknown>
}

const cloneForMember = (value: unknown, shouldClone: boolean) =>
	shouldClone && value !== null && typeof value === 'object'
		? Clone(value)
		: value

export function compileMultiTypeBoxMember(
	raw: TSchema | TSchema[],
	options: ValidatorOptions,
	createValidator: (
		schema: TSchema,
		options: ValidatorOptions
	) => TypeBoxValidator<TSchema>
): CompiledMultiTypeBoxMember {
	const hasDefault = Array.isArray(raw)
		? raw.some((s) => hasProperty('default', s as any))
		: hasProperty('default', raw as any)

	const rawSchema = TypeBoxValidator.own(
		Array.isArray(raw) ? (Intersect(raw) as TSchema) : raw
	)
	let coercedSchema = applyCoercions(rawSchema, options?.coerces)
	const shouldClose = options?.normalize === false

	if (shouldClose)
		coercedSchema = nonAdditionalProperties(
			coercedSchema as any
		) as TSchema

	const compiled = Compile(coercedSchema)
	const hasCodec = HasCodec(coercedSchema)
	const stripsRejected = !shouldClose && hasClosedObject(coercedSchema)
	const asyncTbv = TypeBoxValidator.isAsyncMember(coercedSchema, compiled)
		? createValidator(rawSchema, {
				coerces: options?.coerces,
				normalize: options?.normalize,
				models: options?.models,
				sanitize: options?.sanitize
			})
		: null

	return {
		isAsync: asyncTbv !== null,
		check(value: unknown) {
			if (!hasCodec) return compiled.Check(value)

			try {
				;(compiled as any).Decode(value)
				return true
			} catch {
				return false
			}
		},
		errors(value: unknown) {
			return compiled.Errors(value)
		},
		from(value: unknown, shouldClone: boolean, type?: string) {
			if (asyncTbv)
				return asyncTbv.FromAsync(
					cloneForMember(value, shouldClone),
					type
				)

			let v = cloneForMember(value, shouldClone)

			if (hasDefault) v = compiled.Default(v)

			if (hasCodec)
				try {
					return compiled.Clean(compiled.Decode(v))
				} catch {
					throw new ValidationError(type, value, () =>
						compiled.Errors(value)
					)
				}

			if (!compiled.Check(v)) {
				// Under normalize a closed object strips what its Check
				// rejects. TypeBox Clean works in place, on a copy here
				const stripped = stripsRejected
					? stripRejected(
							(x) => compiled.Clean(structuredClone(x)),
							v
						)
					: undefined

				if (stripped === undefined || !compiled.Check(stripped))
					throw new ValidationError(type, value, () =>
						compiled.Errors(v)
					)

				v = stripped
			}

			return compiled.Clean(v)
		}
	}
}
