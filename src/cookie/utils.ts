import decodeComponent from 'deuri'
import { parse } from './lib'

import { Cookie } from './cookie'
import { cookieWire } from './serialize'
import {
	EmptyObject,
	assign,
	defineProperty,
	isArray,
	isStr,
	keys
} from '../utils'

import type { Context } from '../context'
import type { BaseCookie } from './types'
import type { CompiledCookieConfig } from './config'
import {
	isDeclaredSigned,
	acceptsLegacySignature,
	resolveSignSecrets
} from './config'
import { InvalidCookie } from './error'

import {
	hasSyncHmac,
	deriveSignKey,
	signCookieSyncImpl,
	signCookieSubtle,
	unsignWithSecretsCore,
	maybeJsonDecode,
	recordRawJson,
	resolvePendingCookie
} from './crypto'

export { hasSyncHmac } from './crypto'

export function parseCookieRawLazy(
	cookieString: string | null | undefined,
	config?: CompiledCookieConfig,
	// unsigned + unvalidated lane: skip per-cookie decode until first jar access
	raw?: 1
): Record<string, unknown> {
	if (!cookieString) return new EmptyObject()

	const cookies = parse(cookieString) as Record<string, unknown>
	if (raw) return cookies

	const hasSign = config?.hasSign
	for (const name in cookies) {
		const decoded = decodeComponent(cookies[name] as string)
		cookies[name] =
			hasSign && resolveSignSecrets(name, config!) !== undefined
				? decoded
				: maybeJsonDecode(decoded)
	}

	return cookies
}

const INVALID_SIGNATURE = Symbol()

function handleUnsignError(
	out: Record<string, unknown>,
	name: string,
	lazy: 1 | undefined,
	error: unknown
) {
	// only a bad signature defers, a crypto failure stays loud
	if (!lazy || !(error instanceof InvalidCookie)) throw error
	out[name] = INVALID_SIGNATURE
}

export function parseCookieRawSigned(
	cookieString: string | null | undefined,
	config: CompiledCookieConfig,
	lazy?: 1
): Record<string, unknown>

export function parseCookieRawSigned(
	cookieString: string | null | undefined,
	config: CompiledCookieConfig,
	lazy: 1 | undefined,
	sign: typeof signCookieSyncImpl | typeof signCookieSubtle
): Record<string, unknown> | Promise<Record<string, unknown>>

export function parseCookieRawSigned(
	cookieString: string | null | undefined,
	config: CompiledCookieConfig,
	lazy?: 1,
	sign:
		| typeof signCookieSyncImpl
		| typeof signCookieSubtle = signCookieSyncImpl
): Record<string, unknown> | Promise<Record<string, unknown>> {
	if (!config.hasSign) return parseCookieRawLazy(cookieString)
	if (!cookieString) return new EmptyObject()

	const cookies = parse(cookieString) as Record<string, unknown>
	const names = keys(cookies)

	const run = (
		i: number
	): Record<string, unknown> | Promise<Record<string, unknown>> => {
		for (; i < names.length; i++) {
			const name = names[i]!
			const decoded = decodeComponent(cookies[name] as string)
			const signCheck = resolveSignSecrets(name, config)

			if (signCheck === undefined) {
				cookies[name] = maybeJsonDecode(decoded)
				continue
			}

			try {
				const unsigned = unsignWithSecretsCore(
					name,
					decoded,
					signCheck,
					acceptsLegacySignature(name, config),
					sign
				)
				if (unsigned instanceof Promise) {
					const next = i + 1
					return unsigned.then(
						(val) => {
							cookies[name] = maybeJsonDecode(val)
							return run(next)
						},
						(error) => {
							handleUnsignError(cookies, name, lazy, error)
							return run(next)
						}
					)
				}

				cookies[name] = maybeJsonDecode(unsigned)
			} catch (error) {
				handleUnsignError(cookies, name, lazy, error)
			}
		}

		return cookies
	}

	return run(0)
}

export const parseCookieRaw = async (
	cookieString: string | null | undefined,
	config: CompiledCookieConfig,
	lazy?: 1
) =>
	parseCookieRawSigned(
		cookieString,
		config,
		lazy,
		hasSyncHmac ? signCookieSyncImpl : signCookieSubtle
	)

class CookieJarHandler {
	s: Context['set']
	c: CompiledCookieConfig
	// 1 = lazy signature verify, 2 = deferred URI/JSON decode
	m: 1 | 2 | undefined
	d: string | Record<string, 1> | undefined
	k: Record<string, Cookie<unknown>> | undefined

	constructor(s: Context['set'], c: CompiledCookieConfig, m?: 1 | 2) {
		this.s = s
		this.c = c
		this.m = m
	}

