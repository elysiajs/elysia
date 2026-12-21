import type { TSchema } from 'typebox/type'
import type { TLocalizedValidationError } from 'typebox/error'

import { ValidationError } from '../error'
import type { MaybePromise } from '../types'
import { nullObject } from '../utils'
import type { ValidatorOptions } from '../validator'
import { Compile } from './bridge'
import { applyCoercions } from './coerce'
import { Intersect } from './elysia/intersect'
import { dropCompiledSource, nonAdditionalProperties } from './shared'
import { Clone, DecodeUnsafe, HasCodec } from './typebox-value'
import { hasProperty } from './utils'
import { shallowMergeObjects, TypeBoxValidator } from './validator'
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

	const strict = options?.normalize === false
	const rawSchema = TypeBoxValidator.own(
		Array.isArray(raw)
			? // decoding an Intersect cleans each member
				((strict &&
					(raw.length === 1 ? raw[0] : shallowMergeObjects(raw))) ||
				(Intersect(raw) as TSchema))
			: raw
	)
	let coercedSchema = applyCoercions(rawSchema, options?.coerces)

	// a client always sends headers and cookies no route declares
	if (strict && options.slot !== 'headers' && options.slot !== 'cookie')
		coercedSchema = nonAdditionalProperties(
			coercedSchema as any
		) as TSchema

	const compiled = Compile(coercedSchema)
	dropCompiledSource(compiled)
	const hasCodec = HasCodec(coercedSchema)
	const stripsRejected = !strict && hasClosedObject(coercedSchema)
	const asyncTbv = TypeBoxValidator.isAsyncMember(coercedSchema, compiled)
		? createValidator(rawSchema, {
				coerces: options?.coerces,
				normalize: options?.normalize,
				models: options?.models,
				sanitize: options?.sanitize
			})
		: null

	// `Decode` cleans and converts before it checks: a closed schema would
	// accept unknown keys and drop a union's
	const decode = (value: unknown) => {
		if (!strict) return compiled.Clean(compiled.Decode(value))
		if (!compiled.Check(value)) throw new Error('Invalid value')

		return DecodeUnsafe(nullObject(), coercedSchema, Clone(value))
	}

	return {
		isAsync: asyncTbv !== null,
		check(value: unknown) {
			if (!hasCodec) return compiled.Check(value)

			try {
				decode(value)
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
					return decode(v)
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

			return strict ? v : compiled.Clean(v)
		}
	}
}
