import decodeComponent from 'deuri'
import { parse } from './lib'

import { Cookie } from './cookie'
import { cookieWire } from './serialize'
import { EmptyObject, nullObject } from '../utils'

import type { Context } from '../context'
import type { BaseCookie } from './types'
import type { CompiledCookieConfig } from './config'
import {
	isCookieSigned,
	isDeclaredSigned,
	acceptsLegacySignature,
	resolveSignSecrets
} from './config'
import { InvalidCookie } from './error'

import {
	hasSyncHmac,
	deriveSignKey,
	signCookieSyncImpl,
	signCookie,
	unsignWithSecrets,
	unsignWithSecretsSync,
	maybeJsonDecode,
	recordRawJson,
	resolvePendingCookie
} from './crypto'

export { hasSyncHmac } from './crypto'

function parseCookieDecoded(
	cookieString: string | null | undefined,
	lazyConfig?: CompiledCookieConfig
): Record<string, unknown> {
	if (!cookieString) return new EmptyObject()

	const cookies = parse(cookieString)
	const out: Record<string, unknown> = cookies

	for (const name in cookies) {
		const v = cookies[name]
		if (v === undefined) continue

		const decoded = decodeComponent(v)
		out[name] =
			lazyConfig && resolveSignSecrets(name, lazyConfig) !== undefined
				? decoded
				: maybeJsonDecode(decoded)
	}

	return out
}

export function parseCookieRawSync(
	cookieString: string | null | undefined,
	_config: CompiledCookieConfig
) {
	return parseCookieDecoded(cookieString)
}

/**
 * Unsigned + unvalidated lane only
 *
 * Safe to skip decode here because no cookie validator and no signing observes
 * the raw record before the handler touches a name.
 */
export function parseCookieRawDeferred(
	cookieString: string | null | undefined,
	_config: CompiledCookieConfig
): Record<string, unknown> {
	return cookieString ? parse(cookieString) : new EmptyObject()
}

export function parseCookieRawLazy(
	cookieString: string | null | undefined,
	config: CompiledCookieConfig
): Record<string, unknown> {
	return parseCookieDecoded(cookieString, config)
}

/**
 * Stands in for a signed cookie that failed verification on a lane that can't
 * verify on access (async HMAC, AOT); the jar rejects its first read.
 * String key so a second Elysia copy agrees; null-prototype, which
 * `JSON.parse` never yields, so no client-sent value (unsigned, or accepted by a
 * `null` rotation secret) can forge it
 */
const invalidSignatureMarker = () => {
	// must stay null-prototype, not EmptyObject: materialize matches it by
	// `getPrototypeOf(rawValue) === null`, anything else fails open
	const marker = nullObject()
	marker['~invalid'] = 1

	return marker
}

function handleUnsignError(
	out: Record<string, unknown>,
	name: string,
	lazy: 1 | undefined,
	error: unknown
) {
	// only a bad signature defers, a crypto failure stays loud
	if (!lazy || !(error instanceof InvalidCookie)) throw error
	out[name] = invalidSignatureMarker()
}

function parseCookieSignedCore(
	cookieString: string | null | undefined,
	config: CompiledCookieConfig,
	lazy: 1 | undefined,
	unsign: typeof unsignWithSecrets | typeof unsignWithSecretsSync
): Record<string, unknown> | Promise<Record<string, unknown>> {
	if (!config.hasSign) return parseCookieDecoded(cookieString)
	if (!cookieString) return new EmptyObject()

	const cookies = parse(cookieString)
	const out: Record<string, unknown> = cookies
	const keys = Object.keys(cookies)

	const run = (
		i: number
	): Record<string, unknown> | Promise<Record<string, unknown>> => {
		for (; i < keys.length; i++) {
			const name = keys[i]!
			const v = cookies[name]
			if (v === undefined) continue

			const decoded = decodeComponent(v)
			const signCheck = resolveSignSecrets(name, config)

			if (signCheck === undefined) {
				out[name] = maybeJsonDecode(decoded)
				continue
			}

			try {
				const unsigned = unsign(
					name,
					decoded,
					signCheck,
					acceptsLegacySignature(name, config)
				)
				if (unsigned instanceof Promise) {
					const next = i + 1
					return unsigned.then(
						(val) => {
							out[name] = maybeJsonDecode(val)
							return run(next)
						},
						(error) => {
							handleUnsignError(out, name, lazy, error)
							return run(next)
						}
					)
				}
				out[name] = maybeJsonDecode(unsigned)
			} catch (error) {
				handleUnsignError(out, name, lazy, error)
			}
		}

		return out
	}

	return run(0)
}

