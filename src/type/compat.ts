import { useTypebox } from './bridge'

import {
	Ref,
	injectTypeboxType,
	type TypeboxTypeNamespaces
} from './typebox-type'
import {
	Compile,
	Decode,
	Check,
	Errors,
	IsMultipleOf,
	injectTypebox,
	warmTypebox,
	preloadTypebox,
	type TypeboxNamespaces
} from './typebox-value'

import { clearTypeboxCaches, createTypeBoxValidator } from './create-validator'
import { compileMultiTypeBoxMember } from './multi'
import { coercesForSlot } from './route-coerce'
import { expectedForSchema } from './expected'
import { gatherCookieConfig } from './cookie-config'
import { collapseCoercionErrors, findSchemaError } from './validation-error'
import { snapshotHookSchemas, snapshotSchema } from '../schema-snapshot'
import {
	getQueryParseChannels,
	isMaybeEmptySchema,
	schemaMediaKind
} from './jit-schema'
import { setExactMirror, type CreateMirror } from './validator/exact-mirror'

let setup = false
export function setupTypebox(options?: {
	exactMirror?: CreateMirror
	typebox?: Partial<TypeboxNamespaces & TypeboxTypeNamespaces>
}) {
	if (options?.exactMirror) setExactMirror(options.exactMirror)

	const typebox = options?.typebox
	if (typebox) {
		const incomplete = (need: string, detail: string) =>
			new Error(
				`setupTypebox: ${need} must be provided together (${detail})`
			)

		if (!typebox.type !== !typebox.system)
			throw incomplete(
				"'type' and 'system'",
				`only '${typebox.type ? 'type' : 'system'}' set`
			)

		const missing = (['value', 'schema', 'compile'] as const).filter(
			(key) => !typebox[key]
		)
		if (missing.length === 1 || missing.length === 2)
			throw incomplete(
				"'value', 'schema', 'compile'",
				`missing '${missing.join("', '")}'`
			)

		// Type side first: the value side ensures the `Settings` default
		// through the type leaf, which would otherwise try to `require` it
		if (typebox.type && typebox.system)
			injectTypeboxType(typebox as TypeboxTypeNamespaces)

		if (typebox.value && typebox.schema && typebox.compile)
			injectTypebox(typebox as TypeboxNamespaces)
	}

	if (setup) return

	setup = true

	useTypebox({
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
		get IsMultipleOf() {
			return IsMultipleOf
		},
		warmTypebox,
		preloadTypebox
	})
}
