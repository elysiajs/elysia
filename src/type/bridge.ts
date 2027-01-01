import type { Ref as RefType } from 'typebox/type'
import type { Compile as CompileType } from 'typebox/compile'
import type {
	Decode as DecodeType,
	Check as CheckType,
	Errors as ErrorsType
} from 'typebox/value'

import type { createTypeBoxValidator as createTypeBoxValidatorType } from './create-validator'
import type {
	compileMultiTypeBoxMember as compileMultiTypeBoxMemberType,
	CompiledMultiTypeBoxMember
} from './multi'
import type {
	coercesForSlot as coercesForSlotType,
	CoerceSlot
} from './route-coerce'
import type { expectedForSchema as expectedForSchemaType } from './expected'
import type { gatherCookieConfig as gatherCookieConfigType } from './cookie-config'
import type {
	collapseCoercionErrors as collapseCoercionErrorsType,
	findSchemaError as findSchemaErrorType
} from './validation-error'
import type {
	snapshotSchema as snapshotSchemaType,
	snapshotHookSchemas as snapshotHookSchemasType
} from '../schema-snapshot'
import type {
	getQueryParseChannels as getQueryParseChannelsType,
	schemaMediaKind as schemaMediaKindType,
	isMaybeEmptySchema as isMaybeEmptySchemaType
} from './jit-schema'
import { getReconstruct } from '../compile/aot'

export type { CoerceSlot, CompiledMultiTypeBoxMember }

interface TypeboxModule {
	Compile: typeof CompileType
	Decode: typeof DecodeType
	createTypeBoxValidator: typeof createTypeBoxValidatorType
	coercesForSlot: typeof coercesForSlotType
	compileMultiTypeBoxMember: typeof compileMultiTypeBoxMemberType
	expectedForSchema: typeof expectedForSchemaType
	gatherCookieConfig: typeof gatherCookieConfigType
	findSchemaError: typeof findSchemaErrorType
	collapseCoercionErrors: typeof collapseCoercionErrorsType
	snapshotSchema: typeof snapshotSchemaType
	snapshotHookSchemas: typeof snapshotHookSchemasType
	getQueryParseChannels: typeof getQueryParseChannelsType
	schemaMediaKind: typeof schemaMediaKindType
	isMaybeEmptySchema: typeof isMaybeEmptySchemaType
	clearTypeboxCaches: () => void
	Ref: typeof RefType
	Check: typeof CheckType
	Errors: typeof ErrorsType
	IsMultipleOf?: (dividend: number, divisor: number) => boolean | undefined
	warmTypebox: () => void
	preloadTypebox: () => Promise<void> | undefined
}

let live: TypeboxModule | undefined
let loader: (() => void) | undefined
let isUsedCheck: (() => boolean) | undefined

const noop = () => {}

function tryLoad(): TypeboxModule | undefined {
	if (!live && loader) {
		const fn = loader
		loader = undefined
		fn()
	}

	return live
}

function ensure() {
	const m = tryLoad()
	if (!m)
		throw new Error(
			"Typebox module isn't initialized. Call setupTypebox or build with strip: false."
		)

	return m
}

/*#__NO_SIDE_EFFECTS__*/
function stub(name: keyof TypeboxModule) {
	return function (...args: unknown[]) {
		return (ensure()[name] as Function)(...args)
	} as any
}

const hasSchemaSlot = (h: any): boolean =>
	h != null &&
	((h.body ?? h.query ?? h.params ?? h.headers ?? h.cookie ?? h.response) !=
		null ||
		(Array.isArray(h.schemas) && h.schemas.some(hasSchemaSlot)))

const isTypeboxObj = (s: unknown) =>
	s != null && typeof s === 'object' && !('~standard' in s)

const guard = <K extends keyof TypeboxModule>(
	name: K,
	ok: (...args: any[]) => unknown,
	fallback?: (...args: any[]) => unknown
): TypeboxModule[K] =>
	((...args: any[]) => {
		const fn = ok(...args)
			? ((tryLoad()?.[name] ?? (getReconstruct() as any)?.[name]) as
					| Function
					| undefined)
			: undefined
		return fn ? fn(...args) : fallback?.(...args)
	}) as any

export let Compile: typeof CompileType = stub('Compile')
export let Decode: typeof DecodeType = stub('Decode')

export let createTypeBoxValidator: typeof createTypeBoxValidatorType = stub(
	'createTypeBoxValidator'
)

export let coercesForSlot: typeof coercesForSlotType = stub('coercesForSlot')
export let compileMultiTypeBoxMember: typeof compileMultiTypeBoxMemberType =
	stub('compileMultiTypeBoxMember')
