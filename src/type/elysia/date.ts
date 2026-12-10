import { Codec, Refine, Unsafe } from '../typebox-type'

import { NumberType } from './number'
import type { Type } from 'typebox'

import { isEmpty } from '../../utils'
import { ELYSIA_TYPES } from '../constants'
import type { DateOptions } from '../types'
import { StringType } from './string'
import { Union } from './union'
import { cloneSchema, createSharedReference, elyType, getMeta } from './utils'

const ISO8601 = /T\d\d(?::\d\d){1,2} \d\d:\d\d$/
const removeTime = / (\d{2}:\d{2})$/

function toDate(value: string | number) {
	const date = new Date(value)

	return isNaN(date.getTime()) &&
		typeof value === 'string' &&
		ISO8601.test(value)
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
			Refine(
				Unsafe<Date>({ '~kind': 'Date' }),
				(value) => value instanceof Date,
				() => 'must be Date'
			),
			Refine(
				StringType(),
				(value) => !isNaN(toDate(value).getTime()),
				() => 'must be Date'
			),
			NumberType()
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
			return value + ''
		})

	if (!property || isEmpty(property))
		return (emptyDate ??= Object.freeze(
			elyType(ELYSIA_TYPES.Date, StringifiedDate)
		)) as any

	sharedDate ??= createSharedReference(DateWithProperty)
	return sharedDate(property)
}

function DateWithProperty(options: DateOptions) {
	const checks: [bad: (t: number) => boolean, msg: string][] = []
	const bound = (
		v: unknown,
		bad: (t: number, b: number) => boolean,
		label: string
	) => {
		if (typeof v === 'number')
			checks.push([
				(t) => bad(t, v),
				`date must be ${label} ${new Date(v).toISOString()}`
			])
	}

	bound(options.minimumTimestamp, (t, b) => t < b, 'after or equal to')
	bound(options.maximumTimestamp, (t, b) => t > b, 'before or equal to')
	bound(options.exclusiveMinimumTimestamp, (t, b) => t <= b, 'after')
	bound(options.exclusiveMaximumTimestamp, (t, b) => t >= b, 'before')
	if (typeof options.multipleOfTimestamp === 'number') {
		const step = options.multipleOfTimestamp
		checks.push([
			(t) => t % step !== 0,
			`date timestamp must be a multiple of ${step}`
		])
	}

	let schema: any = StringifiedDate

	if (checks.length) {
		let failed = 'must be Date'

		schema = Refine(
			schema,
			(value: Date | string | number) => {
				const t = (
					value instanceof Date ? value : toDate(value)
				).getTime()

				for (const [bad, msg] of checks)
					if (bad(t)) {
						failed = msg
						return false
					}

				return true
			},
			() => failed
		)
	}

	const [, meta] = getMeta(options as any)
	if (meta) {
		schema = cloneSchema(schema)
		Object.assign(schema, meta)
		if (Array.isArray(schema.anyOf))
			schema.anyOf = schema.anyOf.map((member: any) => {
				const cloned = cloneSchema(member)
				if (meta.default !== undefined) cloned.default = meta.default
				return cloned
			})
	}

	return elyType(ELYSIA_TYPES.Date, schema)
}
