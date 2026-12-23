import type { AnyElysia } from '../../base'
import type { ElysiaAdapter } from '../../adapter'

import { defaultAdapter } from '../../adapter/constants'
import { mapResponse } from '../../adapter/web-standard/handler'
import { isElysiaFile, routeEvents } from '../../constants'
import { ElysiaStatus } from '../../error'

import {
	getHandler,
	getRouteShape,
	hasProgram,
	inAotBuild,
	replayCompiledHandler
} from '../aot'
import {
	compileHandlerJit,
	compactBeforeHandleLane,
	inlineBareRoute,
	targetsBun,
	warnAotDrift
} from './jit'
export { setCaptureHeaderShorthand } from './jit'
import { describeRoute } from './descriptor'
export { releaseAnalysisCaches } from './descriptor'
import { returnedErrorClasses } from '../../handler/utils'
import { cloneResponse } from './utils'
import { Reconstruct } from './reconstruct'
import type { Context } from '../../context'
import {
	cloneHook,
	flattenChain,
	deriveEntryFn,
	hookOrigin,
	macroSource,
	pathOf,
	topPath,
	flattenChainInfo,
	installsOverlap,
	type Installs,
	flattenChainMemo,
	flattenChainMemoReadonly,
	frozenRootOf,
	isNotEmpty,
	isRecordNumber,
	joinDeriveEntries,
	list,
	macroEpoch,
	mergeHook,
	nullObject,
	replaceUrlPath,
	isHTMLBundle,
	type ChainNode
} from '../../utils'

import type {
	CompiledHandler,
	InternalRoute,
	AnyLocalHook,
	AppHook
} from '../../types'

function applyHook(
	localHook: Partial<AnyLocalHook> | undefined,
	// from `flattenChainMemo`: already a clone, safe to mutate
	appHook: Partial<AnyLocalHook> | undefined,
	rootHook: Partial<AppHook> | undefined
): AnyLocalHook | undefined {
	let hook: any = localHook ? cloneHook(localHook as any) : appHook
	if (localHook && appHook) hook = mergeHook(hook, appHook as any)
	if (!rootHook) return hook

	return mergeHook(hook ?? nullObject(), rootHook as any)
}

function promoteDerive(hook: any) {
	const derive = hook.derive
	if (derive === undefined) return

	const arr = list(derive)
	if (arr.length) {
		const existing = hook.beforeHandle
		hook.beforeHandle = existing ? arr.concat(existing) : arr
		;(hook['~deriveEntries'] ??= []).push(...arr)
	}

	hook.derive = undefined
}

// macro `introspect`s queued by `~applyMacro`, run once the hooks they
// inspect are all merged
export function runIntrospect(hook: any) {
	const introspects = hook?.['~introspect']
	if (!introspects) return

	// the status map may be shared, so an introspect rewrites a copy
	if (hook.response && isRecordNumber(hook.response))
		hook.response = { ...hook.response }

	for (let i = 0; i < introspects.length; i++) introspects[i](hook)

	delete hook['~introspect']
}

type ResolutionMemo = WeakMap<
	object,
	{ e: number; per: WeakMap<object, WeakMap<object, any>> }
>

function memoScope(
	memos: ResolutionMemo,
	root: object,
	scope: object
): WeakMap<object, any> {
	let bucket = memos.get(root)
	if (!bucket || bucket.e !== macroEpoch()) {
		bucket = { e: macroEpoch(), per: new WeakMap() }

		memos.set(root, bucket)
	}

	let perScope = bucket.per.get(scope)
	if (!perScope) {
		perScope = new WeakMap()
		bucket.per.set(scope, perScope)
	}

	return perScope
}

function hasMacroKey(
	hook: object,
	scopeMacro: object | undefined,
	rootMacro: object | undefined
) {
	if (scopeMacro || rootMacro)
		for (const key in hook)
			if (
				(scopeMacro && key in scopeMacro) ||
				(rootMacro && key in rootMacro)
			)
				return true

	return false
}

function applyMacros(
	hook: any,
	scope: AnyElysia,
	frozenRoot: ReturnType<typeof frozenRootOf>,
	scopeMacro: object | undefined,
	rootMacro: object | undefined
) {
	if (scopeMacro) {
		frozenRootOf(scope)['~applyMacro'](hook)

		if (rootMacro) for (const k in hook) if (k in scopeMacro) delete hook[k]
	}

	if (rootMacro) frozenRoot['~applyMacro'](hook)
}