export let expectedForSchema: typeof expectedForSchemaType = noop as any
export let gatherCookieConfig: typeof gatherCookieConfigType | undefined
export let findSchemaError: typeof findSchemaErrorType | undefined
export let collapseCoercionErrors: typeof collapseCoercionErrorsType | undefined
export let snapshotSchema: typeof snapshotSchemaType | undefined
export let snapshotHookSchemas: typeof snapshotHookSchemasType | undefined
export let getQueryParseChannels: typeof getQueryParseChannelsType | undefined
export let schemaMediaKind: typeof schemaMediaKindType | undefined
export let isMaybeEmptySchema: typeof isMaybeEmptySchemaType | undefined
export let clearTypeboxCaches: () => void = noop

export let Ref: typeof RefType = stub('Ref')
export let Check: typeof CheckType = stub('Check')
export let Errors: typeof ErrorsType = stub('Errors')
export let warmTypebox: () => void = stub('warmTypebox')
export let preloadTypebox: () => Promise<void> | undefined = noop as () => undefined

export const isBridgeLive = () => live !== undefined

// TypeBox's `Guard.IsMultipleOf`, so a coerced numeric string is judged
// exactly like a JSON number under the installed TypeBox version: -0.3
// is a multiple of 0.1, and near-multiples follow TypeBox's tolerance.
// Only a bridge wired without the guard namespace falls back, to the
// formula TypeBox itself used through 1.4.8
export const IsMultipleOf = (dividend: number, divisor: number): boolean => {
	const fn =
		tryLoad()?.IsMultipleOf ?? (getReconstruct() as any)?.IsMultipleOf
	const result = fn?.(dividend, divisor)
	if (result !== undefined) return result

	const mod = dividend % divisor
	return (
		Math.min(
			Math.abs(mod),
			Math.abs(mod - divisor),
			Math.abs(mod + divisor)
		) < 1e-10
	)
}

export function registerTypeboxLoader(
	fn: () => void,
	isUsed?: () => boolean,
	loadSnapshot?: () => {
		snapshotSchema: typeof snapshotSchemaType
		snapshotHookSchemas: typeof snapshotHookSchemasType
	}
) {
	if (live) return

	loader = () => {
		fn()
		if (!live) {
			expectedForSchema = preloadTypebox = noop as any
			warmTypebox = noop
			gatherCookieConfig =
				findSchemaError =
				collapseCoercionErrors =
				snapshotSchema =
				snapshotHookSchemas =
				getQueryParseChannels =
				schemaMediaKind =
				isMaybeEmptySchema =
					undefined
		}
	}
	isUsedCheck = isUsed

	const resolveSnapshot = () => {
		if (live) return live
		if (loadSnapshot) {
			const mod = loadSnapshot()
			snapshotSchema = mod.snapshotSchema
			snapshotHookSchemas = mod.snapshotHookSchemas
			return mod
		}
		return tryLoad() ?? getReconstruct()
	}

	snapshotHookSchemas = (hook, models) =>
		hasSchemaSlot(hook)
			? (resolveSnapshot()?.snapshotHookSchemas?.(hook, models) ?? hook)
			: hook
	snapshotSchema = (schema, name) =>
		isTypeboxObj(schema)
			? (resolveSnapshot()?.snapshotSchema?.(schema, name) ?? schema)
			: schema
	gatherCookieConfig = guard(
		'gatherCookieConfig',
		(s, _, list) => s != null || list?.some((x: any) => x?.cookie != null)
	)
	getQueryParseChannels = guard('getQueryParseChannels', isTypeboxObj)
	schemaMediaKind = guard('schemaMediaKind', isTypeboxObj)
	isMaybeEmptySchema = guard('isMaybeEmptySchema', isTypeboxObj, () => false)
	findSchemaError = guard('findSchemaError', Boolean)
	collapseCoercionErrors = guard(
		'collapseCoercionErrors',
		(s, e) => s && e.length,
		(_, e) => e
	)
	expectedForSchema = guard('expectedForSchema', Boolean)
	warmTypebox = () => {
		tryLoad()?.warmTypebox()
	}
	preloadTypebox = () =>
		live
			? live.preloadTypebox()
			: isUsedCheck?.()
				? tryLoad()?.preloadTypebox()
				: undefined
}

export function useTypebox(mod: TypeboxModule) {
	live = mod
	loader = undefined
	isUsedCheck = undefined
	;({
		Compile,
		Decode,
		createTypeBoxValidator,
		coercesForSlot,
		compileMultiTypeBoxMember,
		expectedForSchema,
		gatherCookieConfig,
		findSchemaError,
		collapseCoercionErrors,
		snapshotSchema,
		snapshotHookSchemas,
		getQueryParseChannels,
		schemaMediaKind,
		isMaybeEmptySchema,
		clearTypeboxCaches,
		Ref,
		Check,
		Errors,
		warmTypebox,
		preloadTypebox
	} = mod)
}
