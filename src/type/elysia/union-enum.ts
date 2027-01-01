import { Unsafe } from '../typebox-type'
import type { TSchemaOptions } from 'typebox'

import { defineProperty } from '../../utils'
import { ELYSIA_TYPES } from '../constants'
import { isObj } from '../shared'
import type { NonEmptyArray, TEnumValue, TUnionEnum } from '../types'
import { elyType } from './utils'

const unionEnumKind = { value: 'UnionEnum', enumerable: false } as const
export function UnionEnum<
	const T extends
		| NonEmptyArray<TEnumValue>
		| Readonly<NonEmptyArray<TEnumValue>>
>(values: T, options?: TSchemaOptions) {
	let kind: 'string' | 'number' | 'null' | undefined
	let mixed = false

	for (const v of values) {
		if (isObj(v))
			throw new Error('This type does not support objects or arrays')

		const type = v === null ? 'null' : typeof v

		if (!kind) kind = type as any
		else if (kind !== type) mixed = true
	}

	const schema = defineProperty(
		{ ...options, enum: values },
		'~kind',
		unionEnumKind
	) as any as TUnionEnum<T>

	if (!mixed) schema.type = kind

	return elyType(ELYSIA_TYPES.UnionEnum, Unsafe<T[number]>(schema))
}