export async function parseCookieRaw(
	cookieString: string | null | undefined,
	config: CompiledCookieConfig,
	lazy?: 1
): Promise<Record<string, unknown>> {
	return parseCookieSignedCore(
		cookieString,
		config,
		lazy,
		hasSyncHmac ? unsignWithSecretsSync : unsignWithSecrets
	)
}

export function parseCookieRawSigned(
	cookieString: string | null | undefined,
	config: CompiledCookieConfig,
	lazy?: 1
): Record<string, unknown> {
	return parseCookieSignedCore(
		cookieString,
		config,
		lazy,
		unsignWithSecretsSync
	) as Record<string, unknown>
}

class CookieJarHandler {
	declare setRef: Context['set']
	declare config: CompiledCookieConfig
	declare lazySign: 1 | undefined
	declare deferDecode: 1 | undefined
	declare materialized: string | Record<string, 1> | undefined
	declare cache: Record<string, Cookie<unknown>> | undefined

	constructor(
		setRef: Context['set'],
		config: CompiledCookieConfig,
		lazySign: 1 | undefined,
		deferDecode: 1 | undefined
	) {
		this.setRef = setRef
		this.config = config
		this.lazySign = lazySign
		this.deferDecode = deferDecode
		this.materialized = undefined
		this.cache = undefined
	}

	entryDefaults(name: string): Record<string, any> {
		const entry = Object.assign(
			new EmptyObject(),
			this.config.defaults,
			this.config.fields[name]?.defaults
		)

		// the config's own Date must not take a request's `setTime`
		if (entry.expires instanceof Date)
			entry.expires = new Date(entry.expires.getTime())

		return entry
	}

	materialize(store: Record<string, BaseCookie>, name: string): BaseCookie {
		const done = this.materialized
		if (done === name || (typeof done === 'object' && done[name]))
			return store[name]!

		const config = this.config
		const rawValue = store[name] as unknown
		const entry = this.entryDefaults(name)
		entry.value = this.deferDecode
			? maybeJsonDecode(decodeComponent(rawValue as string))
			: rawValue

		if (
			(rawValue as any)?.['~invalid'] === 1 &&
			Object.getPrototypeOf(rawValue) === null
		)
			// never a string, so every read rejects the signature
			(entry as any)['~unsign'] = 1
		else if (this.lazySign && typeof entry.value === 'string') {
			const secrets = resolveSignSecrets(name, config)
			if (secrets !== undefined) {
				;(entry as any)['~unsign'] = secrets
				if (!acceptsLegacySignature(name, config))
					(entry as any)['~strict'] = 1
			}
		} else recordRawJson(entry, entry.value)

		store[name] = entry

		const seen = this.materialized
		if (seen === undefined) this.materialized = name
		else if (typeof seen === 'string') {
			const record: Record<string, 1> = new EmptyObject()
			record[seen] = record[name] = 1
			this.materialized = record
		} else seen[name] = 1

		return entry
	}

	settle(store: Record<string, BaseCookie>, key: string | symbol) {
		if (typeof key !== 'string' || !(key in store)) return

		const entry = this.materialize(store, key)
		if ((entry as any)['~unsign'] !== undefined)
			resolvePendingCookie(entry as Record<string, any>, key, this.setRef)
	}

	get(store: Record<string, BaseCookie>, key: string) {
		return ((this.cache ??= new EmptyObject())[key] ??= new Cookie(
			key,
			this.setRef,
			key in store
				? this.materialize(store, key)
				: this.entryDefaults(key),
			this.config.encode?.[key]
		))
	}

	has(store: Record<string, BaseCookie>, key: string | symbol) {
		this.settle(store, key)

		return Reflect.has(store, key)
	}

	ownKeys(store: Record<string, BaseCookie>) {
		const keys = Reflect.ownKeys(store)
		for (const k of keys) this.settle(store, k)

		return keys
	}

	getOwnPropertyDescriptor(
		store: Record<string, BaseCookie>,
		key: string | symbol
	) {
		this.settle(store, key)

		return Reflect.getOwnPropertyDescriptor(store, key)
	}
}

