import type * as TypeBoxType from 'typebox/type'
import type { TAny, TSchema } from 'typebox/type'
import type { System as TypeBoxSystem } from 'typebox/system'
import type * as TypeRegistry from './exports'
import type { setupTypebox as setupTypeboxFn } from './compat'
import type {
	FileTypeDetector,
	fileType as fileTypeFn,
	setFileTypeDetector as setFileTypeDetectorFn
} from './elysia/file-type'
import type { TypeBoxValidator as TypeBoxValidatorClass } from './validator'

import { isBridgeLive, registerTypeboxLoader } from './bridge'
import {
	isTypeboxTypeLoaded,
	isValidatorLoaded,
	loadCompat,
	loadExtended,
	loadFileType,
	loadPrimitives,
	loadSchemaSnapshot,
	loadTypeboxSystemRequire,
	loadTypeboxType,
	loadValidator
} from './lazy-require'

type TypeBuilder = Omit<typeof TypeBoxType, keyof typeof TypeRegistry> &
	typeof TypeRegistry

let typeUsed = false

const markUsed = () => {
	typeUsed = true
	if (isTypeboxTypeLoaded() || isBridgeLive())
		loadTypeboxType().markTypeUsed()
}

registerTypeboxLoader(
	() => {
		if (typeUsed) loadTypeboxType().markTypeUsed()
		loadCompat().setupTypebox()
	},
	() => typeUsed,
	loadSchemaSnapshot
)

const EXT_KEYS = /* @__PURE__ */ new Set(
	'Accelerate ArrayBuffer ArrayString BooleanString Composite Cookie Date Evaluate File Files Form Interface IntegerString Mapped Numeric NumericEnum ObjectString Omit Partial Pick Problem ReadonlyObject Required Uint8Array UnionEnum'.split(
		' '
	)
)

let primLoaded = false
let extLoaded = false

const hydrate = (
	target: Record<PropertyKey, unknown>,
	overrides: Record<string, unknown>
) => {
	for (const k in overrides)
		if (!Object.hasOwn(target, k)) target[k] = overrides[k]
}

const ensurePrim = (target: Record<PropertyKey, unknown>) => {
	if (primLoaded) return
	hydrate(target, loadPrimitives().primitiveOverrides)
	primLoaded = true
}

const ensureExt = (target: Record<PropertyKey, unknown>) => {
	if (extLoaded) return
	hydrate(target, loadExtended().extendedOverrides)
	extLoaded = true
}

const ensureOverride = (
	target: Record<PropertyKey, unknown>,
	key: PropertyKey
) => {
	ensurePrim(target)
	if (
		!extLoaded &&
		!Object.hasOwn(target, key) &&
		typeof key === 'string' &&
		EXT_KEYS.has(key)
	)
		ensureExt(target)
}

const nsDescriptor = (
	resolve: () => Record<PropertyKey, any>,
	target: Record<PropertyKey, unknown>,
	key: PropertyKey
) => {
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
}

const resolveTypeNs = () => loadTypeboxType().loadTypeNamespace().type

export const t: TypeBuilder = /*#__PURE__*/ new Proxy(
	{} as Record<PropertyKey, unknown>,
	{
		get(target, key, receiver) {
			markUsed()
			ensureOverride(target, key)

			return key in target
				? Reflect.get(target, key, receiver)
				: resolveTypeNs()[key as keyof typeof TypeBoxType]
		},
		has(target, key) {
			ensurePrim(target)
			return (
				key in target ||
				(typeof key === 'string' && EXT_KEYS.has(key)) ||
				key in resolveTypeNs()
			)
		},
		ownKeys(target) {
			ensurePrim(target)
			ensureExt(target)

			const prim = loadPrimitives().primitiveOverrides
			const keys = Object.keys(resolveTypeNs())
			const extra: string[] = []
			const user: string[] = []

			for (const key of Object.getOwnPropertyNames(target)) {
				if (keys.includes(key)) continue
				if (Object.hasOwn(prim, key) || EXT_KEYS.has(key))
					extra.push(key)
				else user.push(key)
			}

			extra.sort()
			keys.push(...extra, ...user)

			return keys
		},
		getOwnPropertyDescriptor(target, key) {
			ensureOverride(target, key)
			return nsDescriptor(resolveTypeNs, target, key)
		},
		preventExtensions: () => false,
		set: (target, key, value) => Reflect.set(target, key, value)
	}
) as unknown as TypeBuilder