function resolveHookMemo<T extends object>(
	memos: ResolutionMemo,
	root: AnyElysia,
	scope: AnyElysia,
	hook: T | undefined,
	promote?: boolean
): T | undefined {
	if (!hook) return hook

	const frozenRoot = frozenRootOf(root)
	const scopeMacro = frozenRootOf(scope)['~ext']?.macro
	const rootMacro = root === scope ? undefined : frozenRoot['~ext']?.macro
	const needsMacro = hasMacroKey(hook, scopeMacro, rootMacro)

	if (
		!needsMacro &&
		(!promote || (hook as { derive?: unknown }).derive === undefined)
	)
		return hook

	const perScope = memoScope(memos, root, scope)

	let resolved = perScope.get(hook)
	if (resolved === undefined) {
		resolved = cloneHook(hook as any)
		if (needsMacro)
			applyMacros(resolved, scope, frozenRoot, scopeMacro, rootMacro)
		if (promote) promoteDerive(resolved)
		perScope.set(hook, resolved)
	}

	return resolved
}

// Memo of resolved localHooks (route[4])
const localHookMemos: ResolutionMemo = new WeakMap()

export function resolveLocalHook(
	scope: AnyElysia,
	hook: Partial<AnyLocalHook> | undefined,
	root: AnyElysia = scope
): Partial<AnyLocalHook> | undefined {
	return resolveHookMemo(localHookMemos, root, scope, hook)
}

export function resolveWSLocalHook(
	scope: AnyElysia,
	hook: Partial<AnyLocalHook> | undefined,
	root: AnyElysia = scope
): Partial<AnyLocalHook> | undefined {
	const resolved = resolveLocalHook(scope, hook, root)
	if (
		!resolved ||
		((resolved as { derive?: unknown }).derive === undefined &&
			!resolved['~introspect'])
	)
		return resolved

	const owned = cloneHook(resolved)
	promoteDerive(owned)
	runIntrospect(owned)

	return owned
}

// Memo of resolved chain-node `added`
//
// Chain node (a `.guard`/`.group`/`.on` entry, possibly carrying a macro key)
// is shared by reference across every app that reuses the plugin it lives in
const chainNodeMemos: ResolutionMemo = new WeakMap()

function resolveChainNode(
	root: AnyElysia,
	node: ChainNode
): Partial<AppHook> | undefined {
	const added = (node as { added?: Partial<AppHook> }).added
	if (!added) return added

	return resolveHookMemo(
		chainNodeMemos,
		root,
		localMacroRoot(
			((node as { owner?: object }).owner as AnyElysia) ?? root,
			root
		),
		added,
		true
	)
}

export function chainResolver(root: AnyElysia) {
	const frozenRoot = frozenRootOf(root)
	return frozenRoot['~ext']?.macro || frozenRoot['~scopeChildren']
		? (node: ChainNode) => resolveChainNode(root, node)
		: undefined
}

export const localMacroRoot = (
	instance: AnyElysia,
	root: AnyElysia
): AnyElysia =>
	instance !== root &&
	(instance as { '~scopeChild'?: boolean })['~scopeChild'] === true &&
	frozenRootOf(instance)['~ext']?.macro
		? instance
		: root

const macroKeyOf = (instance: AnyElysia, root: AnyElysia) => {
	const scope = frozenRootOf(localMacroRoot(instance, root))['~ext']?.macro
	const top = frozenRootOf(root)['~ext']?.macro

	return (key: string) => (!!scope && key in scope) || (!!top && key in top)
}

export interface HookSource {
	readonly from: 'route' | 'guard' | 'call'
	readonly role: string
	readonly path: readonly string[]
}

