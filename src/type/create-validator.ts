import type { TSchema } from 'typebox/type'

import { hasValidator, inAotBuild } from '../compile/aot'
import type { ValidatorOptions } from '../validator'
import { deferCoercions } from './coerce'
import { clearTypeboxCaches as clearSharedTypeboxCaches } from './shared'
import {
	clearMirrorCompileCache,
	TypeBoxValidator,
	TypeBoxValidatorCache
} from './validator'

let tbCache: TypeBoxValidatorCache | undefined
let tbCaches = new WeakMap<object, TypeBoxValidatorCache>()

export function createTypeBoxValidator(
	schema: TSchema,
	options: ValidatorOptions | undefined,
	name: string | undefined,
	isIntersectable: boolean
): TypeBoxValidator<any> {
	const skipCache = options?.normalize === false || !!options?.sanitize
	const aot = options?.aot
	const slot = options?.slot

	let responseSuffix = ''
	if (slot?.startsWith('response')) {
		const meta = TypeBoxValidatorCache.meta(schema)
		if (meta.special || meta.hasRef || options?.coerces)
			responseSuffix = '\0r'
	}

	const normalizeKey =
		(options?.normalize === 'typebox' ? 'typebox' : '') +
		responseSuffix +
		(options?.eager ? '\0e' : '')

	const appHasFrozen =
		!!aot &&
		!!slot &&
		hasValidator(
			aot.method,
			aot.path,
			slot,
			options?.app?.['~programId']
		)

	const appSpecific = appHasFrozen || inAotBuild()
	const app = options?.app

	const bypassCache =
		(!!aot && !!slot && inAotBuild()) ||
		(appHasFrozen && options?.normalize !== 'typebox') ||
		(appSpecific && !app)

	let cache = appSpecific ? (app ? tbCaches.get(app) : undefined) : tbCache

	if (!isIntersectable && !skipCache && !bypassCache && cache) {
		const cached = cache.get(
			schema,
			options?.coerces,
			normalizeKey,
			options?.models
		)
		if (cached) return cached as any
	} else if (!cache && !bypassCache) {
		const created = new TypeBoxValidatorCache()
		cache = created
		if (appSpecific && app) tbCaches.set(app, created)
		else tbCache = created
	}

	const validator = new TypeBoxValidator(
		schema,
		options,
		name,
		isIntersectable
	) as any

	if (!isIntersectable && !skipCache && !bypassCache)
		cache!.set(
			schema,
			options?.coerces,
			validator,
			normalizeKey,
			options?.models
		)

	return validator
}

export function clearTypeboxCaches() {
	tbCache?.clear()
	tbCaches = new WeakMap()
	clearMirrorCompileCache()
	clearSharedTypeboxCaches()
	deferCoercions()
}