	e(name: string): Record<string, any> {
		const entry = assign(
			new EmptyObject(),
			this.c.defaults,
			this.c.fields[name]?.defaults
		)

		// the config's own Date must not take a request's `setTime`
		if (entry.expires instanceof Date)
			entry.expires = new Date(+entry.expires)

		return entry
	}

	p(store: Record<string, BaseCookie>, name: string): BaseCookie {
		let done = this.d
		if (done === name || (typeof done === 'object' && done[name]))
			return store[name]!

		const config = this.c
		const rawValue = store[name] as unknown
		const entry = this.e(name)
		const value = (entry.value =
			this.m === 2
				? maybeJsonDecode(decodeComponent(rawValue as string))
				: rawValue)

		// any Symbol is our `INVALID_SIGNATURE` marker (safe across dual ESM/CJS copies;
		// client cookie parsing and JSON.parse can never produce a symbol)
		if (typeof rawValue === 'symbol')
			// never a string, so every read rejects the signature
			(entry as any)['~unsign'] = 1
		else if (this.m === 1 && isStr(value)) {
			const secrets = resolveSignSecrets(name, config)
			if (secrets !== undefined) {
				;(entry as any)['~unsign'] = secrets
				if (!acceptsLegacySignature(name, config))
					(entry as any)['~strict'] = 1
			}
		} else recordRawJson(entry, value)

		store[name] = entry

		// re-read after `recordRawJson`: a codec's `toJSON` can re-enter the jar
		if ((done = this.d) === undefined) this.d = name
		else if (isStr(done)) {
			const record: Record<string, 1> = (this.d = new EmptyObject())
			record[done] = record[name] = 1
		} else done[name] = 1

		return entry
	}

	r(store: Record<string, BaseCookie>, key: string | symbol) {
		if (!isStr(key) || !(key in store)) return

		const entry = this.p(store, key)
		if ((entry as any)['~unsign'] !== undefined)
			resolvePendingCookie(entry as Record<string, any>, key, this.s)
	}

	get(store: Record<string, BaseCookie>, key: string) {
		return ((this.k ??= new EmptyObject())[key] ??= new Cookie(
			key,
			this.s,
			key in store ? this.p(store, key) : this.e(key),
			this.c.encode?.[key]
		))
	}

	has(store: Record<string, BaseCookie>, key: string | symbol) {
		this.r(store, key)

		return key in store
	}

	ownKeys(store: Record<string, BaseCookie>) {
		const ks = Reflect.ownKeys(store)
		for (const k of ks) this.r(store, k)

		return ks
	}

	getOwnPropertyDescriptor(
		store: Record<string, BaseCookie>,
		key: string | symbol
	) {
		this.r(store, key)

		return Reflect.getOwnPropertyDescriptor(store, key)
	}
}

export function buildCookieJar(
	set: Context['set'],
	raw: Record<string, unknown>,
	config: CompiledCookieConfig,
	// 1 = lazy signature verify, 2 = deferred URI/JSON decode (unsigned + unvalidated)
	mode?: 1 | 2
) {
	return new Proxy(
		raw as Record<string, BaseCookie>,
		new CookieJarHandler(set, config, mode)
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

		const secrets = resolveSignSecrets(key, config, 1)
		if (secrets === undefined) continue

		let value = property.value
		if (value == null) continue
		// Already signed by an earlier exit of the same request (a throw after
		// the success lane signed): signing again would double-sign
		if ((property as any)['~signed'] === value) continue

		value = cookieWire(cookies, key, property)
		if (value === undefined) continue
		if (!isStr(value)) value = value + ''

		const secret = isArray(secrets) ? secrets[0] : secrets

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
	const mark = (target: object) =>
		defineProperty(target, '~signFailed', { value: true })

	let marked = false
	try {
		if (set) mark(set)
		marked = true
	} catch {}

	// a bag is user-writable: a trap that throws or refuses keeps the cookie
	let kept = false
	try {
		for (const name in cookies)
			if (isDeclaredSigned(name, config))
				try {
					if (!delete cookies![name]) kept = true
				} catch {
					kept = true
				}
	} catch {
		kept = true
	}

	// keep the frozen one, the response sends a copy without them
	if ((kept || !marked) && set?.cookie === cookies) {
		const copy = new EmptyObject()
		if (!marked) mark(copy)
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
			throw new TypeError('Signed cookie failed to sign')

		pending = collectSignPending(cookies, config)
		if (!pending) return

		if (hasSyncHmac) {
			for (const [property, value, key] of pending) {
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
			for (const [property, value, key] of pending) {
				;(property as any)['~signed'] = property.value =
					await signCookieSubtle(value, key)
			}

			if (set) cookies = set.cookie
			const next = collectSignPending(cookies, config)
			if (!next) return
			if (pass === 4)
				throw new TypeError('Signed cookies kept changing')

			pending = next
		}
	} catch (error) {
		dropSigned(set ? set.cookie : cookies, config, set)
		throw error
	}
}
