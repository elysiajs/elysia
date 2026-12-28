import {
	constantTimeEqual,
	evictOldestHalf,
	getNodeCrypto,
	isArray,
	isFn,
	isStr,
	textEncoder
} from '../utils'
import { InvalidCookie } from './error'

interface BunKeyedHasher {
	update: (data: string) => { digest: (encoding: 'base64') => string }
	copy: () => BunKeyedHasher
}

type BunCryptoHasher = new (algorithm: 'sha256', key: string) => BunKeyedHasher

const formatSigned = (val: string, b64: string) =>
	// eslint-disable-next-line sonarjs/slow-regex -- anchored, single-char class over base64 padding (<=2 chars); linear
	`${val}.${b64.replace(/=+$/g, '')}`

let bunCryptoHasher: BunCryptoHasher | undefined = (globalThis as any).Bun
	?.CryptoHasher
if (!isFn(bunCryptoHasher) || !isFn(bunCryptoHasher.prototype?.copy))
	bunCryptoHasher = undefined

export const hmacProvider: 'bun' | 'node' | 'subtle' = bunCryptoHasher
	? 'bun'
	: isFn(getNodeCrypto()?.createHmac)
		? 'node'
		: 'subtle'

export const hasSyncHmac = hmacProvider !== 'subtle'

function coerceValue(val: unknown) {
	if (typeof val === 'object') return JSON.stringify(val)
	if (!isStr(val)) return val + ''

	return val
}

// Keying HMAC is most of its cost; copy a keyed hasher instead
const bunHasherCache = new Map<string, BunKeyedHasher>()
let bunHasherVerified = false

export function signCookieBun(val: string, secret: string) {
	// A hasher that ignores its key is a plain SHA-256: anyone could forge it
	if (!bunHasherVerified) {
		if (
			new bunCryptoHasher!('sha256', 'elysia')
				.update('probe')
				.digest('base64') !==
			'bzs6y9cVmkYub8fplSKaOuuqMqJlDwhMypFT/jSdCEk='
		)
			throw new Error('Bun.CryptoHasher failed HMAC self-test')

		bunHasherVerified = true
	}

	let keyed = bunHasherCache.get(secret)
	if (!keyed) {
		if (bunHasherCache.size >= 256) evictOldestHalf(bunHasherCache)
		bunHasherCache.set(
			secret,
			(keyed = new bunCryptoHasher!('sha256', secret))
		)
	}

	return formatSigned(val, keyed.copy().update(val).digest('base64'))
}

export const signCookieNode = (val: string, secret: string) =>
	formatSigned(
		val,
		getNodeCrypto()!
			.createHmac('sha256', secret)
			.update(val)
			.digest('base64')
	)

export const signCookieSyncImpl =
	hmacProvider === 'bun' ? signCookieBun : signCookieNode

// reuse cookie key
export const keyCache = new Map<string, Promise<CryptoKey>>()

export function importSecretKey(secret: string): Promise<CryptoKey> {
	let key = keyCache.get(secret)
	if (key) {
		if (keyCache.size >= 256) {
			keyCache.delete(secret)
			keyCache.set(secret, key)
		}

		return key
	}

	if (keyCache.size >= 256) evictOldestHalf(keyCache)

	key = crypto.subtle.importKey(
		'raw',
		textEncoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	)

	key.catch(() => {
		if (keyCache.get(secret) === key) keyCache.delete(secret)
	})

	keyCache.set(secret, key)

	return key
}

export async function signCookieSubtle(val: string, secret: string) {
	const hmacBuffer = await crypto.subtle.sign(
		'HMAC',
		await importSecretKey(secret),
		textEncoder.encode(val)
	)

	// Web-native base64: avoid Buffer (unavailable in no-Node environments such
	// as Cloudflare Workers without nodejs_compat).
	return formatSigned(
		val,
		btoa(String.fromCharCode(...new Uint8Array(hmacBuffer)))
	)
}

export const deriveSignKey = (secret: string, name: string) =>
	`${name.length}\0${name}${secret}`

function prepareSign(val: string, secret: string | null, name?: string) {
	val = coerceValue(val)
	if (!secret?.trim()) throw new TypeError('Secret key must be provided')

	return [
		val,
		name !== undefined ? deriveSignKey(secret, name) : secret
	] as const
}

export async function signCookie(
	val: string,
	secret: string | null,
	// legacy doesn't use name
	name?: string
) {
	if (hasSyncHmac) return signCookieSync(val, secret, name)

	const [coerced, key] = prepareSign(val, secret, name)
	return signCookieSubtle(coerced, key)
}

export function signCookieSync(
	val: string,
	secret: string | null,
	name?: string
) {
	const [coerced, key] = prepareSign(val, secret, name)

	if (!hasSyncHmac) throw new Error('signCookieSync: no sync HMAC')

	return signCookieSyncImpl(coerced, key)
}

