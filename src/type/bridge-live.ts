import type { useTypebox as bridgeUseTypebox } from './bridge'

import { Ref } from 'typebox/type'
import {
	Check,
	Compile,
	Decode,
	Errors,
	IsMultipleOf
} from './typebox-value-ops'
import { Settings } from 'typebox/system'

import { clearTypeboxCaches, createTypeBoxValidator } from './create-validator'
import {
	compileMultiTypeBoxMember,
	type CompiledMultiTypeBoxMember
} from './multi'
import { coercesForSlot, type CoerceSlot } from './route-coerce'
import { expectedForSchema } from './expected'
import { gatherCookieConfig } from './cookie-config'
import { collapseCoercionErrors, findSchemaError } from './validation-error'
import { snapshotHookSchemas, snapshotSchema } from '../schema-snapshot'
import {
	getQueryParseChannels,
	isMaybeEmptySchema,
	schemaMediaKind
} from './jit-schema'

Settings.Set({ unionPrioritySort: false })

export function useTypebox(_mod?: Parameters<typeof bridgeUseTypebox>[0]) {}

export function registerTypeboxLoader(
	_fn?: () => void,
	_isUsed?: () => boolean,
	_loadSnapshot?: () => unknown
) {}

// AOT imports TypeBox eagerly.
export function warmTypebox() {}

export function preloadTypebox(): Promise<void> | undefined {
	return undefined
}

export const isBridgeLive = () => true

export type { CoerceSlot, CompiledMultiTypeBoxMember }

export {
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
	IsMultipleOf
}
