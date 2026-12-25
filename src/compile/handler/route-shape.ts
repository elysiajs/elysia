import type { AnyElysia } from '../../base'
import type { ElysiaAdapter } from '../../adapter'
import type { AnyLocalHook, CompiledHandler, InternalRoute } from '../../types'

import { defaultAdapter } from '../../adapter/constants'
import { returnedErrorClasses } from '../../handler/utils'
import { originalFunction } from '../../type/shared'
import { declaredInference } from '../../declared-inference'
import { deriveModes } from './utils'
import { isResponseMap } from './frozen-validator'
import { Reconstruct } from './reconstruct'
import { resolveHandlerParams } from './params'
import {
	compositionKeys,
	flattenChain,
	fnv1a,
	frozenRootOf,
	isAsyncFunction,
	isNotEmpty,
	nullObject,
	refTargets
} from '../../utils'

import {
	aotDriftMessage,
	reportAotDrift,
	Compiled,
	getReplay,
	getRouteShape,
	isResponseParam,
	type FrozenHandler,
	type ReplayImpl
} from '../aot'

// `Compiled.replay`: same entry as the walker, so also off the plain graph
export { resolveHandlerParams } from './params'
export { buildFrozenRouteValidator } from './frozen-validator'
export { buildFindCustomError } from '../../type/validator/custom-error'
export { checkFileTypes } from '../../type/elysia/file-type'

export function replayHandler(
	reconstructed: FrozenHandler,
	route: InternalRoute,
	root: AnyElysia,
	method: string,
	path: string,
	handler: unknown,
	hook: AnyLocalHook | undefined,
	adapter: ElysiaAdapter,
	buildValidator: () => unknown,
	compileLive: (
		route: InternalRoute,
		root: AnyElysia,
		liveOnly: boolean
	) => CompiledHandler,
	warnDrift: (method: string, path: string) => void
): CompiledHandler {
	const shape = getRouteShape()?.(hook, handler, root)

	// drifted or unprovable: compile live
	if (!shape || reconstructed.k !== shape) {
		let live: CompiledHandler
		try {
			live = compileLive(route, root, true)
		} catch (cause) {
			reportAotDrift(method, path, cause)

			throw new Error(aotDriftMessage(method, path), { cause })
		}

		warnDrift(method, path)
		return live
	}

	const aliases = reconstructed.a!
	const vali = aliases.some((name) => name === 'va' || isResponseParam(name))
		? buildValidator()
		: undefined
	const params = resolveHandlerParams(aliases, {
		root,
		parse: adapter.parse as any,
		res: adapter.response as any,
		hook: (hook ?? nullObject()) as any,
		vali,
		cookieConfig: aliases.includes('cc')
			? Reconstruct.cookie(hook!, root)
			: undefined,
		tracers: aliases.includes('tr')
			? Reconstruct.trace(hook!, root)
			: undefined
	})
	if (vali) (vali as any).response = undefined

	const compiled = reconstructed.f!(handler, ...params) as CompiledHandler
	if (Object.hasOwn(reconstructed, 'l')) compiled['~light'] = reconstructed.l
	if (!aliases.includes('ea')) compiled['~noAbort'] = true
	if (
		adapter.response === defaultAdapter.response &&
		!aliases.includes('tr') &&
		(!aliases.includes('ea') || compiled.constructor.name === 'Function')
	)
		compiled['~settled'] = true

	if (
		aliases.includes('rc') &&
		!!adapter.response.compact &&
		!aliases.includes('scv')
	)
		compiled['~lean'] = true

	return compiled
}

/**
 * The replay members read this copy's `Compiled` registry and error classes:
 * installed into another copy's `Compiled`, a frozen route answers 500
 */
export function installReplay(compiled: typeof Compiled, impl: ReplayImpl) {
	if (compiled !== Compiled)
		throw new Error(
			'[elysia-aot] `elysia` and `elysia/route-shape` resolve to different copies of elysia: check aliases and duplicate installs, or the `registerFrom` / `routeShapeFrom` options'
		)

	// a manifest brings only the members its own routes need: keep those of the
	// manifests loaded before it
	compiled.replay = {
		...getReplay(),
		...impl,
		...(impl.resolveHandlerParams && { replayHandler })
	}
}