export function buildCookieJar(
	set: Context['set'],
	raw: Record<string, unknown>,
	config: CompiledCookieConfig,
	lazySign?: 1,
	// unsigned + unvalidated lane: `raw` holds still-URL-encoded strings
	// (parseCookieRawDeferred), so decode per-name on first access too
	deferDecode?: 1
) {
	return new Proxy(
		raw as Record<string, BaseCookie>,
		new CookieJarHandler(set, config, lazySign, deferDecode)
	) as Record<string, Cookie<unknown>>
}

function collectSignPending(
	cookies: Context['set']['cookie'] | undefined,
	config: CompiledCookieConfig
): [property: BaseCookie, value: string, key: string][] | undefined {
	if (!cookies || !config.hasSign) return

	let pending:
		| [property: BaseCookie, value: string, key: string][]
		| undefined

	for (const key in cookies) {
		const property = cookies[key] as BaseCookie | undefined
		if (!property) continue

		const r = isCookieSigned(key, config)
		if (!r.signed) continue

		let value = property.value
		if (value === undefined || value === null) continue
		// Already signed by an earlier exit of the same request (a throw after
		// the success lane signed): signing again would double-sign
		if ((property as any)['~signed'] === value) continue

		value = cookieWire(cookies, key, property)
		if (value === undefined) continue
		if (typeof value !== 'string') value = value + ''

		const secret = Array.isArray(r.secrets)
			? (r.secrets[0] ?? null)
			: r.secrets

		if (!secret?.trim())
			throw new TypeError(
				`Cookie field "${key}" is signed but no \`secrets\` is provided.`
			)
		;(pending ??= []).push([
			property,
			value as string,
			deriveSignKey(secret, key)
		])
	}

	return pending
}

function dropSigned(
	cookies: Context['set']['cookie'] | undefined,
	config: CompiledCookieConfig,
	set: Context['set'] | undefined
) {
	let marked = false
	try {
		if (set)
			Object.defineProperty(set, '~signFailed', {
				value: true,
				configurable: true
			})
		marked = true
	} catch {}

	// a bag is user-writable: a trap that throws or refuses keeps the cookie
	let kept = false
	try {
		for (const name in cookies)
			if (isDeclaredSigned(name, config))
				try {
					if (!Reflect.deleteProperty(cookies!, name)) kept = true
				} catch {
					kept = true
				}
	} catch {
		kept = true
	}

	// keep the frozen one, the response sends a copy without them
	if ((kept || !marked) && set?.cookie === cookies) {
		const copy = new EmptyObject()
		if (!marked) Object.defineProperty(copy, '~signFailed', { value: true })
		try {
			for (const name in cookies)
				if (!isDeclaredSigned(name, config)) copy[name] = cookies![name]
		} catch {}
		set!.cookie = copy
	}
}

export function signCookieValues(
	cookies: Context['set']['cookie'] | undefined,
	config: CompiledCookieConfig,
	// the request's `set`, to record a failure on
	set?: Context['set']
) {
	let pending: ReturnType<typeof collectSignPending>

	try {
		if ((set as { '~signFailed'?: true } | undefined)?.['~signFailed'])
			throw new TypeError(
				'A signed cookie of this request failed to sign'
			)

		pending = collectSignPending(cookies, config)
		if (!pending) return

		if (hasSyncHmac) {
			for (let i = 0; i < pending.length; i++) {
				const [property, value, key] = pending[i]!
				;(property as any)['~signed'] = property.value =
					signCookieSyncImpl(value, key)
			}

			return
		}
	} catch (error) {
		dropSigned(cookies, config, set)
		throw error
	}

	return signSettled(pending, cookies, config, set)
}

async function signSettled(
	pending: [property: BaseCookie, value: string, key: string][],
	cookies: Context['set']['cookie'] | undefined,
	config: CompiledCookieConfig,
	set: Context['set'] | undefined
) {
	try {
		for (let pass = 1; ; pass++) {
			for (let i = 0; i < pending.length; i++) {
				const [property, value, key] = pending[i]!
				;(property as any)['~signed'] = property.value =
					await signCookie(value, key)
			}

			if (set) cookies = set.cookie
			const next = collectSignPending(cookies, config)
			if (!next) return
			if (pass === 4)
				throw new TypeError(
					'Signed cookies kept changing while being signed'
				)

			pending = next
		}
	} catch (error) {
		dropSigned(set ? set.cookie : cookies, config, set)
		throw error
	}
}