export function attachSource(
	hooks: any,
	root: AnyElysia,
	[, , , instance, local, appHook, inheritedChain, macroScope]: InternalRoute,
	written: Partial<AnyLocalHook> | undefined
) {
	const source = new Map<unknown, HookSource[]>()
	const add = (
		fn: unknown,
		from: HookSource['from'],
		role: string,
		path: readonly string[]
	) => {
		let list = source.get(fn)
		if (!list) source.set(fn, (list = []))
		list.push({ from, role, path })
	}

	const listed = (list: unknown[] | undefined, from: HookSource['from']) => {
		if (list)
			for (let i = 0; i < list.length; i += 3)
				add(list[i], from, list[i + 1] as string, list[i + 2] as any)
	}

	const addFunctions = (
		hook: object,
		from: HookSource['from'],
		filter?: (key: string) => boolean
	) => {
		for (const key in hook)
			if (!filter || filter(key))
				for (const fn of list((hook as any)[key]))
					if (typeof fn === 'function')
						add(
							fn,
							from,
							key,
							from === 'call' ? topPath : pathOf(topPath, key)
						)
	}

	const wrote = (
		hook: object,
		from: HookSource['from'],
		owner: AnyElysia
	) => {
		const isMacro = macroKeyOf(owner, root)
		addFunctions(
			hook,
			from,
			(key) => !isMacro(key) || (from === 'guard' && key === 'derive')
		)
	}

	const scope = (macroScope ?? instance) as AnyElysia
	listed(local && macroSource.get(local), 'route')

	const compiled =
		local && resolveLocalHook(localMacroRoot(scope, root), local, root)
	if (compiled !== local) listed(macroSource.get(compiled!), 'route')
	if (written) wrote(written, 'route', scope)

	const resolve = chainResolver(root)
	const seen = new Set<object>()
	const collect = (node: ChainNode) => {
		const stored = (node as { added: Partial<AppHook> }).added
		const added = resolve ? resolve(node) : stored
		if (!added || seen.has(added)) return added
		seen.add(added)

		listed(macroSource.get(added), 'guard')
		const origin = hookOrigin.get(
			((node as any).registration ?? node).added
		)

		if (origin === true) {
			const derives = (stored as any)['~deriveEntries']
			if (derives)
				for (const entry of derives)
					add(deriveEntryFn(entry), 'call', 'derive', topPath)
			else addFunctions(stored, 'call')
		} else if (origin)
			wrote(
				origin,
				'guard',
				((node as { owner?: AnyElysia }).owner ?? root) as AnyElysia
			)

		return added
	}
	flattenChain(appHook as ChainNode, collect)
	if (instance !== root) flattenChain(inheritedChain as ChainNode, collect)

	hooks['~source'] = source
}

function toArray(name: string, hook: any) {
	if (typeof hook[name] === 'function') hook[name] = [hook[name]]
}

export function composeRouteHook(
	instance: AnyElysia,
	localHook: Partial<AnyLocalHook> | undefined,
	appHook: ChainNode | undefined,
	inheritedChain: ChainNode | undefined,
	root: AnyElysia,
	macroScope?: AnyElysia,
	// Only the HTTP JIT runs `~beforeHandlePrefix`. Any other consumer would
	// silently lose the inherited `beforeHandle` moved into it
	allowCompactPrefix = false
): AnyLocalHook | undefined {
	if (!localHook && !appHook && !inheritedChain) return undefined

	const resolve = chainResolver(root)
	localHook = resolveLocalHook(
		localMacroRoot(macroScope ?? instance, root),
		localHook,
		root
	)

	// Fold the macro `derive` into beforeHandle before merging with chain hooks
	if (localHook && (localHook as any).derive !== undefined) {
		localHook = cloneHook(localHook)
		promoteDerive(localHook)
	}

	const own =
		instance !== root
			? flattenChainInfo(root, appHook as ChainNode, resolve)
			: undefined

	let skip: Installs | undefined
	if (own?.installs) {
		const outer = flattenChainInfo(root, inheritedChain, resolve)?.installs
		if (outer) {
			if (own.outer !== outer) {
				own.outer = outer
				// own chains hold fewer registrations: walk them
				own.overlap = installsOverlap(own.installs, outer)
			}

			if (own.overlap) skip = outer
		}
	}

	const flatAppHook = flattenChainMemo(
		root,
		appHook as ChainNode,
		resolve,
		skip
	)

	const callback =
		instance !== root
			? callbackErrors(inheritedChain, appHook, root, resolve)
			: undefined

	const compactPrefix =
		allowCompactPrefix && instance !== root && resolve === undefined
			? compactBeforeHandleLane(
					localHook,
					flatAppHook as any,
					inheritedChain,
					own?.named,
					!!callback
				)
			: undefined

	if (compactPrefix) {
		let hook = applyHook(localHook, flatAppHook as any, undefined)

		hook ??= nullObject() as any
		;(hook as any)['~beforeHandlePrefix'] = compactPrefix
		return hook
	}

	// `inherited` is readonly
	const inherited =
		instance !== root
			? (flattenChainMemoReadonly(
					root,
					inheritedChain as any,
					resolve
				) as Partial<AppHook> | undefined)
			: undefined

	// derive or plain, per occurrence: one function may be both. Read
	// before the merge, which may write into these lists
	const deriveEntries = joinDeriveEntries([
		inherited,
		flatAppHook,
		localHook as Partial<AppHook>
	])

	let hook = applyHook(
		localHook,
		flatAppHook as any,
		inherited
			? (cloneHook(inherited as any) as Partial<AppHook>)
			: undefined
	)

	if (deriveEntries) (hook as any)['~deriveEntries'] = deriveEntries

	if (callback) {
		hook ??= nullObject() as any
		;(hook as any).error = withCallbackErrors((hook as any).error, callback)
	}

	return hook
}

