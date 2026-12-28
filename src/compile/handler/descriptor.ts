import type { AnyElysia } from '../../base'
import type { ElysiaAdapter } from '../../adapter'
import {
	clearSucroseCache,
	mergeInference,
	sucrose,
	type Sucrose
} from '../../sucrose'

import type { RouteValidator } from '../../validator/route'
import type { Validator } from '../../validator'

import type { CompiledCookieConfig } from '../../cookie/config'
import { hasSyncHmac } from '../../cookie/utils'

import type { TraceEvent } from '../../trace'
import { inAotBuild } from '../aot'
import { recordJitProbe } from '../jit-probe'
import { defaultAdapter } from '../../adapter/constants'
import { Reconstruct } from './reconstruct'

import {
	frozenRootOf,
	isArray,
	isAsyncFunction,
	isAsyncLifecycle,
	isNotEmpty,
	list,
	mayReturnPromise,
	resetMayReturnPromiseCache,
	resolvedTraceOf,
	traceCapabilityRequired,
	type CompactBeforeHandlePrefix
} from '../../utils'
import type { AnyLocalHook, AppHook, MaybeArray } from '../../types'

export interface RouteDescriptor {
	handlerKind: 'function' | 'response' | 'static-value'
	async: boolean
	/**
	 * `async` only on a maybe-promise: compiled as a sync route that hands
	 * off to an async tail at the first thenable
	 */
	tail: boolean
	responseMode:
		| 'compact'
		| 'default-headers'
		| 'set'
		| 'set-with-default-headers'

	// lifecycle presence
	hasBeforeHandle: boolean
	hasAfterHandle: boolean
	hasMapResponse: boolean
	hasAfterResponse: boolean
	hasErrorHook: boolean
	hasResponseValidator: boolean
	hasTrace: boolean
	traceCount: number
	hasLifecycleHook: boolean

	hasBody: boolean

	// per-slot validator asyncness
	bodyValiIsAsync: boolean
	headersValiIsAsync: boolean
	paramsValiIsAsync: boolean
	queryValiIsAsync: boolean
	cookieValiIsAsync: boolean
	responseValiAsync: boolean

	// cookie
	hasCookieSign: boolean
	syncCookieSign: boolean
	asyncCookieSign: boolean
	lazyCookieVerify: boolean

	// async + sync fast-path facts
	handlerIsAsync: boolean
	callHandlerSyncOnAsync: boolean
	syncErrorHook: boolean
	syncAfterResponse: boolean
}

// Non-serialisable artifacts the JIT still needs, bundled with the descriptor.
export interface RouteCompileState {
	descriptor: RouteDescriptor
	s: [
		vali: RouteValidator<any> | undefined,
		inference: Sucrose.Inference,
		cookieConfig: CompiledCookieConfig | undefined,
		// the route reads or validates cookie: it gets a jar, not only a signer
		needsCookie: boolean,
		// a handler or hook can write `set.cookie`: `set` effects without the
		// response validator, recorded at AOT capture for the jar stub
		canSetCookie: boolean,
		// nothing reads `path`, or `request` after the response: Bun drops an
		// unread url by then. Error hooks don't count, see `applyErrorStatus`
		light: boolean,
		beforeHandlePrefix: CompactBeforeHandlePrefix | undefined,
		tracePhases: ReadonlySet<TraceEvent> | null,
		hasAnyPhase: boolean,
		traceHandleOn: boolean
	]
}

// Lives here, not in base, so strip mode's descriptor stub keeps sucrose tree-shakeable
export function releaseAnalysisCaches() {
	clearSucroseCache()
	resetMayReturnPromiseCache()
}

const lifecycleMayReturnPromise = (
	handlers: MaybeArray<Function> | undefined
) => (handlers ? list(handlers).some(mayReturnPromise) : false)

const compactPrefixMeta = new WeakMap<
	CompactBeforeHandlePrefix,
	[Sucrose.Inference, boolean]
>()

