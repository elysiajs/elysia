import type { TSchema } from 'typebox/type'
import type { TLocalizedValidationError } from 'typebox/error'

import { ValidationError } from '../error'
import { type AnySchema, type StandardSchemaV1Like } from '../type'

import type { ElysiaConfig, MaybePromise } from '../types'
import type { CoerceOption } from '../type/coerce'
import type { ProgramId, ValidatorSlot } from '../compile/aot'
import type { TypeBoxValidator } from '../type/validator'

import {
	createTypeBoxValidator,
	clearTypeboxCaches,
	compileMultiTypeBoxMember,
	type CompiledMultiTypeBoxMember
} from '../type/bridge'
import { assignOwn } from '../utils'
import { isAsyncFunction, isSingleSchema } from '../compile/utils'

export interface ValidatorOptions {
	app?: { ['~programId']?: ProgramId }
	models?: Record<keyof any, AnySchema>
	schemas?: AnySchema[]
	coerces?: CoerceOption[]
	normalize?: boolean | 'exactMirror' | 'typebox'
	sanitize?: ElysiaConfig<any, any>['sanitize']
	aot?: { method: string; path: string }
	slot?: ValidatorSlot
	// precompile config / `.compile()`
	eager?: boolean
}

export interface ResponseValidatorOptions extends Omit<
	ValidatorOptions,
	'schemas'
> {
	schemas?: Record<number, AnySchema>[]
}

export type ToSubTypeValidator<T> = T extends AnySchema
	? T extends TSchema
		? TypeBoxValidator<T>
		: StandardValidator
	: never

const UNSUPPORTED_SCHEMA =
	'Elysia Validator support only TypeBox and Standard Schema'

function shiftSchema<T, O extends { schemas?: any[] }>(
	schema: T | undefined | null,
	options?: O
): [T, O | undefined] | undefined {
	if (schema != null) return [schema, options]
	if (!options?.schemas?.length) return
	return [
		options.schemas[0],
		{ ...options, schemas: options.schemas.slice(1) }
	]
}

export abstract class Validator {
	isAsync: boolean = true
	mayReturnPromise = false

	abstract Check(value: unknown): boolean
	abstract Errors(value: unknown): TLocalizedValidationError[]

	static reference(
		schema: string | TSchema | StandardSchemaV1Like,
		models: Record<keyof any, AnySchema> | undefined
	): AnySchema {
		if (typeof schema !== 'string') return schema as unknown as AnySchema
		if (models && schema in models) return models[schema]

		throw new Error(`Schema reference "${schema}" not found in models`)
	}

	From?(
		value: unknown,
		type?: string,
		allowAsync?: boolean
	): MaybePromise<unknown>

	Clean: ((value: unknown) => unknown) | undefined

	static create<const Schema extends TSchema>(
		schema: Schema,
		options?: ValidatorOptions
	): TypeBoxValidator<Schema>

	static create<const Schema extends StandardSchemaV1Like>(
		schema: Schema,
		options?: ValidatorOptions
	): StandardValidator

	static create(
		schema: undefined | null,
		options?: ValidatorOptions
	): Validator | undefined

	static create(
		name: AnySchema | string | undefined | null,
		options?: ValidatorOptions
	) {
		const shifted = shiftSchema(name, options)
		if (!shifted) return
		;[name, options] = shifted

		const schema = Validator.reference(name, options?.models)

		if (options?.schemas?.some((v) => typeof v === 'string')) {
			const models = options.models
			options = {
				...options,
				schemas: options.schemas.map((v) =>
					Validator.reference(v as any, models)
				)
			}
		}

		if (
			schema != null &&
			typeof (schema as any).Check === 'function' &&
			'evaluateResult' in schema &&
			!('~standard' in schema)
		)
			throw new Error(
				'[Elysia] Compiled schema detected. Please pass t.Schema instead.'
			)

		const isTB = (s: object) => '~kind' in s || '~elyAcl' in s
		let isIntersectable = false

		if (options?.schemas?.length) {
			if ('~kind' in schema && options.schemas.every(isTB))
				isIntersectable = true
			else return new MultiValidator(schema, options) as any
		}

		if (isTB(schema))
			return createTypeBoxValidator(
				schema as TSchema,
				options,
				typeof name === 'string' ? name : undefined,
				isIntersectable
			) as any

		if ('~standard' in schema) return new StandardValidator(schema) as any

		throw new Error(UNSUPPORTED_SCHEMA)
	}

