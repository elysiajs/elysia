import { nullObject } from '../utils'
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
	globalSign: true | string[] | undefined
	globalSignSet?: Set<string>
	globalSecrets: string | null | (string | null)[] | undefined
	hasSign: boolean
	verify: 'lazy' | 'eager'
	legacySignature: boolean
}

function getAttributes(source: Partial<BaseCookie> | undefined) {
	if (!source) return

	let out: Record<string, unknown> | undefined

	for (const key of COOKIE_ATTRIBUTE_KEYS)
		if (Object.hasOwn(source, key)) (out ??= nullObject())[key] = source[key]

	return out as Partial<BaseCookie> | undefined
}

// an empty secret is a real HMAC under a zero-length key, which anyone can
// reproduce — treat it as absent so signing fails loudly
const hasUsableSecret = (
	secrets: string | null | (string | null)[] | undefined
) =>
	Array.isArray(secrets)
		? secrets.some((s) => !!s?.trim())
		: !!secrets?.trim()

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
			typeof routeSchema === 'string' ? models?.[routeSchema] : routeSchema
		) as any
		routeConfig = schema?.config ?? nullObject()
		fieldConfigs = nullObject()
		if (schema?.properties)
			for (const name in schema.properties) {
				const config = schema.properties[name]?.config
				if (config) fieldConfigs[name] = config
			}
	}

	const appAttributes = getAttributes(appConfig)
	const routeAttributes = getAttributes(routeConfig)

	const defaults: Partial<BaseCookie> =
		appAttributes && routeAttributes
			? {
					...appAttributes,
					...routeAttributes
				}
			: (appAttributes ?? routeAttributes ?? nullObject())

	if (!defaults.path) defaults.path = '/'

	const rawSign = routeConfig.sign ?? appConfig?.sign
	const globalSign: true | string[] | undefined =
		rawSign === undefined || rawSign === true
			? rawSign
			: Array.isArray(rawSign)
				? rawSign.length
					? rawSign
					: undefined
				: [rawSign]

	const globalSecrets =
		routeConfig.secrets !== undefined
			? routeConfig.secrets
			: appConfig?.secrets

	const fields: Record<string, FieldCookieConfig> = nullObject()

	let hasSign = false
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

	if (globalSign !== undefined) hasSign = true

	if (hasSign) {
		const hasGlobal = hasUsableSecret(globalSecrets)
		if (globalSign !== undefined && !hasGlobal) {
			const owned = new Set<string>()
			for (const name in fields)
				if (hasUsableSecret(fields[name].secrets)) owned.add(name)

			const targets =
				globalSign === true ? Object.keys(fields) : globalSign
			if (
				(globalSign === true && !targets.length) ||
				targets.some((n) => !owned.has(n))
			)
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
		globalSignSet: Array.isArray(globalSign)
			? new Set(globalSign)
			: undefined,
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

export const isDeclaredSigned = (name: string, config: CompiledCookieConfig) =>
	!!(
		config.fields[name]?.sign ||
		config.globalSign === true ||
		config.globalSignSet?.has(name)
	)

export function resolveSignSecrets(
	name: string,
	config: CompiledCookieConfig
): CompiledCookieConfig['globalSecrets'] | undefined {
	const field = config.fields[name]
	if (field?.sign) return field.secrets ?? config.globalSecrets

	if (config.globalSign === true || config.globalSignSet?.has(name))
		// declared signed with no usable secret: an empty one verifies nothing,
		// so a read rejects where an unset secret (reads as unsigned) or a
		// `null`-only rotation (accepts unsigned) would pass the client's value
		return hasUsableSecret(config.globalSecrets) ? config.globalSecrets : ''
}

export function isCookieSigned(
	name: string,
	config: CompiledCookieConfig
):
	| { signed: true; secrets: string | null | (string | null)[] }
	| { signed: false } {
	const secrets = resolveSignSecrets(name, config)
	if (
		secrets !== undefined &&
		// no secret set at all resolves to an empty one for reads: a write
		// still throws below
		(config.fields[name]?.sign || config.globalSecrets !== undefined)
	)
		return { signed: true, secrets }

	if (isDeclaredSigned(name, config)) throw InvalidCookie.secret()

	return { signed: false }
}
