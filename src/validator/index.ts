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
import {
	isAsyncFunction,
	isMergeable,
	isSingleSchema,
	mergeResults
} from '../utils'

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
		const members = [schema, ...(options?.schemas ?? [])]
			.filter((member) => member != null)
			.map((member) =>
				toStatusBased(
					Validator.reference(member as any, options?.models) as any
				)
			)
		if (!members.length) return

		// a merged guard may be the only one to declare a status
		const statuses = new Set(members.flatMap(Object.keys))

		// a `Map`: a numeric key on an object allocates storage sized to it
		return new Map(
			Array.from(statuses, (status): [number, Validator] => {
				const [own, ...schemas] = members
					.map((member) => member[status as any])
					.filter(Boolean)

				return [
					+status,
					(own as unknown) instanceof Validator
						? (own as unknown as Validator)
						: Validator.create(own as any, {
								...options,
								slot: options?.aot
									? (`response:${status}` as ValidatorSlot)
									: undefined,
								schemas
							})
				]
			})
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

	EncodeFrom(value: unknown, type?: string, allowAsync?: boolean) {
		return this.From(value, type, allowAsync)
	}

	From(value: unknown, type?: string, allowAsync = this.isAsync): unknown {
		return runStandard(this.#validate, value, type, allowAsync)
	}
}

export class MultiValidator extends Validator {
	override isAsync = false

	// for the query parser: which keys a TypeBox member takes as an array
	schema?: { allOf: TSchema[] }

	#members: (CompiledMultiTypeBoxMember | StandardValidator)[] = []

	// the member that checks the route's own schema
	#own = 0

	constructor(
		schema: TSchema | StandardSchemaV1Like,
		options: ValidatorOptions
	) {
		super()

		const objects: TSchema[] = []
		const compile = (schemas: TSchema[]) =>
			compileMultiTypeBoxMember(schemas, options, (s, o) =>
				Validator.create(s, o)
			)

		for (const current of [schema, ...options.schemas!] as (
			| TSchema
			| StandardSchemaV1Like
		)[])
			if ('~kind' in current)
				if (current['~kind'] === 'Object') objects.push(current)
				else this.#members.push(compile([current]))
			else if ('~standard' in current) {
				this.mayReturnPromise = true
				this.#members.push(new StandardValidator(current))
			} else throw new Error(UNSUPPORTED_SCHEMA)

		if (objects.length) {
			if (objects[0] === schema) this.#own = this.#members.length
			this.#members.push(compile(objects))
		}

		this.isAsync = this.#members.some((member) => member.isAsync)

		if (options.slot === 'query')
			this.schema = {
				allOf: this.#members.flatMap((member) =>
					'schema' in member ? member.schema : []
				)
			}
	}

	Check(value: unknown): boolean {
		return this.#members.every((member) => member.Check(value as never))
	}

	Errors(value: unknown): TLocalizedValidationError[] {
		return this.#members.flatMap((member) => member.Errors(value))
	}

	EncodeFrom(
		value: unknown,
		type?: string,
		allowAsync = this.isAsync
	): MaybePromise<unknown> {
		return this.#run('EncodeFrom', value, 0, undefined, type, allowAsync)
	}

	From(
		value: unknown,
		type?: string,
		allowAsync = this.isAsync
	): MaybePromise<unknown> {
		return this.#run('From', value, 0, undefined, type, allowAsync)
	}

	#run(
		direction: 'From' | 'EncodeFrom',
		value: unknown,
		start: number,
		merged: unknown,
		type: string | undefined,
		allowAsync: boolean
	): MaybePromise<unknown> {
		for (let i = start; i < this.#members.length; i++) {
			const member = this.#members[i]
			if (member.isAsync && !allowAsync) throw asyncStandardSchemaError()

			const result: unknown = member[direction](
				value as never,
				type,
				allowAsync
			)

			if (result instanceof Promise)
				// eslint-disable-next-line sonarjs/function-inside-loop
				return result.then((settled) =>
					this.#run(
						direction,
						value,
						i + 1,
						this.#merge(merged, settled, i),
						type,
						allowAsync
					)
				)

			merged = this.#merge(merged, result, i)
		}

		return merged
	}

	// where results can't merge, the handler gets what the route's own schema
	// returned
	#merge(merged: unknown, result: unknown, index: number) {
		if (index && isMergeable(merged, result))
			return mergeResults(merged, result)

		return index === 0 || index === this.#own ? result : merged
	}
}