	static response(
		schema:
			| TSchema
			| StandardSchemaV1Like
			| Record<number, TSchema | StandardSchemaV1Like>
			| undefined
			| null,
		options?: ResponseValidatorOptions
	): Map<number, Validator> | undefined {
		const shifted = shiftSchema(schema as any, options)
		if (!shifted) return
		;[schema, options] = shifted

		schema = Validator.reference(schema as any, options?.models)

		// a `Map`: a numeric key on an object allocates storage sized to it
		return new Map(
			Object.entries(toStatusBased(schema as any)).map(
				([k, v]): [number, Validator] => [
					+k,
					v instanceof Validator
						? v
						: Validator.create(v as any, {
								...options,
								slot: options?.aot
									? (`response:${k}` as ValidatorSlot)
									: undefined,
								schemas: options?.schemas
									?.map((s) => toStatusBased(s)[k as any])
									?.filter(Boolean)
							})
				]
			)
		)
	}

	static clear() {
		clearTypeboxCaches()
	}
}

// a single TypeBox / Standard / Acl schema vs a `Record<status, schema>` map
const toStatusBased = (
	schema:
		| TSchema
		| StandardSchemaV1Like
		| Record<number, TSchema | StandardSchemaV1Like>
): Record<number, AnySchema> =>
	isSingleSchema(schema)
		? { 200: schema as unknown as AnySchema }
		: (schema as Record<number, AnySchema>)

const isAsyncStandardSchema = (schema: StandardSchemaV1Like) =>
	isAsyncFunction((schema['~standard'] as any).validate)

const asyncStandardSchemaError = () =>
	new Error(
		'[Elysia] An asynchronous Standard Schema was used where only synchronous validation is supported.'
	)

type StandardValidate = (
	value: unknown
) =>
	| { value: unknown }
	| { issues: unknown[] }
	| Promise<{ value: unknown } | { issues: unknown[] }>

function syncStandard(validate: StandardValidate, value: unknown): any {
	const q = validate(value)
	if (typeof (q as any)?.then === 'function') throw asyncStandardSchemaError()

	return q
}

const unwrapStandard = (r: any, type: string | undefined, value: unknown) => {
	if (r.issues) throw new ValidationError(type, value, r.issues)

	return r.value
}

function runStandard(
	validate: StandardValidate,
	value: unknown,
	type: string | undefined,
	allowAsync: boolean
): unknown {
	const q = validate(value)
	if (typeof (q as any)?.then === 'function') {
		if (!allowAsync) throw asyncStandardSchemaError()

		return Promise.resolve(q).then((r) => unwrapStandard(r, type, value))
	}

	return unwrapStandard(q, type, value)
}

export class StandardValidator extends Validator {
	override mayReturnPromise = true

	#validate: StandardValidate

	constructor(schema: StandardSchemaV1Like) {
		super()

		// @ts-expect-error
		this.#validate = schema['~standard'].validate
		this.isAsync = isAsyncStandardSchema(schema)
	}

