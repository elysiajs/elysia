import type {
	TObject,
	TObjectOptions,
	TProperties,
	TUnion
} from 'typebox'

import { ELYSIA_TYPES } from '../constants'
import { jsonString, type JsonString } from './json-string'
import { ObjectType } from './object'
import { Union } from './union'
import { elyType, getMeta } from './utils'
import { nullObject } from '../../utils'

export function ObjectString<T extends TProperties>(
	property: T,
	_options?: TObjectOptions
): TUnion<[TObject<T>, JsonString<TObject<T>>]> {
	const [{ properties, ...constraints }, meta] = getMeta(
		(_options ?? nullObject()) as any
	)
	const object = ObjectType(property, constraints)

	return elyType(
		ELYSIA_TYPES.ObjectString,
		Union([object, jsonString(object, 123, 'must be an object')], meta)
	) as any
}
