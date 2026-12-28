import { hasOwn, isArray, isStr, keys, nullObject } from '../utils'
import { getReconstruct } from '../compile/aot'
import { gatherCookieConfig } from '../type/bridge'
import type { AnySchema } from '../type'
import type { BaseCookie, CookieOptions } from './types'
import { COOKIE_ATTRIBUTE_KEYS } from './cookie'
import { InvalidCookie } from './error'

export interface AppCookieConfig extends CookieOptions {
	sign?: true | string | string[]
	verify?: 'lazy' | 'eager'
}

export interface FieldCookieConfig {
	secrets?: string | null | (string | null)[]
	sign: boolean
	defaults?: Partial<BaseCookie>
	legacySignature?: boolean
}

export interface CompiledCookieConfig {
	defaults: Partial<BaseCookie>
	// a codec field's `~codec.encode`: the value is set decoded, sent encoded
	encode?: Record<string, (value: unknown) => unknown>
	fields: Record<string, FieldCookieConfig>
	globalSign: true | Set<string> | undefined
	globalSecrets: string | null | (string | null)[] | undefined
	hasSign: boolean
	verify: 'lazy' | 'eager'
	legacySignature: boolean
}

function getAttributes(
	source: Partial<BaseCookie> | undefined,
	out?: Record<string, unknown>
) {
	if (source)
		for (const key of COOKIE_ATTRIBUTE_KEYS)
			if (hasOwn(source, key))
				(out ??= nullObject())[key] = source[key]

	return out as Partial<BaseCookie> | undefined
}

// an empty secret is a real HMAC under a zero-length key, which anyone can
// reproduce — treat it as absent so signing fails loudly
const hasUsableSecret = (
	secrets: string | null | (string | null)[] | undefined
) => (isArray(secrets) ? secrets.some((s) => s?.trim()) : !!secrets?.trim())

export function compileCookieConfig(
	routeSchema: AnySchema | string | undefined,
	appConfig: AppCookieConfig | undefined,
	models?: Record<string, unknown>,
	// merge guard and macro entries, outermost first
	schemas?: { cookie?: unknown }[]
): CompiledCookieConfig {
	const gathered = (
		gatherCookieConfig ?? getReconstruct()?.gatherCookieConfig
	)?.(routeSchema, models, schemas)
	let routeConfig: AppCookieConfig
	let fieldConfigs: Record<string, AppCookieConfig>
	let encode: CompiledCookieConfig['encode']

	if (gathered) {
		routeConfig = gathered.config
		fieldConfigs = gathered.fields
		encode = gathered.encode
	} else {
		const schema = (
			isStr(routeSchema) ? models?.[routeSchema] : routeSchema
		) as any
		routeConfig = schema?.config ?? nullObject()
		fieldConfigs = nullObject()
		if (schema?.properties)
			for (const name in schema.properties) {
				const config = schema.properties[name]?.config
				if (config) fieldConfigs[name] = config
			}
	}

	const defaults: Partial<BaseCookie> =
		getAttributes(routeConfig, getAttributes(appConfig)) ?? nullObject()

	if (!defaults.path) defaults.path = '/'

	const rawSign = routeConfig.sign ?? appConfig?.sign
	const globalSign: true | Set<string> | undefined =
		rawSign === undefined || rawSign === true
			? rawSign
			: isArray(rawSign)
				? rawSign.length
					? new Set(rawSign)
					: undefined
				: new Set([rawSign])

	const globalSecrets =
		routeConfig.secrets !== undefined
			? routeConfig.secrets
			: appConfig?.secrets

	const fields: Record<string, FieldCookieConfig> = nullObject()

	let hasSign = globalSign !== undefined
	for (const name in fieldConfigs) {
		const config = fieldConfigs[name]

		// an empty secret fails below instead of unsigning, and so does a
		// `secrets` t.Cookie was passed without a value (`~unset`)
		const sign =
			config.secrets != null ||
			config.sign === true ||
			(config as any)['~unset'] === true

		if (sign) hasSign = true

		fields[name] = {
			secrets: config.secrets,
			sign,
			defaults: getAttributes(config),
			legacySignature: config.legacySignature
		}
	}

	if (hasSign) {
		if (globalSign !== undefined && !hasUsableSecret(globalSecrets)) {
			const targets = globalSign === true ? keys(fields) : globalSign
			if (globalSign === true && !(targets as string[]).length)
				throw InvalidCookie.secret()
			for (const n of targets)
				if (!hasUsableSecret(fields[n]?.secrets))
					throw InvalidCookie.secret()
		}

		for (const name in fields)
			if (
				fields[name].sign &&
				!hasUsableSecret(fields[name].secrets ?? globalSecrets)
			)
				throw InvalidCookie.secret(name)
	}

	return {
		defaults,
		encode,
		fields,
		globalSign,
		globalSecrets,
		hasSign,
		verify: appConfig?.verify ?? 'lazy',
		legacySignature:
			(routeConfig.legacySignature ?? appConfig?.legacySignature) !==
			false
	}
}

export const acceptsLegacySignature = (
	name: string,
	config: CompiledCookieConfig
) => config.fields[name]?.legacySignature ?? config.legacySignature

const hasGlobalSign = (name: string, config: CompiledCookieConfig) =>
	config.globalSign === true || !!config.globalSign?.has(name)

export const isDeclaredSigned = (name: string, config: CompiledCookieConfig) =>
	!!config.fields[name]?.sign || hasGlobalSign(name, config)

export function resolveSignSecrets(
	name: string,
	config: CompiledCookieConfig,
	forWrite?: 1
): CompiledCookieConfig['globalSecrets'] | undefined {
	const field = config.fields[name]
	const isField = field?.sign
	if (!isField && !hasGlobalSign(name, config)) return

	const secrets = isField
		? (field.secrets ?? config.globalSecrets)
		: config.globalSecrets
	if (forWrite && secrets === undefined) throw InvalidCookie.secret()

	// declared signed with no usable secret: an empty one verifies nothing,
	// so a read rejects where an unset secret (reads as unsigned) or a
	// `null`-only rotation (accepts unsigned) would pass the client's value
	return isField || hasUsableSecret(secrets) ? secrets : ''
}