	Check(value: unknown): boolean {
		return 'value' in syncStandard(this.#validate, value)
	}

	Errors(value: unknown): TLocalizedValidationError[] {
		return syncStandard(this.#validate, value).issues ?? []
	}

	EncodeFrom(value: unknown) {
		return this.From(value)
	}

	From(value: unknown, type?: string, allowAsync = this.isAsync): unknown {
		return runStandard(this.#validate, value, type, allowAsync)
	}
}

export class MultiValidator extends Validator {
	override isAsync = false

	#schemas: (CompiledMultiTypeBoxMember | StandardSchemaV1Like)[]

	constructor(
		schema: TSchema | StandardSchemaV1Like,
		options: ValidatorOptions
	) {
		super()

		let typeboxObjects: TSchema[] | undefined
		const schemas = [schema].concat(options.schemas!) as (
			| TSchema
			| StandardSchemaV1Like
			| CompiledMultiTypeBoxMember
		)[]

		const compile = (target: TSchema | TSchema[]) => {
			const member = compileMultiTypeBoxMember(target, options, (s, o) =>
				Validator.create(s, o)
			)
			if (member.isAsync) this.isAsync = true
			return member
		}

		for (let i = 0; i < schemas.length; i++) {
			const current = schemas[i]
			const isTypeBox = '~kind' in current

			if (!isTypeBox && !('~standard' in current))
				throw new Error(UNSUPPORTED_SCHEMA)

			if (isTypeBox) {
				if (current['~kind'] === 'Object') {
					;(typeboxObjects ??= []).push(current as TSchema)
					schemas.splice(i--, 1)
				} else schemas[i] = compile(current as TSchema)
			} else {
				this.mayReturnPromise = true
				if (isAsyncStandardSchema(current as StandardSchemaV1Like))
					this.isAsync = true
			}
		}

		if (typeboxObjects) schemas.push(compile(typeboxObjects))

		this.#schemas = schemas as (
			| CompiledMultiTypeBoxMember
			| StandardSchemaV1Like
		)[]
	}

	static #merge(
		snapshot: Record<string, unknown> | unknown[] | undefined,
		result: any
	): Record<string, unknown> | unknown[] {
		if (snapshot === undefined) return result
		if (Array.isArray(snapshot) && Array.isArray(result)) {
			snapshot.push(...result)
			return snapshot
		}

		if (typeof snapshot === 'object' && typeof result === 'object')
			// an own `__proto__` would reparent the snapshot — `assignOwn`
			// defines it as inert data instead
			return assignOwn(snapshot, result)

		throw new Error('Unable to merged value with different type')
	}

	Check(value: unknown): boolean {
		return this.#schemas.every((v) =>
			'~standard' in v
				? !syncStandard((v['~standard'] as any).validate, value).issues
				: v.check(value)
		)
	}

	Errors(value: unknown): TLocalizedValidationError[] {
		const errors: TLocalizedValidationError[] = []

		for (const schema of this.#schemas)
			if ('~standard' in schema) {
				const issues = syncStandard(
					(schema['~standard'] as any).validate,
					value
				).issues
				if (issues) errors.push(...issues)
			} else errors.push(...schema.errors(value))

		return errors
	}

	EncodeFrom(value: unknown) {
		return this.From(value)
	}

	From(
		value: unknown,
		type?: string,
		allowAsync = this.isAsync
	): MaybePromise<unknown> {
		return this.#fromLoop(value, 0, undefined, type, allowAsync)
	}

	#fromLoop(
		value: unknown,
		start: number,
		snapshot: Record<string, unknown> | unknown[] | undefined,
		type?: string,
		allowAsync = this.isAsync
	): MaybePromise<unknown> {
		for (let i = start; i < this.#schemas.length; i++) {
			const validator = this.#schemas[i]
			let next: unknown
			let pending: boolean

			if ('~standard' in validator) {
				next = runStandard(
					(validator['~standard'] as any).validate,
					value,
					type,
					allowAsync
				)
				pending = next instanceof Promise
			} else {
				if (validator.isAsync && !allowAsync)
					throw asyncStandardSchemaError()

				next = validator.from(value, this.#schemas.length > 1, type)
				pending = validator.isAsync
			}

			if (pending)
				return (next as Promise<unknown>).then(
					// eslint-disable-next-line sonarjs/function-inside-loop
					(result) =>
						this.#fromLoop(
							value,
							i + 1,
							MultiValidator.#merge(snapshot, result),
							type,
							allowAsync
						)
				)

			snapshot = MultiValidator.#merge(snapshot, next)
		}

		return snapshot!
	}
}