function analyzeCompactPrefix(
	prefix: CompactBeforeHandlePrefix
): [Sucrose.Inference, boolean] {
	let value = compactPrefixMeta.get(prefix)
	if (value) return value

	const pending: CompactBeforeHandlePrefix[] = []
	let current: CompactBeforeHandlePrefix | undefined = prefix

	while (current) {
		value = compactPrefixMeta.get(current)
		if (value) break

		pending.push(current)
		current = current.previous
	}

	for (let i = pending.length - 1; i >= 0; i--) {
		const item = pending[i]!
		const next = sucrose(undefined, { beforeHandle: item.added as any })
		value = [
			value ? mergeInference(value[0], next) : next,
			value?.[1] || item.added.some(mayReturnPromise)
		]
		compactPrefixMeta.set(item, value)
	}

	return value!
}

const pipelineHooks = [
	'beforeHandle',
	'transform',
	'afterHandle',
	'mapResponse'
] as const

const isAsyncValidator = (vali: Validator | undefined) =>
	(vali?.isAsync ?? true) || vali?.mayReturnPromise === true

export function describeRoute(
	method: string,
	handler: unknown,
	root: AnyElysia,
	adapter: ElysiaAdapter,
	hook: AnyLocalHook | undefined,
	requestHooks: AppHook['request'] | undefined,
	buildValidator: () => RouteValidator<any> | undefined,
	isHandleFunction: boolean,
	isStaticResponse: boolean
): RouteCompileState {
	const vali = buildValidator()
	const beforeHandlePrefix = (hook as any)?.['~beforeHandlePrefix'] as
		| CompactBeforeHandlePrefix
		| undefined
	const prefixMeta = beforeHandlePrefix
		? analyzeCompactPrefix(beforeHandlePrefix)
		: undefined

	recordJitProbe('sucrose')

	const infer = (lifeCycle: Sucrose.LifeCycle | undefined) => {
		const inferred = sucrose(handler as any, lifeCycle)

		return prefixMeta ? mergeInference(inferred, prefixMeta[0]) : inferred
	}

	let inference = infer(hook as Sucrose.LifeCycle)
	let beforeError =
		(inference.url || inference.request || inference.set) && hook?.error
			? infer({ ...(hook as Sucrose.LifeCycle), error: undefined })
			: inference

	// `set` reaches the route; `url`/`afterResponse`/`request` decide `~light`
	// so the Bun native lane only skips `request.url` when `onRequest` does too
	if (requestHooks) {
		const req = sucrose(undefined, { request: requestHooks })
		if (req.set) {
			if (!inference.set) inference = { ...inference, set: true }
			if (!beforeError.set) beforeError = { ...beforeError, set: true }
		}
		if (
			(req.url && !beforeError.url) ||
			(req.afterResponse && !beforeError.afterResponse) ||
			(req.request && !beforeError.request)
		)
			beforeError = {
				...beforeError,
				url: beforeError.url || req.url,
				afterResponse: beforeError.afterResponse || req.afterResponse,
				request: beforeError.request || req.request
			}
	}

	const parseLength = isArray(hook?.parse) ? hook.parse.length : 0
	const parseFirst = isArray(hook?.parse) ? hook.parse[0] : hook?.parse
	const hasMergeBody = !!(hook as any)?.schemas?.some((s: any) => s?.body)

	const bodylessMethod = method === 'GET' || method === 'HEAD'
	const hasBody =
		!!hook?.body ||
		hasMergeBody ||
		(!bodylessMethod &&
			(parseLength > 0 || inference.body) &&
			parseFirst !== 'none')

	const valiAsync = (v: Validator | undefined) => !!v && isAsyncValidator(v)
	const bodyValiIsAsync = hasBody && isAsyncValidator(vali?.body)
	const headersValiIsAsync = valiAsync(vali?.headers)
	const paramsValiIsAsync = valiAsync(vali?.params)
	const queryValiIsAsync = valiAsync(vali?.query)
	const cookieValiIsAsync = valiAsync(vali?.cookie)
	const anySlotAsync =
		headersValiIsAsync ||
		paramsValiIsAsync ||
		queryValiIsAsync ||
		cookieValiIsAsync

	const anySlotHardAsync =
		(!!vali?.headers && vali.headers.isAsync !== false) ||
		(!!vali?.params && vali.params.isAsync !== false) ||
		(!!vali?.query && vali.query.isAsync !== false) ||
		cookieValiIsAsync

	const needsCookie = !!vali?.cookie || !!inference.cookie
	// a hook or handler can write `set.cookie` without reading `cookie`: a
	// signing config still signs what it writes, the route just gets no jar
	let cookieConfig =
		needsCookie || frozenRootOf(root)['~config']?.cookie?.sign
			? Reconstruct.cookie(hook as any, root)
			: undefined
	if (!needsCookie && !cookieConfig?.hasSign) cookieConfig = undefined

	const hasCookieSign = !!cookieConfig?.hasSign

	const syncCookieSign = hasCookieSign && hasSyncHmac && !inAotBuild()
	const asyncCookieSign = hasCookieSign && !syncCookieSign

	const lazyCookieVerify =
		syncCookieSign && cookieConfig?.verify === 'lazy' && !vali?.cookie

	const hasErrorHook = !!hook?.error?.length
	const hasStaticAfterResponse = !!hook?.afterResponse?.length
	const hasAfterResponse = hasStaticAfterResponse || !!inference.afterResponse
	const hasBeforeHandle =
		!!beforeHandlePrefix?.length || !!hook?.beforeHandle?.length
	const hasAfterHandle = !!hook?.afterHandle?.length
	const hasMapResponse = !!hook?.mapResponse?.length
	const hasResponseValidator = !!vali?.response
	const traceHandlers = (hook?.trace as any[] | undefined) ?? undefined
	const hasTrace = !!traceHandlers?.length
	const traceCount = hasTrace ? traceHandlers!.length : 0
	const hasLifecycleHook =
		parseLength > 0 ||
		!!hook?.transform?.length ||
		hasBeforeHandle ||
		hasAfterHandle ||
		hasMapResponse ||
		hasErrorHook ||
		hasAfterResponse

	const traceProvider = hasTrace ? resolvedTraceOf(root) : undefined
	if (hasTrace && !traceProvider) throw new Error(traceCapabilityRequired)

	const tracePhases = hasTrace
		? traceProvider!.unionTracePhases(traceHandlers as Function[])
		: null

	const phaseOn = (phase: TraceEvent) =>
		hasTrace && (tracePhases === null || tracePhases.has(phase))

	const hasAnyPhase =
		hasTrace && (tracePhases === null || tracePhases.size > 0)

	const traceHandleOn = phaseOn('handle')

	const responseValiAsync =
		!!vali?.response && [...vali.response.values()].some(isAsyncValidator)

	const handlerIsAsync =
		isHandleFunction && isAsyncFunction(handler as Function)

	const errorHookForcesAsync =
		hasErrorHook &&
		(hasAfterHandle ||
			hasMapResponse ||
			hasResponseValidator ||
			(isAsyncLifecycle(hook?.error)
				? hasTrace || hasAfterResponse
				: lifecycleMayReturnPromise(hook?.error)))

	const afterResponseForcesAsync =
		(hasStaticAfterResponse && isAsyncLifecycle(hook?.afterResponse)) ||
		(hasAfterResponse &&
			(hasAfterHandle ||
				hasMapResponse ||
				hasResponseValidator ||
				hasErrorHook))

	const traceForcesAsync =
		(traceHandleOn || phaseOn('error') || phaseOn('afterResponse')) &&
		isHandleFunction &&
		!handlerIsAsync &&
		mayReturnPromise(handler as Function)

	const handlerResultObserved =
		isHandleFunction &&
		!handlerIsAsync &&
		(hasResponseValidator || hasAfterHandle || hasMapResponse) &&
		mayReturnPromise(handler as Function)

	const lifecycleForcesAsync =
		!!hook &&
		(!!prefixMeta?.[1] ||
			// frozen code awaits any transform: whether the one it runs with
			// returns a promise cannot be checked without its source
			(!!hook.transform?.length && inAotBuild()) ||
			pipelineHooks.some((k) => lifecycleMayReturnPromise(hook[k])))

	const isAsync =
		hasBody ||
		handlerIsAsync ||
		errorHookForcesAsync ||
		traceForcesAsync ||
		afterResponseForcesAsync ||
		handlerResultObserved ||
		lifecycleForcesAsync ||
		// the jar parses on the signer's promise; without a jar a sync route
		// chains the signer onto its response, a cookie-free one pays no Promise
		(asyncCookieSign && needsCookie) ||
		responseValiAsync ||
		anySlotAsync

	const callHandlerSyncOnAsync =
		isAsync && isHandleFunction && !handlerIsAsync

	// the tail cannot resume inside an error hook's mapResponse chain
	const tail =
		isAsync &&
		!(hasErrorHook && hasMapResponse) &&
		!hasBody &&
		!handlerIsAsync &&
		!asyncCookieSign &&
		!responseValiAsync &&
		!hasTrace &&
		!beforeHandlePrefix?.length &&
		!anySlotHardAsync &&
		(!anySlotAsync ||
			(!hasResponseValidator &&
				(!hasLifecycleHook ||
					root['~config']?.abortSignal === false))) &&
		!(
			hook &&
			(isAsyncLifecycle(hook.error) ||
				pipelineHooks.some((k) => isAsyncLifecycle(hook[k])))
		)

	const syncErrorHook = hasErrorHook && !isAsync && !hasTrace
	const syncAfterResponse =
		hasAfterResponse && !isAsync && !hasTrace && !hasErrorHook

	const handlerKind: RouteDescriptor['handlerKind'] = isHandleFunction
		? 'function'
		: isStaticResponse
			? 'response'
			: 'static-value'

	const writesSet =
		inference.cookie ||
		beforeError.set ||
		needsCookie ||
		hasAfterResponse ||
		hasTrace

	const hasSetEffects = writesSet || hasResponseValidator
	const canSetCookie =
		writesSet ||
		hasErrorHook ||
		hasBeforeHandle ||
		!!hook?.transform?.length ||
		!!(hook as any)?.['~deriveEntries']?.length ||
		adapter.response !== defaultAdapter.response

	const hasDefaultHeaders = isNotEmpty(frozenRootOf(root)['~ext']?.headers)
	const hasDefaultHeaderSink =
		hasDefaultHeaders && !!adapter.response.supportsDefaultHeaderSink

	const responseMode: RouteDescriptor['responseMode'] = hasDefaultHeaderSink
		? hasSetEffects
			? 'set-with-default-headers'
			: 'default-headers'
		: hasSetEffects || hasDefaultHeaders
			? 'set'
			: 'compact'

	const descriptor: RouteDescriptor = {
		handlerKind,
		async: !!isAsync,
		tail: !!tail,
		responseMode,

		hasBeforeHandle,
		hasAfterHandle,
		hasMapResponse,
		hasAfterResponse,
		hasErrorHook,
		hasResponseValidator,
		hasTrace,
		traceCount,
		hasLifecycleHook,

		hasBody,

		bodyValiIsAsync: !!bodyValiIsAsync,
		headersValiIsAsync: !!headersValiIsAsync,
		paramsValiIsAsync: !!paramsValiIsAsync,
		queryValiIsAsync: !!queryValiIsAsync,
		cookieValiIsAsync: !!cookieValiIsAsync,
		responseValiAsync,

		hasCookieSign,
		syncCookieSign,
		asyncCookieSign,
		lazyCookieVerify,

		handlerIsAsync,
		callHandlerSyncOnAsync: !!callHandlerSyncOnAsync,
		syncErrorHook,
		syncAfterResponse
	}

	return {
		descriptor,
		s: [
			vali,
			inference,
			cookieConfig,
			needsCookie,
			canSetCookie,
			!beforeError.url &&
				!beforeError.afterResponse &&
				// any hook may have kept it for `afterResponse`
				!(beforeError.request && hasStaticAfterResponse),
			beforeHandlePrefix,
			tracePhases,
			hasAnyPhase,
			traceHandleOn
		]
	}
}