/**
 * Error hooks of the `.group()`/`.guard()` callbacks a route came out of
 * innermost first (see `ChainNode`)
 */
function callbackErrors(
	start: ChainNode | undefined,
	appHook: ChainNode | undefined,
	root: AnyElysia,
	resolve: ((node: ChainNode) => Partial<AppHook> | undefined) | undefined
) {
	let out: Function[] | undefined
	// a callback's copy of a named plugin the route already has stays out
	let outer: Installs | undefined | null = null

	for (let node = start; node && 'combine' in node; node = node.combine)
		if (node.callback) {
			if (outer === null)
				outer = flattenChainInfo(root, start, resolve)?.installs
			// most callbacks have no error hook
			if (
				!flattenChainMemoReadonly(root, node.callback, resolve, outer)
					?.error
			)
				continue

			// every registration the route has inside the callback, a
			// propagated copy as its original; the callback's own chain is not
			// the route's
			const has = new Set<unknown>()
			const collect = (n: ChainNode) => {
				has.add(registrationOf(n))
				return undefined
			}
			flattenChain(node.inner, collect)
			flattenChain(appHook, collect)

			const keyed = (n: ChainNode) => {
				const key = (n as { key?: string }).key
				if (key !== undefined) has.add(key)
				return undefined
			}

			for (
				let inner = node.combine;
				inner && 'combine' in inner;
				inner = inner.combine
			)
				flattenChain(inner.callback, keyed)

			const error = flattenChain(
				node.callback,
				(n) =>
					has.has(registrationOf(n))
						? undefined
						: resolve
							? resolve(n)
							: (n as { added: Partial<AppHook> }).added,
				outer
			)?.error
			if (error) out = list(error).concat(out ?? [])
		}

	return out
}

// a registration: its key, else the node it copies
const registrationOf = (n: ChainNode) =>
	(n as { key?: string }).key ??
	(n as { registration?: ChainNode }).registration ??
	n

const withCallbackErrors = (
	own: Function | Function[] | undefined,
	callback: Function[]
) => (own ? list(own).concat(callback) : callback)

// module level: an arrow built inside `compileHandler` would keep its whole
// captured scope alive per route
const throwsOnCall = (error: unknown) => () => {
	throw error
}

const htmlBundleHandler = (method: string, path: string) => () => {
	throw new Error(
		`[Elysia] ${method} ${path} is an HTML bundle, only Bun's native router serves it`
	)
}

const createMountHandler =
	(handle: (request: Request) => unknown, rawRoot: string, encRoot: string) =>
	(c: Context) =>
		handle(
			new Request(
				replaceUrlPath(
					c.request.url,
					c.path.slice(
						c.path.startsWith(encRoot)
							? encRoot.length
							: rawRoot.length
					) || '/'
				),
				c.request
			)
		)

const escapeRegExp = (text: string) =>
	text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')

