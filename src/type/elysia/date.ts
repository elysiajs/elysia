import { Codec, Refine, Unsafe } from '../typebox-type'

import { NumberType } from './number'
import type { Type } from 'typebox'

import { assign, freeze, isArray, isEmpty, isStr } from '../../utils'
import { ELYSIA_TYPES } from '../constants'
import { isObj, pureRefine } from '../shared'
import type { DateOptions } from '../types'
import { StringType } from './string'
import { Union } from './union'
import { cloneSchema, createSharedReference, elyType, getMeta } from './utils'

const ISO8601 = /T\d\d(?::\d\d){1,2} \d\d:\d\d$/
const removeTime = / (\d{2}:\d{2})$/
const MAX_DATE_TIMESTAMP = 8.64e15

function toDate(value: string | number) {
	const date = new Date(value)

	return isNaN(date.getTime()) && isStr(value) && ISO8601.test(value)
		? new Date(value.replace(removeTime, '+$1'))
		: date
}

type DateSchema = Type.TCodec<
	Type.TUnion<[Type.TUnsafe<Date>, Type.TString, Type.TNumber]>,
	Date
>

let StringifiedDate: DateSchema
let emptyDate: DateSchema
let sharedDate: ReturnType<
	typeof createSharedReference<
		DateOptions,
		ReturnType<typeof DateWithProperty>
	>
>
export function DateType(property?: DateOptions): DateSchema {
	StringifiedDate ??= Codec(
		Union([
			pureRefine(
				Refine(
					Unsafe<Date>({ '~kind': 'Date' }),
					(value) => value instanceof Date,
					() => 'must be Date'
				)
			),
			pureRefine(
				Refine(
					StringType(),
					(value) => !isNaN(toDate(value).getTime()),
					() => 'must be Date'
				)
			),
			pureRefine(
				Refine(
					NumberType(),
					(value) => Math.abs(value) <= MAX_DATE_TIMESTAMP,
					() => 'must be Date'
				)
			)
		])
	)
		.Decode((value) => {
			if (value instanceof Date) return value
			const d = toDate(value)

			if (isNaN(d.getTime()))
				throw new Error(`Expected Date, got: ${String(value)}`)

			return d
		})
		.Encode((value) => {
			if (value instanceof Date) return value.toISOString()

			// left as it is, an object of another union member fails the check
			return isObj(value) ? value : value + ''
		})

	if (!property || isEmpty(property))
		return (emptyDate ??= freeze(
			elyType(ELYSIA_TYPES.Date, StringifiedDate)
		)) as any

	sharedDate ??= createSharedReference(DateWithProperty)
	return sharedDate(property)
}

function DateWithProperty(options: DateOptions) {
	let schema: any = StringifiedDate
	const toTimestamp = (value: Date | string | number) =>
		(value instanceof Date ? value : toDate(value)).getTime()
	const bound = (
		v: unknown,
		bad: (t: number, b: number) => boolean,
		label: string
	) => {
		if (typeof v !== 'number') return
		const msg = `date must be ${label} ${new Date(v).toISOString()}`
		schema = pureRefine(
			Refine(
				schema,
				(value: Date | string | number) => !bad(toTimestamp(value), v),
				() => msg
			)
		)
	}

	bound(options.minimumTimestamp, (t, b) => t < b, 'after or equal to')
	bound(options.maximumTimestamp, (t, b) => t > b, 'before or equal to')
	bound(options.exclusiveMinimumTimestamp, (t, b) => t <= b, 'after')
	bound(options.exclusiveMaximumTimestamp, (t, b) => t >= b, 'before')
	if (typeof options.multipleOfTimestamp === 'number') {
		const step = options.multipleOfTimestamp
		const msg = `date timestamp must be a multiple of ${step}`
		schema = pureRefine(
			Refine(
				schema,
				(value: Date | string | number) =>
					toTimestamp(value) % step === 0,
				() => msg
			)
		)
	}

	const [, meta] = getMeta(options as any)
	if (meta) {
		schema = cloneSchema(schema)
		assign(schema, meta)
		if (isArray(schema.anyOf))
			schema.anyOf = schema.anyOf.map((member: any) => {
				const cloned = cloneSchema(member)
				if (meta.default !== undefined) cloned.default = meta.default
				return cloned
			})
	}

	return elyType(ELYSIA_TYPES.Date, schema)
}
