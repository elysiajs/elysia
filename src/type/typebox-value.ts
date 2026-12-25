import type { Compile as CompileType } from 'typebox/compile'
import type {
	Build as BuildType,
	Compile as SchemaCompileType,
	NextStack as NextStackType,
	Resolve as ResolveType,
	Stack as StackType
} from 'typebox/schema'
import type {
	Check as CheckType,
	Clean as CleanType,
	Clone as CloneType,
	Create as CreateType,
	Decode as DecodeType,
	DecodeUnsafe as DecodeUnsafeType,
	Default as DefaultType,
	Encode as EncodeType,
	EncodeUnsafe as EncodeUnsafeType,
	Errors as ErrorsType,
	HasCodec as HasCodecType
} from 'typebox/value'

import { syncRequire } from './sync-require'
import { importTypebox, requireTypebox } from './typebox-value-require'
import {
	injectTypeboxType,
	isTypeNamespaceLoaded,
	isTypeUsed,
	loadTypeNamespace
} from './typebox-type'

// Only the members Elysia reads, so a named-export shim satisfies it too
export interface TypeboxNamespaces {
	value: Pick<
		typeof import('typebox/value'),
		| 'Check'
		| 'Clean'
		| 'Clone'
		| 'Create'
		| 'Decode'
		| 'DecodeUnsafe'
		| 'Default'
		| 'Encode'
		| 'EncodeUnsafe'
		| 'Errors'
		| 'HasCodec'
	>
	schema: Pick<
		typeof import('typebox/schema'),
		'Compile' | 'Build' | 'NextStack' | 'Stack'
	> & { Resolve: Pick<typeof ResolveType, 'Ref'> }
	compile: Pick<typeof import('typebox/compile'), 'Compile'>
	guard?: Pick<typeof import('typebox/guard').Guard, 'IsMultipleOf'>
}

let loaded = false

/**
 * Loads `typebox/value` + `typebox/schema` + `typebox/compile` on first use
 */
function load() {
	if (loaded) return

	loadTypeNamespace()
	injectTypebox(resolveNamespaces())
}

// Load every TypeBox namespace before the first validated request.
export { load as warmTypebox }

export function preloadTypebox(): Promise<void> | undefined {
	if (loaded || !isTypeUsed()) return

	return importTypebox()?.then(
		([typeSide, valueSide]) => {
			if (loaded) return

			if (!isTypeNamespaceLoaded()) injectTypeboxType(typeSide)
			injectTypebox(valueSide)
		},
		// the synchronous loader still runs at build and reports the failure
		() => {}
	)
}

function resolveNamespaces(): TypeboxNamespaces {
	const bundled = requireTypebox()
	if (bundled) return bundled

	const req = syncRequire(import.meta.url)

	if (!req)
		throw new Error(
			"TypeBox couldn't load: no sync require. Use the AOT plugin or setupTypebox()."
		)

	return {
		value: req('typebox/value'),
		schema: req('typebox/schema'),
		compile: req('typebox/compile'),
		guard: req('typebox/guard').Guard
	}
}

function stub<T>(get: () => T): T {
	return function (...args: unknown[]) {
		load()

		return (get() as Function)(...args)
	} as unknown as T
}

export let Check: typeof CheckType = stub(() => Check)
export let Clean: typeof CleanType = stub(() => Clean)
export let Clone: typeof CloneType = stub(() => Clone)
export let Create: typeof CreateType = stub(() => Create)
export let Decode: typeof DecodeType = stub(() => Decode)
export let DecodeUnsafe: typeof DecodeUnsafeType = stub(() => DecodeUnsafe)
export let Default: typeof DefaultType = stub(() => Default)
export let Encode: typeof EncodeType = stub(() => Encode)
export let EncodeUnsafe: typeof EncodeUnsafeType = stub(() => EncodeUnsafe)
export let Errors: typeof ErrorsType = stub(() => Errors)
export let HasCodec: typeof HasCodecType = stub(() => HasCodec)

export let SchemaCompile: typeof SchemaCompileType = stub(() => SchemaCompile)
export let Build: typeof BuildType = stub(() => Build)
export let NextStack: typeof NextStackType = stub(() => NextStack)
export let ResolveRef: typeof ResolveType.Ref = stub(() => ResolveRef)
export let Stack: typeof StackType = stub(() => Stack)

export let Compile: typeof CompileType = stub(() => Compile)

let isMultipleOfImpl:
	| typeof import('typebox/guard').Guard.IsMultipleOf
	| undefined

// `undefined` when the injected namespaces carry no guard: the bridge
// falls back to its own formula then
export function IsMultipleOf(
	dividend: number,
	divisor: number
): boolean | undefined {
	if (!loaded) load()

	return isMultipleOfImpl?.(dividend, divisor)
}

export function injectTypebox(typebox: TypeboxNamespaces) {
	// throws when it is missing, before anything is set
	ResolveRef = typebox.schema.Resolve.Ref
	loaded = true

	loadTypeNamespace()
	;({
		Check,
		Clean,
		Clone,
		Create,
		Decode,
		DecodeUnsafe,
		Default,
		Encode,
		EncodeUnsafe,
		Errors,
		HasCodec
	} = typebox.value)
	;({ Compile: SchemaCompile, Build, NextStack, Stack } = typebox.schema)
	Compile = typebox.compile.Compile
	isMultipleOfImpl = typebox.guard?.IsMultipleOf
}
