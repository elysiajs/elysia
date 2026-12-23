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
	warmTypebox: () => void
	preloadTypebox: () => Promise<void> | undefined
}

let live: TypeboxModule | undefined
let loader: (() => void) | undefined
let isUsedCheck: (() => boolean) | undefined

function clearOptional() {
	expectedForSchema = () => undefined
	gatherCookieConfig =
		findSchemaError =
		collapseCoercionErrors =
		snapshotSchema =
		snapshotHookSchemas =
		getQueryParseChannels =
		schemaMediaKind =
		isMaybeEmptySchema =
			undefined
	warmTypebox = () => {}
	preloadTypebox = () => undefined
}

function tryLoad(): TypeboxModule | undefined {
	if (!live && loader) {
		const fn = loader
		loader = undefined
		fn()
		if (!live) clearOptional()
	}

	return live
}

function ensure() {
	const m = tryLoad()
	if (!m)
		throw new Error(
			"Typebox module isn't initialized. Call `setupTypebox` from 'elysia' before the app handles requests: 'elysia/base' skips the automatic registration, and a bundler drops it when `t` is never read. `aot(entry)` removes TypeBox when no route needs it, build with `strip: false` to call `Validator.create` yourself."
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
export let expectedForSchema: typeof expectedForSchemaType = () => undefined
export let gatherCookieConfig: typeof gatherCookieConfigType | undefined
export let findSchemaError: typeof findSchemaErrorType | undefined
export let collapseCoercionErrors: typeof collapseCoercionErrorsType | undefined
export let snapshotSchema: typeof snapshotSchemaType | undefined
export let snapshotHookSchemas: typeof snapshotHookSchemasType | undefined
export let getQueryParseChannels: typeof getQueryParseChannelsType | undefined
export let schemaMediaKind: typeof schemaMediaKindType | undefined
export let isMaybeEmptySchema: typeof isMaybeEmptySchemaType | undefined
export let clearTypeboxCaches: () => void = () => {}

export let Ref: typeof RefType = stub('Ref')
export let Check: typeof CheckType = stub('Check')
export let Errors: typeof ErrorsType = stub('Errors')
export let warmTypebox: () => void = stub('warmTypebox')
export let preloadTypebox: () => Promise<void> | undefined = () => undefined

export const isBridgeLive = () => live !== undefined

export function registerTypeboxLoader(
	fn: () => void,
	isUsed?: () => boolean,
	loadSnapshot?: () => {
		snapshotSchema: typeof snapshotSchemaType
		snapshotHookSchemas: typeof snapshotHookSchemasType
	}
) {
	if (live) return

	loader = fn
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

	Compile = mod.Compile
	Decode = mod.Decode
	createTypeBoxValidator = mod.createTypeBoxValidator
	coercesForSlot = mod.coercesForSlot
	compileMultiTypeBoxMember = mod.compileMultiTypeBoxMember
	expectedForSchema = mod.expectedForSchema
	gatherCookieConfig = mod.gatherCookieConfig
	findSchemaError = mod.findSchemaError
	collapseCoercionErrors = mod.collapseCoercionErrors
	snapshotSchema = mod.snapshotSchema
	snapshotHookSchemas = mod.snapshotHookSchemas
	getQueryParseChannels = mod.getQueryParseChannels
	schemaMediaKind = mod.schemaMediaKind
	isMaybeEmptySchema = mod.isMaybeEmptySchema
	clearTypeboxCaches = mod.clearTypeboxCaches
	Ref = mod.Ref
	Check = mod.Check
	Errors = mod.Errors
	warmTypebox = mod.warmTypebox
	preloadTypebox = mod.preloadTypebox
}