export const setupTypebox: typeof setupTypeboxFn = (options) => {
	if (typeUsed) loadTypeboxType().markTypeUsed()
	return loadCompat().setupTypebox(options)
}

const resolveSystemNs = () =>
	loadTypeboxSystemRequire().typeSystem(
		loadTypeboxType().loadTypeNamespace().system
	)

/**
 * `typebox/system` is a subgraph of `typebox/type`, so a static re-export here
 * would pin ~231 KB of the deferral back into the eager graph. The proxy also
 * guarantees Elysia's own `Settings` default lands BEFORE the namespace is
 * handed out, keeping a user's explicit `TypeSystem.Settings.Set(...)` last —
 * the ordering the eager `setupTypebox()` used to provide
 */
export const TypeSystem: typeof TypeBoxSystem = /*#__PURE__*/ new Proxy(
	/*#__PURE__*/ Object.create(null) as Record<PropertyKey, unknown>,
	{
		get: (target, key, receiver) =>
			key in target
				? Reflect.get(target, key, receiver)
				: (resolveSystemNs() as Record<PropertyKey, unknown>)[key],
		has: (target, key) => key in target || key in resolveSystemNs(),
		ownKeys(target) {
			const keys = Object.keys(resolveSystemNs())

			for (const key of Object.getOwnPropertyNames(target))
				if (!keys.includes(key)) keys.push(key)

			return keys
		},
		getOwnPropertyDescriptor: (target, key) =>
			nsDescriptor(resolveSystemNs, target, key),
		preventExtensions: () => false,
		set: (target, key, value) => Reflect.set(target, key, value)
	}
) as unknown as typeof TypeBoxSystem

export const fileType: typeof fileTypeFn = (...args) =>
	loadFileType().fileType(...args)

export const setFileTypeDetector: typeof setFileTypeDetectorFn = (...args) =>
	loadFileType().setFileTypeDetector(...args)

export type { FileTypeDetector }

export type TypeBoxValidator<T extends TSchema = TAny> =
	TypeBoxValidatorClass<T>

const realValidator = () => loadValidator().TypeBoxValidator

export const TypeBoxValidator: typeof TypeBoxValidatorClass =
	/*#__PURE__*/ new Proxy(
		function TypeBoxValidator() {} as unknown as typeof TypeBoxValidatorClass,
		{
			get: (_, key) =>
				key === Symbol.hasInstance
					? (v: unknown) =>
							(isValidatorLoaded() || isBridgeLive()) &&
							v instanceof realValidator()
					: Reflect.get(realValidator(), key),
			construct(_, args, newTarget) {
				const Real = realValidator()
				return Reflect.construct(
					Real,
					args,
					newTarget === TypeBoxValidator ? Real : newTarget
				)
			},
			set: (_, key, value) => Reflect.set(realValidator(), key, value),
			has: (_, key) => key in realValidator(),
			ownKeys: () => Reflect.ownKeys(realValidator()),
			getOwnPropertyDescriptor(_, key) {
				const desc = Reflect.getOwnPropertyDescriptor(
					realValidator(),
					key
				)
				return desc && key === 'prototype'
					? { ...desc, writable: true }
					: desc
			},
			defineProperty: (_, key, descriptor) =>
				Reflect.defineProperty(realValidator(), key, descriptor),
			deleteProperty: (_, key) =>
				Reflect.deleteProperty(realValidator(), key),
			getPrototypeOf: () => Object.getPrototypeOf(realValidator())
		}
	)

export type {
	BaseSchema,
	AnySchema,
	TypeBoxSchema,
	StandardSchemaV1Like,
	StandardJSONSchemaV1Like
} from './types'