/**
 * `k` of a captured route: the manifest stores it, replay compares it.
 *
 * Only AOT needs it: the generated manifest installs it as `Compiled.routeShape`
 * (the capture side through `installReconstructImpl`), so a plain bundle
 * never carries the walker. Without the install every replay is unprovable
 * and `compileHandler` compiles live
 */
const shapeEvents = [
	'parse',
	'transform',
	'beforeHandle',
	'afterHandle',
	'mapResponse',
	'afterResponse',
	'error',
	'trace'
] as const

const shapeSlots = ['body', 'headers', 'params', 'query', 'cookie', 'response']

const isCookieAt = (at: string) => at === 'cookie' || at === 'field'

// mirrors `gather` in cookie/config: a trailing `*` marks a container whose
// every value is a schema, `^` a Deferred's `parameters`
function childAt(at: string, k: string, value: unknown, deferred: boolean) {
	if (at.endsWith('*')) return at.slice(0, -1)
	if (at.endsWith('^'))
		return k === '0'
			? at.slice(0, -1) + (Array.isArray(value) ? '*' : '')
			: ''

	if (!isCookieAt(at)) return ''

	switch (k) {
		case '$ref':
			return at

		case 'properties':
			return at === 'cookie' ? 'field*' : ''

		case 'parameters':
			return deferred ? at + '^' : ''
	}

	return k === '$defs' || compositionKeys.includes(k) ? at + '*' : ''
}

interface RootShapeCache {
	config: unknown
	headersState: boolean | undefined
	tailBase: string
	hooklessSync?: number
	hooklessAsync?: number
}

const rootShapeCache = new WeakMap<object, RootShapeCache>()