function unsignCookieCore(
	input: string,
	secret: string | null,
	name: string | undefined,
	sign: (
		val: string,
		secret: string | null,
		name?: string
	) => string | Promise<string>
): string | false | Promise<string | false> {
	if (!isStr(input))
		throw new TypeError('Signed cookie string must be provided.')

	const dot = input.lastIndexOf('.')
	if (dot === -1) return secret === null ? input : false

	if (!secret?.trim()) return false

	const tentativeValue = input.slice(0, dot)
	const expectedInput = sign(tentativeValue, secret, name)

	return expectedInput instanceof Promise
		? expectedInput.then((expectedInput) =>
				constantTimeEqual(expectedInput, input) ? tentativeValue : false
			)
		: constantTimeEqual(expectedInput, input)
			? tentativeValue
			: false
}

export async function unsignCookie(
	input: string,
	secret: string | null,
	// legacy doesn't use name
	name?: string
) {
	return unsignCookieCore(
		input,
		secret,
		name,
		hasSyncHmac ? signCookieSync : signCookie
	)
}

export function unsignCookieSync(
	input: string,
	secret: string | null,
	name?: string
) {
	return unsignCookieCore(input, secret, name, signCookieSync) as
		| string
		| false
}

export function unsignWithSecretsCore(
	name: string,
	value: unknown,
	secrets: string | null | (string | null)[] | undefined,
	legacy: boolean | undefined,
	sign: (val: string, key: string) => string | Promise<string>
): string | Promise<string> {
	if (!isStr(value)) throw InvalidCookie.signature(name)

	const isArr = isArray(secrets)
	const dot = value.lastIndexOf('.')
	if (dot === -1) {
		if (isArr && secrets.includes(null)) return value
		throw InvalidCookie.signature(name)
	}

	const len = isArr ? secrets.length : isStr(secrets) ? 1 : 0
	const passes = legacy ? 2 : 1
	const tentative = value.slice(0, dot)

	const run = (
		startPass: number,
		startIdx: number
	): string | Promise<string> => {
		for (let pass = startPass; pass < passes; pass++) {
			for (let i = pass === startPass ? startIdx : 0; i < len; i++) {
				const secret = isArr ? secrets[i] : (secrets as string)
				if (!secret?.trim()) continue

				const expected = sign(
					tentative,
					pass === 0 ? deriveSignKey(secret, name) : secret
				)
				if (expected instanceof Promise)
					return expected.then((sig) =>
						constantTimeEqual(sig, value)
							? tentative
							: run(pass, i + 1)
					)
				if (constantTimeEqual(expected, value)) return tentative
			}
		}

		throw InvalidCookie.signature(name)
	}

	return run(0, 0)
}

export const unsignWithSecretsSync = (
	name: string,
	value: unknown,
	secrets: string | null | (string | null)[] | undefined,
	legacy?: boolean
) =>
	unsignWithSecretsCore(
		name,
		value,
		secrets,
		legacy,
		hasSyncHmac
			? signCookieSyncImpl
			: () => {
					throw new Error('signCookieSync: no sync HMAC')
				}
	) as string

export const unsignWithSecrets = async (
	name: string,
	value: unknown,
	secrets: string | null | (string | null)[] | undefined,
	legacy?: boolean
) =>
	unsignWithSecretsCore(
		name,
		value,
		secrets,
		legacy,
		hasSyncHmac ? signCookieSyncImpl : signCookieSubtle
	)

export const rawJsonValue = new WeakMap<object, string>()

export function maybeJsonDecode(value: unknown) {
	if (isStr(value)) {
		const starts = value.charCodeAt(0)
		const ends = value.charCodeAt(value.length - 1)

		if ((starts === 123 && ends === 125) || (starts === 91 && ends === 93))
			try {
				const parsed = JSON.parse(value)
				rawJsonValue.set(parsed, value)

				return parsed
			} catch {}
	}

	return value
}

export function recordRawJson(entry: Record<string, any>, value: unknown) {
	if (value !== null && typeof value === 'object')
		entry['~raw'] = rawJsonValue.get(value) ?? JSON.stringify(value)
}

export function resolvePendingCookie(
	entry: Record<string, any>,
	name: string,
	// the request's `set`: an error hook reads a forged cookie as absent
	set?: Record<string, any>
) {
	const value = entry.value

	let decoded: unknown
	try {
		if (!isStr(value)) throw InvalidCookie.signature(name)
		if (!hasSyncHmac) throw new Error(`sync HMAC missing on "${name}"`)

		decoded = unsignWithSecretsCore(
			name,
			value,
			entry['~unsign'] as string | (string | null)[],
			// the jar marks the entry when the app opted out of the legacy fallback
			!entry['~strict'],
			signCookieSyncImpl
		)
	} catch (error) {
		if (!set?.['~forgedAbsent'] || !(error instanceof InvalidCookie))
			throw error

		entry.value = entry['~unsign'] = undefined
		return
	}

	// Success: update entry in-place, then remove the pending marker.
	const resolvedValue = maybeJsonDecode(decoded)

	entry.value = resolvedValue
	recordRawJson(entry, resolvedValue)
	entry['~unsign'] = undefined
}
