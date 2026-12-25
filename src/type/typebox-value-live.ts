import {
	Build,
	Check,
	Clean,
	Clone,
	Compile,
	Create,
	Decode,
	DecodeUnsafe,
	Default,
	Encode,
	EncodeUnsafe,
	Errors,
	HasCodec,
	IsMultipleOf,
	NextStack,
	ResolveRef,
	SchemaCompile,
	Stack
} from './typebox-value-ops'
import { Settings } from 'typebox/system'

import type { TypeboxNamespaces } from './typebox-value'
export type { TypeboxNamespaces }

Settings.Set({ unionPrioritySort: false })

export function injectTypebox(_typebox?: TypeboxNamespaces) {}

// TypeBox was imported above, so there is nothing left to warm.
export function warmTypebox() {}

export function preloadTypebox(): Promise<void> | undefined {
	return undefined
}

export {
	IsMultipleOf,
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
	HasCodec,
	NextStack,
	ResolveRef,
	SchemaCompile,
	Stack,
	Build,
	Compile
}