function mountRoot(root: string) {
	const segments = root.replace(/\/$/, '').split('/').slice(1)
	const lastStatic = segments.findLastIndex((segment) => segment[0] !== ':')

	return new RegExp(
		segments.reduce((pattern, segment, i) => {
			const param = segment.indexOf(':')
			if (param === -1)
				return `${pattern}/(?:${escapeRegExp(segment)}|${escapeRegExp(encodeURI(segment))})(?![^/])`

			const value = `/${escapeRegExp(segment.slice(0, param))}[^/]+`
			if (!segment.endsWith('?')) return pattern + value

			return `${pattern}(?:${value})?${i < lastStatic ? '?' : ''}`
		}, '^')
	)
}

const createParamMountHandler = (
	handle: (request: Request) => unknown,
	rawRoot: string
) => {
	const root = mountRoot(rawRoot)

	return (c: Context) =>
		handle(
			new Request(
				replaceUrlPath(c.request.url, c.path.replace(root, '') || '/'),
				c.request
			)
		)
}

/** Whether a hook can be skipped by a native static response. */
function isEmptyPipelineHook(hook: AnyLocalHook | undefined) {
	if (!hook) return true

	for (const key in hook) {
		if (key === 'detail' || key === 'tags' || key === 'error') continue

		const value = (hook as any)[key]
		if (
			value !== undefined &&
			value !== false &&
			(!Array.isArray(value) || value.length)
		)
			return false
	}

	return true
}

function mapStaticValue(
	adapter: ElysiaAdapter,
	rootHeaders: Record<string, string> | undefined,
	value: unknown,
	native?: boolean
) {
	const response = adapter.response
	const map = native ? response.map : undefined
	const set = {
		headers: rootHeaders
			? Object.assign(nullObject(), rootHeaders)
			: nullObject()
	}
	const fn = native ? map! : response.map
	const mapped =
		fn === mapResponse
			? mapResponse(value, set, null!)
			: Reflect.apply(fn, response, [value, set])

	if (!(mapped instanceof Response)) return

	// Bun infers a string body's MIME only on the wire, and a per-request merge
	// re-wraps the body as a stream (octet-stream), so state it, also inside
	// a `status()` wrapper
	const body = value instanceof ElysiaStatus ? value.response : value
	if (
		(typeof body === 'string' ||
			typeof body === 'number' ||
			typeof body === 'boolean') &&
		!mapped.headers.has('content-type')
	)
		mapped.headers.set('content-type', 'text/plain;charset=utf-8')

	return mapped
}

export function buildNativeStaticResponse(
	route: InternalRoute,
	root: AnyElysia
) {
	const handler = route[2]

	if (
		typeof handler === 'function' ||
		handler instanceof Error ||
		handler instanceof Promise
	)
		return

	const frozenRoot = frozenRootOf(root)
	const adapter = frozenRoot['~config']?.adapter ?? defaultAdapter
	const hook =
		route[4] !== undefined ||
		route[5] !== undefined ||
		route[6] !== undefined
			? composeRouteHook(
					route[3],
					route[4],
					route[5] as any,
					route[6] as any,
					root,
					route[7]
				)
			: undefined

	if (!isEmptyPipelineHook(hook)) return
	// `isEmptyPipelineHook` skips `error`: a registered class instance must
	// reach `compileHandler`, which throws it.
	if (
		returnedErrorClasses(hook as any)?.some(
			(C) => handler instanceof (C as any)
		)
	)
		return

	const rootHeaders = frozenRoot['~ext']?.headers
	if (handler instanceof Response && !rootHeaders) return handler

	return mapStaticValue(adapter, rootHeaders, handler, true)
}

