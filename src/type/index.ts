import type * as TypeBoxType from 'typebox/type'
import type { System as TypeBoxSystem } from 'typebox/system'
import type * as TypeRegistry from './exports'

import { setupTypebox } from './compat'
import { loadTypeNamespace, markTypeUsed } from './typebox-type'
import { typeSystem } from './typebox-system-require'

import { Accelerate } from './elysia/accelerate'
import { ArrayType } from './elysia/array'
import { ArrayBufferType } from './elysia/array-buffer'
import { ArrayString } from './elysia/array-string'
import { BooleanType } from './elysia/boolean'
import { BooleanString } from './elysia/boolean-string'
import { Cookie } from './elysia/cookie'
import { DateType } from './elysia/date'
import { File } from './elysia/file'
import { Files } from './elysia/files'
import { Form } from './elysia/form'
import { Integer } from './elysia/integer'
import { Intersect } from './elysia/intersect'
import { IntegerString } from './elysia/integer-string'
import {
	CompositeType,
	EvaluateType,
	InterfaceType,
	MappedType,
	OmitType,
	PartialType,
	PickType,
	ReadonlyObjectType,
	RequiredType
} from './elysia/keep-config'
import { MaybeEmpty } from './elysia/maybe-empty'
import { NoValidate } from './elysia/no-validate'
import { Nullable } from './elysia/nullable'
import { NumberType } from './elysia/number'
import { Numeric } from './elysia/numeric'
import { NumericEnum } from './elysia/numeric-enum'
import { ObjectType } from './elysia/object'
import { ObjectString } from './elysia/object-string'
import { Optional } from './elysia/optional'
import { Problem } from './elysia/problem'
import { StringType } from './elysia/string'
import { Uint8ArrayType } from './elysia/uint8-array'
import { Union } from './elysia/union'
import { UnionEnum } from './elysia/union-enum'

type TypeBuilder = Omit<typeof TypeBoxType, keyof typeof TypeRegistry> &
	typeof TypeRegistry

setupTypebox()

/**
 * A namespace object that materializes `typebox/type` only when a key it does
 * not own is actually read
 */
/*#__NO_SIDE_EFFECTS__*/
function lazyNamespace<T extends object>(
	resolve: () => Record<PropertyKey, any>,
	overrides: object,
	onRead?: () => void
): T {
	return new Proxy(overrides, {
		get: (target, key, receiver) => {
			onRead?.()

			return key in target
				? Reflect.get(target, key, receiver)
				: resolve()[key as any]
		},
		has: (target, key) => key in target || key in resolve(),
		ownKeys(target) {
			const keys = Object.keys(resolve())

			for (const key of Object.getOwnPropertyNames(target))
				if (!keys.includes(key)) keys.push(key)

			return keys
		},
		getOwnPropertyDescriptor(target, key) {
			if (Object.hasOwn(target, key))
				return Reflect.getOwnPropertyDescriptor(target, key)

			const ns = resolve()
			if (!Object.hasOwn(ns, key)) return

			// an accessor stays lazy: `TypeSystem.Locale` loads when read, not listed
			const get = Reflect.getOwnPropertyDescriptor(ns, key)!.get
			if (get) return { get, enumerable: true, configurable: true }

			return {
				value: ns[key],
				enumerable: true,
				writable: true,
				configurable: true
			}
		},
		// Sealing/freezing cannot work, the TypeBox-provided keys do not live
		// on the target and cannot be re-defined onto it
		// Refuse up front so `Object.freeze(t)` throws before it makes the
		// target non-extensible; otherwise the failed freeze would leave `ownKeys` permanently
		preventExtensions: () => false,
		set: (target, key, value) => Reflect.set(target, key, value)
	}) as T
}

export const t = lazyNamespace<TypeBuilder>(
	() => loadTypeNamespace().type,
	{
		Accelerate,
		Array: ArrayType,
		ArrayBuffer: ArrayBufferType,
		ArrayString,
		Boolean: BooleanType,
		BooleanString,
		Composite: CompositeType,
		Cookie,
		Date: DateType,
		Evaluate: EvaluateType,
		File,
		Files,
		Form,
		Integer,
		Interface: InterfaceType,
		Intersect,
		IntegerString,
		Mapped: MappedType,
		MaybeEmpty,
		NoValidate,
		Nullable,
		Number: NumberType,
		Numeric,
		NumericEnum,
		Object: ObjectType,
		ObjectString,
		Omit: OmitType,
		Optional,
		Partial: PartialType,
		Pick: PickType,
		Problem,
		ReadonlyObject: ReadonlyObjectType,
		Required: RequiredType,
		String: StringType,
		Uint8Array: Uint8ArrayType,
		Union,
		UnionEnum
	},
	markTypeUsed
)

export { setupTypebox } from './compat'

/**
 * `typebox/system` is a subgraph of `typebox/type`, so a static re-export here
 * would pin ~231 KB of the deferral back into the eager graph. The proxy also
 * guarantees Elysia's own `Settings` default lands BEFORE the namespace is
 * handed out, keeping a user's explicit `TypeSystem.Settings.Set(...)` last —
 * the ordering the eager `setupTypebox()` used to provide
 */
export const TypeSystem: typeof TypeBoxSystem = lazyNamespace(
	() => typeSystem(loadTypeNamespace().system),
	/*#__PURE__*/ Object.create(null)
)
export {
	fileType,
	setFileTypeDetector,
	type FileTypeDetector
} from './elysia/file-type'
export { TypeBoxValidator } from './validator'
export type {
	BaseSchema,
	AnySchema,
	TypeBoxSchema,
	StandardSchemaV1Like,
	StandardJSONSchemaV1Like
} from './types'
