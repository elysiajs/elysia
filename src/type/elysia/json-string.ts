import { Decode, Refine, mutableTypes } from '../typebox-type'
import { Check, Compile, Decode as decodeValue } from '../bridge'
import { dropCompiledSource } from '../shared'
import type {
	StaticDecode,
	TCodec,
	TRefine,
	TSchema,
	TString
} from 'typebox'

import { StringType } from './string'

// Largest encoded payload the parse memo will hold. Past this, re-parsing in
// decode costs less than pinning the payload until the next successful decode
const MEMO_LIMIT = 8192

// written out: an inferred type puts TypeBox internals in the published types,
// where another TypeBox version turns them into `any`
export type JsonString<T extends TSchema> = TCodec<
	TRefine<TString>,
	StaticDecode<T>
>

// JSON-encoded `inner`: a string opening with `open` (`[` / `{`) that parses
// to a valid `inner`, decoded to it
export function jsonString<T extends TSchema>(
	inner: T,
	open: number,
	message: string
): JsonString<T> {
	let check: ((value: unknown) => boolean) | undefined

	let raw: string | undefined
	let parsed: unknown

	return mutableTypes(() =>
		Decode(
			Refine(
				StringType(),
				(value) => {
					if (value.charCodeAt(0) !== open) return false
					if (value === raw) return true

					try {
						const next = JSON.parse(value)

						if (!check)
							try {
								const compiled = Compile(inner) as any
								dropCompiledSource(compiled)

								check = (v) => compiled.Check(v)
							} catch {
								// schema TypeBox declines to compile, keep the interpreted walk
								check = (v) => Check(inner, v)
							}

						if (!check(next)) {
							raw = parsed = undefined
							return false
						}

						if (value.length <= MEMO_LIMIT) {
							raw = value
							parsed = next
						}

						return true
					} catch {
						raw = parsed = undefined
						return false
					}
				},
				() => message
			),
			(value) => {
				const decoded = value === raw ? parsed : JSON.parse(value)
				raw = undefined
				parsed = undefined

				return decodeValue(inner, decoded)
			}
		)
	)
}