export function compileHandler(
	route: InternalRoute,
	root: AnyElysia,
	liveOnly: boolean = false
): CompiledHandler {
	let [
		method,
		path,
		handler,
		instance,
		localHook,
		appHook,
		inheritedChain,
		macroScope
	] = route

	const frozenRoot = frozenRootOf(root)
	const adapter = frozenRoot['~config']?.adapter ?? defaultAdapter

	const mountMeta =
		typeof handler === 'function' ? (handler as any)['~mount'] : undefined
	if (mountMeta) {
		const { handle, suffixLen } = mountMeta
		const rawRoot = suffixLen ? path.slice(0, -suffixLen) : path

		handler = rawRoot.includes(':')
			? createParamMountHandler(handle, rawRoot)
			: createMountHandler(handle, rawRoot, encodeURI(rawRoot))
	}

	const reconstructed = liveOnly
		? undefined
		: getHandler(frozenRoot['~programId'], method, path)
	// not captured: use none of the build's artifacts
	if (!reconstructed) liveOnly ||= hasProgram(frozenRoot['~programId'])

	const hook =
		localHook || appHook || inheritedChain
			? composeRouteHook(
					instance,
					localHook,
					appHook as any,
					inheritedChain as any,
					root,
					macroScope,
					!reconstructed
				)
			: undefined

	if (hook) {
		promoteDerive(hook)
		runIntrospect(hook)

		// before toArray: a bare `.parser()` name must end up as [fn]
		const namedParsers = frozenRoot['~ext']?.parser
		if (namedParsers && hook.parse) {
			const resolve = (p: any) =>
				typeof p === 'string' && p in namedParsers ? namedParsers[p] : p

			hook.parse = Array.isArray(hook.parse)
				? (hook.parse as any[]).map(resolve)
				: (resolve(hook.parse) as any)
		}

		for (const name of routeEvents) toArray(name, hook)
		toArray('handler', hook)
	}

	const buildValidator = () =>
		hook
			? Reconstruct.validator(hook as any, root, method, path, liveOnly)
			: undefined

	const errorClasses = returnedErrorClasses(hook as any)

	// A static instance of a registered class throws like a static Error. A
	// handler function never counts, even for a class like `Function`
	if (
		handler instanceof Error ||
		(typeof handler !== 'function' &&
			errorClasses?.some((C) => handler instanceof (C as any)))
	)
		handler = throwsOnCall(handler)
	else if (handler instanceof Promise) {
		const promised = handler
		handler = async () => cloneResponse(await promised)
	} else if (isHTMLBundle(handler)) handler = htmlBundleHandler(method, path)

	// macro `handler` wrappers, latest macro first: fold so it ends outermost
	const wrappers = hook?.handler as Function[] | undefined
	if (wrappers && typeof handler === 'function')
		for (let i = wrappers.length - 1; i >= 0; i--)
			handler = wrappers[i](handler)

	const declaresResponse =
		!!hook &&
		(hook.response != null ||
			!!(hook.schemas as { response?: unknown }[] | undefined)?.some(
				(schema) => schema?.response
			))

	const isHandleFunction = typeof handler === 'function'
	if (
		!isHandleFunction &&
		!(!targetsBun() && isElysiaFile(handler)) &&
		!declaresResponse
	) {
		const mapped = mapStaticValue(
			adapter,
			frozenRoot['~ext']?.headers,
			handler
		)
		if (mapped) handler = mapped
	}

	const isStaticResponse = !isHandleFunction && handler instanceof Response

	if (reconstructed)
		return replayCompiledHandler(
			reconstructed,
			route,
			root,
			method,
			path,
			handler,
			hook,
			adapter,
			buildValidator,
			compileHandler,
			warnAotDrift
		)

	const shape = inAotBuild()
		? getRouteShape()?.(hook, handler, root)
		: undefined

	// fetch-level: registered at any point, but the route hook holds only
	// those added before it, and none once merged with a local hook
	const requestHooks = flattenChainMemoReadonly(
		root,
		root['~hookChain'],
		chainResolver(root)
	)?.request

	// Bare-route fast path.
	if (
		hook === undefined &&
		!requestHooks &&
		// a hook-less route still sees the app-level error classes
		!errorClasses &&
		isHandleFunction &&
		!mountMeta &&
		(method === 'GET' || method === 'HEAD') &&
		!root['~hasTrace'] &&
		!isNotEmpty(frozenRoot['~ext']?.headers)
	) {
		const inline = inlineBareRoute(handler as Function, adapter)
		if (inline) {
			inline['~light'] = 2
			inline['~handler'] = handler as Function
			return inline
		}
	}

	const state = describeRoute({
		method,
		handler,
		root,
		adapter,
		hook,
		requestHooks,
		buildValidator,
		isHandleFunction,
		isStaticResponse
	})

	return compileHandlerJit({
		method,
		path,
		handler,
		root: frozenRoot as AnyElysia,
		errorRoot: root,
		hook,
		adapter,
		isHandleFunction,
		isStaticResponse,
		errorClasses,
		state,
		shape
	})
}
