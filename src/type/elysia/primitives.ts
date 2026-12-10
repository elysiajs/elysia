import type {
	TArray,
	TBoolean,
	TInteger,
	TIntersect,
	TNull,
	TNumber,
	TNumberOptions,
	TObject,
	TObjectOptions,
	TOptional,
	TProperties,
	TSchema,
	TSchemaOptions,
	TString,
	TStringOptions,
	TUndefined,
	TUnion
} from 'typebox'

import { ELYSIA_TYPES, noEnumerable } from '../constants'
import { evictOldestHalf, isEmpty } from '../../utils'
import {
	copyNonEnumerable,
	referenceCache,
	SHARED_REFERENCE_CACHE_LIMIT
} from '../shared'

export function elyType<T extends TSchema>(
	name: ELYSIA_TYPES[keyof ELYSIA_TYPES],
	schema: T
): T {
	const target = Object.assign(
		Object.create(Object.getPrototypeOf(schema)),
		schema,
		{ '~elyTyp': name }
	) as T

	copyNonEnumerable(schema, target, '~elyTyp')

	return target
}

// `{ type, '~kind' }` builder, frozen singleton when called without options
export function primitive(type: string, kind: string) {
	const empty = Object.freeze(
		Object.defineProperty({ type, '~kind': kind }, '~kind', noEnumerable)
	)

	return (options?: object): any => {
		if (!options || isEmpty(options)) return empty

		const schema = { ...options, type, '~kind': kind }
		return Object.defineProperty(schema, '~kind', noEnumerable)
	}
}

const makeString = (props?: Record<string, unknown>) =>
	Object.defineProperty(
		{ ...props, type: 'string', '~kind': 'String' },
		'~kind',
		noEnumerable
	) as any as TString

const emptyString = Object.freeze(makeString())
const stringFormatCache = new Map<string, TString>()
referenceCache(stringFormatCache)

export function StringType(options?: TStringOptions): TString {
	if (!options) return emptyString

	const totalOptions = Object.keys(options).length
	if (!totalOptions) return emptyString

	if (totalOptions === 1 && options.format) {
		const cached = stringFormatCache.get(options.format)
		if (cached) {
			if (stringFormatCache.size >= SHARED_REFERENCE_CACHE_LIMIT) {
				stringFormatCache.delete(options.format)
				stringFormatCache.set(options.format, cached)
			}

			return cached
		}

		if (stringFormatCache.size >= SHARED_REFERENCE_CACHE_LIMIT)
			evictOldestHalf(stringFormatCache)

		const schema = Object.freeze(makeString({ format: options.format }))
		stringFormatCache.set(options.format, schema)
		return schema
	}

	return makeString(options)
}

const number = /* @__PURE__ */ primitive('number', 'Number')

export function NumberType(options?: TNumberOptions): TNumber {
	return number(options)
}

const boolean = /* @__PURE__ */ primitive('boolean', 'Boolean')

export function BooleanType(options?: TSchemaOptions): TBoolean {
	return boolean(options)
}

const integer = /* @__PURE__ */ primitive('integer', 'Integer')

export function Integer(options?: TNumberOptions): TInteger {
	return integer(options)
}

const objectKind = { value: 'Object', enumerable: false } as const
export function ObjectType<T extends TProperties>(
	properties: T,
	options?: TObjectOptions
): TObject<T> {
	const keys = Object.keys(properties)

	// faster than loop splice despite being O(2n)
	let optional = 0
	for (let i = 0; i < keys.length; i++)
		// @ts-expect-error
		if (properties[keys[i]]['~optional']) optional++

	let required: string[]
	if (optional === 0) required = keys
	else {
		required = new Array(keys.length - optional)
		let j = 0
		for (let i = 0; i < keys.length; i++) {
			const key = keys[i]
			// @ts-expect-error
			if (!properties[key]['~optional']) required[j++] = key
		}
	}

	return Object.defineProperty(
		{ ...options, type: 'object', properties, required },
		'~kind',
		objectKind
	) as any
}

const arrayKind = { value: 'Array', enumerable: false } as const
export function ArrayType<T extends TSchema>(
	items: T,
	options?: TSchemaOptions
): TArray<T> {
	// own `~kind`, see ObjectType
	return Object.defineProperty(
		{ ...options, type: 'array', items },
		'~kind',
		arrayKind
	) as any
}

export const optionalTrue = {
	value: true,
	enumerable: false,
	configurable: true
} as const
let OptionalShared: WeakMap<TSchema, TSchema>
export function Optional<T extends TSchema>(schema: T): TOptional<T> {
	if (OptionalShared?.has(schema)) return OptionalShared.get(schema) as any

	const result = Object.assign(
		Object.create(Object.getPrototypeOf(schema)),
		schema
	)
	copyNonEnumerable(schema, result)
	Object.defineProperty(result, '~optional', optionalTrue)

	OptionalShared ??= new WeakMap()
	OptionalShared.set(schema, result)

	return result
}

export function Union<T extends TSchema[]>(
	schemas: [...T],
	options?: TSchemaOptions
): TUnion<T> {
	const schema = { ...options, '~kind': 'Union', anyOf: schemas }
	return Object.defineProperty(schema, '~kind', noEnumerable) as any
}

export function Intersect<T extends TSchema[]>(
	schemas: [...T],
	options?: TSchemaOptions
): TIntersect<T> {
	const schema = { ...options, '~kind': 'Intersect', allOf: schemas }
	return Object.defineProperty(schema, '~kind', noEnumerable) as any
}

const nullSchema = Object.freeze(
	Object.defineProperty({ type: 'null', '~kind': 'Null' }, '~kind', noEnumerable)
) as unknown as TNull

const undefinedSchema = Object.freeze(
	Object.defineProperty(
		{ type: 'undefined', '~kind': 'Undefined' },
		'~kind',
		noEnumerable
	)
) as unknown as TUndefined

export const Nullable = <T extends TSchema>(
	schema: T,
	options?: TSchemaOptions
) =>
	elyType(
		ELYSIA_TYPES.Nullable,
		Union([schema, nullSchema], { ...options, nullable: true })
	)

export type TMaybeEmpty<T extends TSchema> = TOptional<
	TUnion<[T, TNull, TUndefined]>
> & { '~elyTyp': ELYSIA_TYPES['MaybeEmpty'] }

export function MaybeEmpty<T extends TSchema>(
	schema: T,
	options?: TSchemaOptions
): TMaybeEmpty<T> {
	return Object.defineProperty(
		elyType(
			ELYSIA_TYPES.MaybeEmpty,
			Union([schema, nullSchema, undefinedSchema], {
				...options,
				nullable: true
			})
		),
		'~optional',
		optionalTrue
	) as any
}

export const NoValidate = <T extends TSchema>(v: T, enabled = true) =>
	enabled ? elyType(ELYSIA_TYPES.NoValidate, v) : v

export const primitiveOverrides: Record<string, unknown> = {
	Array: ArrayType,
	Boolean: BooleanType,
	Integer,
	Intersect,
	MaybeEmpty,
	NoValidate,
	Nullable,
	Number: NumberType,
	Object: ObjectType,
	Optional,
	String: StringType,
	Union
}