// checksum of route compilation
export function routeShape(
	hook: AnyLocalHook | undefined,
	handler: unknown,
	root: AnyElysia
): number | undefined {
	// polluted Object / Array prototype
	for (const _ in []) return

	const frozenRoot = frozenRootOf(root)
	const config = frozenRoot['~config']
	const headersState = isNotEmpty(frozenRoot['~ext']?.headers)

	let rc = rootShapeCache.get(frozenRoot)
	if (!rc || rc.config !== config || rc.headersState !== headersState) {
		const tailBase = JSON.stringify([
			config?.cookie?.sign,
			config?.cookie?.verify,
			config?.normalize,
			!!config?.allowUnsafeValidationDetails,
			config?.abortSignal !== false,
			headersState,
			// not `compact`: captured code works either way
			!!(config?.adapter ?? defaultAdapter).response
				.supportsDefaultHeaderSink
		]).slice(0, -1)

		rc = { config, headersState, tailBase }
		rootShapeCache.set(frozenRoot, rc)
	}

	if (
		hook === undefined &&
		!root['~hookChain'] &&
		typeof handler === 'function' &&
		config?.sanitize === undefined
	) {
		const orig = originalFunction(handler)
		if (!declaredInference(orig)) {
			const asyncFn = isAsyncFunction(orig)
			let cached = asyncFn ? rc.hooklessAsync : rc.hooklessSync
			if (cached === undefined) {
				cached = fnv1a(
					(asyncFn ? 'fa' : 'fs') +
						'|||||||||undefined|U|U|U|U|U|U|' +
						rc.tailBase +
						',false]U'
				)
				if (asyncFn) rc.hooklessAsync = cached
				else rc.hooklessSync = cached
			}
			return cached
		}
	}

	// reference models
	let refs: Map<string, string> | undefined
	const addRef = (name: string, at = '') => {
		if (!isCookieAt(at)) at = ''
		refs ??= new Map<string, string>()
		if (at === 'cookie' || !refs.get(name)) refs.set(name, at)
	}

	let ids: Map<Function, number> | undefined
	let visiting: Set<object> | undefined
	let unsupported = false

	// fnv1a of the canonical sequence, hashed as it is produced, never built
	let hash: number | undefined
	const feed = (s: string) => {
		hash = fnv1a(s, hash)
	}

	const quote = (s: string) => feed(JSON.stringify(s))

	const shape = (v: any, at = ''): void => {
		switch (typeof v) {
			case 'string':
				return quote(v)

			case 'number':
				return feed('n' + (Object.is(v, -0) ? '-0' : v))

			case 'bigint':
				return feed('b' + v)

			case 'boolean':
				return feed(v ? 'T' : 'F')

			case 'undefined':
				return feed('U')

			case 'function': {
				// compile replaces refine checks in place
				v = originalFunction(v)
				if (ids?.has(v)) return feed('#' + ids.get(v))

				ids ??= new Map<Function, number>()
				ids.set(v, ids.size)
				feed(isAsyncFunction(v) ? 'fa' : 'fs')

				// a replay skips inference, so what a function declares is part of the route
				const declared = declaredInference(v)
				if (declared) feed('i' + JSON.stringify(declared))

				return
			}

			case 'symbol':
				unsupported = true
				return
		}

		if (v === null) return feed('N')
		if ('~standard' in v) return feed('S')
		if (Object.getPrototypeOf(v) === RegExp.prototype)
			return feed('/' + JSON.stringify([v.source, v.flags]))

		if (visiting?.has(v)) {
			unsupported = true
			return
		}

		// Elysia builders keep `~kind` on a shared prototype
		let kind: PropertyDescriptor | undefined
		const list = Array.isArray(v)
		const proto = Object.getPrototypeOf(v)
		if (
			list
				? proto !== Array.prototype
				: proto !== null && proto !== Object.prototype
		) {
			kind = proto && Object.getOwnPropertyDescriptor(proto, '~kind')

			if (
				!kind ||
				!('value' in kind) ||
				Reflect.ownKeys(proto).length !== 1 ||
				Object.getPrototypeOf(proto) !== Object.prototype
			) {
				unsupported = true
				return
			}
		}

		// the tag follows the bracket
		feed(list ? '[' : '{')
		if (kind) shape(kind.value)
		;(visiting ??= new Set<object>()).add(v)

		const map = at === 'response' && isResponseMap(v)
		const deferred = v['~kind'] === 'Deferred'

		for (const k of Reflect.ownKeys(v)) {
			const d = Object.getOwnPropertyDescriptor(v, k)!
			if (typeof k === 'symbol' || !('value' in d)) {
				unsupported = true
				break
			}

			const value = d.value
			if (k === '$ref' && typeof value === 'string') addRef(value, at)
			feed(d.enumerable ? ',' : ',!')
			quote(k)
			feed(':')

			if (map) named(value)
			else if (k === 'config' && isCookieAt(at))
				// `~unset` makes a field sign: never the shape of no `secrets`
				shape([
					value?.sign,
					value?.['~unset'] ? null : !!value?.secrets
				])
			// secret never enters shape
			else if (
				k === 'secrets' &&
				(typeof value === 'string' || Array.isArray(value))
			)
				shape(!!value)
			else shape(value, childAt(at, k as string, value, deferred))
		}

		visiting.delete(v)

		feed(list ? ']' : '}')
	}

	// a string is a model name
	const named = (v: unknown, at?: string) => {
		if (typeof v === 'string') addRef(v, at)
		shape(v, at)
	}

	if (typeof handler === 'function' || handler == null) shape(handler)
	else
		feed(
			handler instanceof Response
				? 'R'
				: typeof handler === 'object'
					? 'O'
					: 'V'
		)

	for (const event of shapeEvents) {
		feed('|')

		const fns = (hook as any)?.[event]
		if (fns)
			for (const fn of Array.isArray(fns) ? fns : [fns]) shape(fn)
	}

	// fetch-level, not in the route hook, see `compileHandler`
	const request = flattenChain(root['~hookChain'])?.request
	if (request) {
		feed('|r')
		for (const fn of request) shape(fn)
	}

	const bf = hook?.beforeHandle as Function | Function[] | undefined
	feed(
		'|' +
			JSON.stringify(
				bf &&
					deriveModes(
						Array.isArray(bf) ? bf : [bf],
						(hook as any)['~deriveEntries']
					)
			)
	)

	for (const from of [hook, ...((hook as any)?.schemas || [])])
		for (const slot of shapeSlots) {
			feed('|')
			named(from?.[slot], slot)
		}

	// reference models, a cookie counts every schema a name may resolve to.
	// `refs` grows while walked: a model may name another
	if (refs) {
		const models = frozenRoot['~ext']?.models as Record<string, unknown>
		let targets: ReturnType<typeof refTargets> | undefined
		for (const [ref, at] of refs)
			for (const target of at
				? (targets ??= refTargets([], models))(ref)
				: [models?.[ref]]) {
				feed('|')
				quote(ref)
				shape(target, at)
			}
	}

	feed(
		'|' +
			rc.tailBase +
			(returnedErrorClasses(hook as any) ? ',true]' : ',false]')
	)
	shape(config?.sanitize)

	return unsupported ? undefined : hash
}
