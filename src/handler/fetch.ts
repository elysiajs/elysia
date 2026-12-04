import decodeComponent from 'deuri'

import { defaultAdapter } from '../adapter/constants'

import type { AnyElysia } from '../base'
import {
	emptyResponse,
	getNotFoundBody,
	getNotFound,
	drainDisposables,
	forwardError,
	forwardErrorOf,
	returnedErrorClasses
} from './utils'

import { createContext, type Context } from '../context'
import { origin } from '../adapter/origin'
import { createErrorHandler, maskedResponse, signFailed } from './error'
import { compileCookieConfig } from '../cookie/config'
import { signCookieValues } from '../cookie/utils'
import { frozenRootOf } from '../generation'
import { flattenChain, nullObject, isNotEmpty, authorityEnd } from '../utils'
import { handleSet, hput, materializeSetHeaders } from '../adapter/utils'
import { InternalServerError, NotFound, PROBLEM_JSON } from '../error'

import type { AppHook, CompiledHandler, MaybePromise } from '../types'
import type { Server } from '../universal/server'

function extractPath(url: string, context: any) {
	const s = url.indexOf('/', authorityEnd(url))
	const q = (context.qi = url.indexOf('?', s))

	return (context.path = q === -1 ? url.slice(s) : url.substring(s, q))
}

// Default 404 that still emits `Elysia.headers` defaults / hook-set headers + cookies.
function notFound(context: Context): Response {
	const set = context.set

	if (set.cookie || isNotEmpty(set.headers)) {
		handleSet(set)

		hput(materializeSetHeaders(set), 'content-type', PROBLEM_JSON, 1)

		return new Response(getNotFoundBody(), {
			status: 404,
			headers: set.headers as any
		})
	}

	return getNotFound()
}

function decodeParams(params: Record<string, string>) {
	for (const key in params) {
		const value = params[key]
		if (value.indexOf('%') !== -1)
			params[key] =
				decodeComponent(value.replace(/%(?=2f|5c)/gi, '%25')) ?? value
	}

	return params
}

function createListenedContext(app: AnyElysia) {
	const Context = createContext(app)
	const hoc = app['~ext']?.hoc
	const origins = app['~ext']?.hocOrigin

	if (!hoc || !origins) return Context

	const listeners: ((context: Context) => unknown)[] = []
	for (let i = 0; i < hoc.length; i++) {
		const origin = origins[i]
		const listener =
			typeof origin === 'object' && origin.wrap === hoc[i]
				? origin.context
				: undefined

		if (listener && !listeners.includes(listener)) listeners.push(listener)
	}

	if (!listeners.length) return Context

	return function (request: Request) {
		const context = new Context(request)

		for (let i = 0; i < listeners.length; i++)
			try {
				listeners[i](context)
			} catch (error) {
				console.error(error)
			}

		return context
	} as unknown as typeof Context
}

type ErrorHandler = ReturnType<typeof createErrorHandler>

// afterResponse reads the status sent
function sent(
	context: Context,
	afterResponse: ((context: Context, status?: number) => void) | undefined,
	response: Response
) {
	try {
		if (response instanceof Response) context.set.status = response.status
	} catch {}
	afterResponse?.(context)

	return response
}

// what the error handler throws or rejects with is masked, once
function finalizeError(
	context: Context,
	handleError: ErrorHandler,
	afterResponse: ((context: Context, status?: number) => void) | undefined,
	error: Error,
	sign?: (set: Context['set']) => unknown,
	result?: unknown,
	step?: 1 | 2
) {
	let response: Response | Promise<Response>
	try {
		response = handleError(context, error, sign, result, step) as
			| Response
			| Promise<Response>
	} catch (thrown) {
		response = maskedResponse(context, thrown)
	}

	return response instanceof Promise
		? response.then(
				(response) => sent(context, afterResponse, response),
				(thrown) =>
					sent(
						context,
						afterResponse,
						maskedResponse(context, thrown)
					)
			)
		: sent(context, afterResponse, response)
}

const catchError =
	(
		context: Context,
		handleError: ErrorHandler,
		afterResponse: ((context: Context, status?: number) => void) | undefined
	) =>
	(error: Error) =>
		finalizeError(context, handleError, afterResponse, error)

function dispatchResult(
	result: unknown,
	context: Context,
	handleError: ErrorHandler,
	afterResponse: ((context: Context, status?: number) => void) | undefined
): MaybePromise<Response> {
	if (result instanceof Promise)
		return result.catch(
			catchError(context, handleError, afterResponse)
		) as Promise<Response>

	if (typeof (result as any)?.then === 'function')
		return Promise.resolve(result).catch(
			catchError(context, handleError, afterResponse)
		) as Promise<Response>

	return result as Response
}

function findRoute(
	context: Context,
	request: Request,
	map: NonNullable<AnyElysia['~map']>,
	router: NonNullable<AnyElysia['~router']>,
	// a 404 isn't a route: the app's whole current chain answers it
	onNotFound: (context: Context) => MaybePromise<Response>,
	// a matched route's own lane, see `failRoute`
	handleError: ErrorHandler,
	afterResponse: ((context: Context, status?: number) => void) | undefined,
	strictPath: boolean,
	hasWS: boolean | undefined,
	hasDynamicWS: boolean | undefined,
	app: AnyElysia
) {
	const path = context.path
	const method = request.method

	// `map['WS']` is read before `method` is compared: without WS routes JSC
	// compiles this never-taken branch to a bare exit, see `methodMap` below
	if (hasWS) {
		const wsMap = map['WS']

		if (method === 'GET') {
			// '/' by id, see `methodMap` below
			const handler =
				path.length === 1 && path === '/' ? wsMap?.['/'] : wsMap?.[path]
			const found =
				handler === undefined && hasDynamicWS
					? router?.find('WS', path)
					: undefined

			if (handler !== undefined || found) {
				const upgrade = request.headers.get('upgrade')
				if (upgrade && upgrade.toLowerCase() === 'websocket') {
					if (handler)
						return dispatchResult(
							handler(context),
							context,
							handleError,
							afterResponse
						)

					context.params =
						path.indexOf('%') === -1
							? found!.params
							: decodeParams(found!.params)

					return dispatchResult(
						(found!.store as CompiledHandler)(context),
						context,
						handleError,
						afterResponse
					)
				}
			}
		}
	}

	const methodMap = map[method]
	let handler: CompiledHandler | number | undefined

	// wait until next version of Bun update WebKit
	// @see https://bugs.webkit.org/show_bug.cgi?id=323839
	if (path.length > 1) {
		handler = methodMap?.[path]

		if (!handler) {
			if (!strictPath && path.charCodeAt(path.length - 1) === 47) {
				const loose = path.slice(0, -1)
				// `//` leaves '/': a 1-char `loose` gets its own site too
				handler =
					loose.length > 1 ? methodMap?.[loose] : methodMap?.[path[0]]

				if (!handler) {
					const anyMap = map['*']
					handler = anyMap?.[path] ?? anyMap?.[loose]
				}
			} else handler = map['*']?.[path]
		}
	} else handler = methodMap?.[context.path] || map['*']?.[path]

	if (handler)
		return dispatchResult(
			// a number is a lazy route's encoded index, see `~map`
			typeof handler === 'number'
				? app['~dispatch'](~handler, context)
				: handler(context),
			context,
			handleError,
			afterResponse
		)

	const found = router?.find(method, path) ?? router?.find('*', path)

	if (found) {
		context.params =
			path.indexOf('%') === -1 ? found.params : decodeParams(found.params)

		const store = found.store
		const dynamic = typeof store === 'number' ? undefined : store

		return dispatchResult(
			dynamic
				? dynamic(context)
				: app['~dispatch'](store as number, context),
			context,
			handleError,
			afterResponse
		)
	}

	return onNotFound(context)
}

export function createFetchHandler(
	app: AnyElysia
): (request: Request) => MaybePromise<Response> {
	const Context = createListenedContext(app)
	const map = app['~map']! ?? nullObject()
	const router = app['~router']!
	const hasWS = !!app['~hasWS']
	const hasDynamicWS = hasWS && !!app['~hasDynamicWS']
	const strictPath = !!app['~config']?.strictPath

	const hook = flattenChain(app['~hookChain'])
	// read once: a closure capturing `hook` keeps the whole root chain alive
	const errorHooks = hook?.error
	const requestHooks = hook?.request
	const afterResponseHooks = hook?.afterResponse
	const mapResponseHooks = hook?.mapResponse as
		| ((context: Context) => unknown)[]
		| undefined
	const traceHandlers = hook?.trace as
		| ((context: any) => unknown)[]
		| undefined
	const hasError = !!errorHooks

	const abortSignal = app['~config']?.abortSignal !== false

	/**
	 * Arm `context['~sig']` unless this request is provably the untouched
	 * `Request` the Bun adapter received, in which case materializing
	 * `request.signal` is deferred to the first suspension
	 * @see `../adapter/origin`
	 *
	 * Anything without provenance, `app.handle`, every non-Bun adapter, or a
	 * `.wrap()` HOC that substituted or delayed the request, falls back to
	 * today's eager behaviour
	 */
	const armEager = (request: Request, context: Context) => {
		if (!abortSignal || request === origin.request) return false

		return ((context as any)['~sig'] = request.signal).aborted
	}

	/**
	 * Peek after each callback. The actual await branch arms deferred requests;
	 * immediate callbacks must not materialize a signal just for this check.
	 */
	const armedAbort = (context: Context) =>
		abortSignal && (context as any)['~sig']?.aborted === true

	const baseMapResponse = (app['~config']?.adapter ?? defaultAdapter).response
		.map as (
		response: unknown,
		set: Context['set'],
		request?: Request,
		owned?: boolean
	) => unknown

	function finalMap(
		response: unknown,
		set: Context['set'],
		request: Request | undefined,
		sign: ((set: Context['set']) => unknown) | undefined
	) {
		if (!sign)
			return baseMapResponse(response, set, request, true)

			// a body can write while it is mapped, signed again in `handleSet`
		;(set as { '~sign'?: Function })['~sign'] = sign

		let pending: any
		try {
			pending = sign(set)
		} catch {}

		return pending
			? pending.then(
					() => baseMapResponse(response, set, request, true),
					() => baseMapResponse(response, set, request, true)
				)
			: baseMapResponse(response, set, request, true)
	}

	const plainMap = (
		response: unknown,
		set: Context['set'],
		context: Context,
		sign?: (set: Context['set']) => unknown
	) => finalMap(response, set, context.request, sign)

	function mapWithHooks(
		mapResponseHooks: ((context: Context) => unknown)[],
		// a matched route's chain stops once its request aborted, as compiled
		abort: boolean,
		response: unknown,
		set: Context['set'],
		context: Context,
		sign?: (set: Context['set']) => unknown
	) {
		;(context as { responseValue?: unknown }).responseValue = response

		const request = context.request
		const aborted = () => abort && armedAbort(context)
		const done = (value: unknown) =>
			aborted()
				? (emptyResponse.clone() as Response)
				: finalMap(value, set, request, sign)

		const run = (i: number): unknown => {
			for (; i < mapResponseHooks.length; i++) {
				if (aborted()) return emptyResponse.clone()

				const result = mapResponseHooks[i](context)

				if (typeof (result as any)?.then === 'function') {
					if (abort) (context as any)['~sig'] ??= request.signal

					// eslint-disable-next-line sonarjs/function-inside-loop -- promise continuation for the hook at index i
					return Promise.resolve(result).then((resolved) =>
						resolved === undefined ? run(i + 1) : done(resolved)
					)
				}

				if (result !== undefined) return done(result)
			}

			return done(response)
		}

		return run(0)
	}

	const mapResponse = mapResponseHooks?.length
		? mapWithHooks.bind(null, mapResponseHooks, false)
		: plainMap

	const allowUnsafe = app['~config']?.allowUnsafeValidationDetails
	const handleError = createErrorHandler(
		errorHooks,
		mapResponse as any,
		allowUnsafe,
		!mapResponseHooks?.length
	)

	const handleRouteError =
		errorHooks || mapResponseHooks?.length
			? createErrorHandler(undefined, plainMap as any, allowUnsafe)
			: handleError

	const rootCookie = frozenRootOf(app)['~config']?.cookie
	let rootCookieConfig: ReturnType<typeof compileCookieConfig> | undefined
	if (rootCookie?.sign)
		try {
			rootCookieConfig = compileCookieConfig(undefined, rootCookie)
		} catch {
			rootCookieConfig = {
				...compileCookieConfig(undefined, {
					...rootCookie,
					secrets: '~'
				}),
				globalSecrets: undefined
			}
		}

	const rootSign = rootCookieConfig?.hasSign
		? (set: Context['set']) =>
				set.cookie &&
				signCookieValues(set.cookie, rootCookieConfig!, set)
		: undefined

	const hasTrace = !!traceHandlers?.length

	const traceProvider = hasTrace
		? app['~resolvedCapability']('trace')!
		: undefined

	const tracePhases = hasTrace
		? traceProvider!.unionTracePhases(
				traceHandlers as unknown as Function[]
			)
		: null

	const traceRequestPhase =
		hasTrace && (tracePhases === null || tracePhases.has('request'))

	const traceAfterResponsePhase =
		hasTrace && (tracePhases === null || tracePhases.has('afterResponse'))

	if (
		(traceRequestPhase || traceAfterResponsePhase) &&
		typeof traceProvider!.requestLane !== 'function'
	)
		throw new Error(
			'[Elysia] the trace capability comes from an older elysia copy without request/afterResponse tracing: install a single elysia version'
		)

	const tracerFactories = hasTrace
		? traceHandlers!.map((fn) => traceProvider!.createTracer(fn as any))
		: undefined

	const traceAR = traceAfterResponsePhase
		? traceProvider!.afterResponseBracket(tracerFactories!)
		: undefined

	const afterResponse = (
		context: Context,
		status?: number,
		// `null` on a matched route's lane: its own are compiled into it
		afterResponses:
			| AppHook['afterResponse']
			| null
			| undefined = afterResponseHooks
	) => {
		if ((context as any)._arf) return

		const queue = (context as any)['~afterResponse'] as
			| ((context: Context) => unknown)[]
			| undefined
		if (
			!afterResponses?.length &&
			!traceAR &&
			!queue?.length &&
			!(context as any)['~dispose']
		)
			return
		;(context as any)._arf = true
		if (status !== undefined) context.set.status = status

		queueMicrotask(async () => {
			if (afterResponses?.length || queue?.length)
				materializeSetHeaders(context.set)

			const end = traceAR?.(context, afterResponses)

			if (afterResponses)
				for (let i = 0; i < afterResponses.length; i++)
					try {
						await afterResponses[i](context as any)
					} catch (e) {
						console.error(e)
					}

			const deferred = (context as any)['~afterResponse'] as
				| ((context: Context) => unknown)[]
				| undefined

			if (deferred) {
				const total = deferred.length

				for (let i = 0; i < total; i++)
					try {
						await deferred[i](context)
					} catch (e) {
						console.error(e)
					}
			}

			// derive values are released after the user's own callbacks
			await drainDisposables(context)

			end?.()
		})
	}

	const fail = (
		context: Context,
		error: Error,
		sign: ((set: Context['set']) => unknown) | undefined = rootSign
	) => finalizeError(context, handleError, afterResponse, error, sign)

	const routeAfterResponse = (context: Context, status?: number) =>
		afterResponse(context, status, null)

	// what a matched route throws: before routing, `fail`
	const failRoute: typeof fail = (context, error, sign) =>
		finalizeError(
			context,
			handleRouteError,
			routeAfterResponse,
			error,
			sign
		)

	const routeHandlers = new WeakMap<object, ErrorHandler>()

	app['~finalizeError'] = (
		context,
		error,
		sign,
		wholeChain,
		route,
		result,
		step
	) => {
		if (wholeChain) return fail(context, error, sign)
		if (!route) return failRoute(context, error, sign)

		let handle = routeHandlers.get(route)
		if (!handle) {
			handle = createErrorHandler(
				route.error?.length ? (route.error as any) : undefined,
				(route.mapResponse?.length
					? mapWithHooks.bind(
							null,
							route.mapResponse as any,
							abortSignal
						)
					: plainMap) as any,
				allowUnsafe
			)

			routeHandlers.set(route, handle)
		}

		return finalizeError(
			context,
			handle,
			route.runAfterResponse
				? (context) =>
						afterResponse(
							context,
							undefined,
							route.runAfterResponse as AppHook['afterResponse']
						)
				: routeAfterResponse,
			error,
			sign,
			result,
			step
		)
	}

	const onNotFound = (context: Context) => {
		if (hasError) return fail(context, new NotFound())

		// the plain 404, signed as the error lane signs, see `rootSign`
		if (rootSign && context.set.cookie)
			return finalizeError(
				context,
				handleRouteError,
				afterResponse,
				new NotFound(),
				rootSign
			)

		afterResponse(context, 404)
		return notFound(context)
	}

	// an onRequest answer, see `rootSign`
	const signedEarly: typeof mapResponse | undefined =
		rootSign &&
		((response, set, context) => {
			const checked = (r: unknown) =>
				signFailed(set) ? fail(context, new InternalServerError()) : r
			const mapped = mapResponse(response, set, context, rootSign)

			return typeof (mapped as any)?.then === 'function'
				? Promise.resolve(mapped).then(checked)
				: checked(mapped)
		})

	// an answer with no cookie yet still takes the signer: its body can
	// write one while it is mapped
	const mapEarly: typeof mapResponse = signedEarly ?? mapResponse

	// an error an onRequest hook returns is a thrown one, as in the route lanes
	const earlyErrorClasses = returnedErrorClasses({ error: errorHooks })
	const forwardEarly = earlyErrorClasses
		? forwardErrorOf(earlyErrorClasses)
		: forwardError

	if (traceRequestPhase)
		return traceProvider!.requestLane({
			Context,
			onRequests: requestHooks,
			tracerFactories: tracerFactories!,
			abortSignal,
			armEager,
			armedAbort,
			extractPath,
			// a provider older than this core has no `forward` to call
			mapResponse: (response, set, context) =>
				mapEarly(forwardEarly(response), set, context),
			forward: forwardEarly,
			afterResponse,
			fail,
			failRoute,
			route: (context, request) =>
				findRoute(
					context,
					request,
					map,
					router,
					onNotFound,
					handleRouteError,
					routeAfterResponse,
					strictPath,
					hasWS,
					hasDynamicWS,
					app
				)
		})

	if (requestHooks) {
		const onRequests = requestHooks

		const respond = (context: Context, result: unknown) => {
			const response = mapEarly(result, context.set, context) as
				| Response
				| PromiseLike<Response>

			// an adapter may map to any thenable, not only a native Promise
			if (typeof (response as any)?.then === 'function')
				return Promise.resolve(response).then(
					(response) => {
						afterResponse(context)
						return response
					},
					(error) => fail(context, error)
				)

			afterResponse(context)
			return response as Response
		}

		const run = (
			context: Context,
			request: Request,
			i: number
		): MaybePromise<Response> => {
			let routed = false
			try {
				for (; i < onRequests.length; i++) {
					const result = onRequests[i](context)

					// a pending hook is awaited even when the request aborted, so
					// its rejection reaches `fail` instead of going unhandled
					if (typeof (result as any)?.then === 'function')
						return resume(context, request, i, result as any)

					if (abortSignal && (context as any)['~sig']?.aborted)
						return emptyResponse.clone() as Response

					if (result !== undefined)
						return respond(context, forwardEarly(result))
				}

				routed = true
				return findRoute(
					context,
					request,
					map,
					router,
					onNotFound,
					handleRouteError,
					routeAfterResponse,
					strictPath,
					hasWS,
					hasDynamicWS,
					app
				)
			} catch (error) {
				return (routed ? failRoute : fail)(context, error as Error)
			}
		}

		const resume = (
			context: Context,
			request: Request,
			i: number,
			pending: PromiseLike<unknown>
		) => {
			if (abortSignal) (context as any)['~sig'] ??= request.signal

			return Promise.resolve(pending).then(
				(result) => {
					if (armedAbort(context))
						return emptyResponse.clone() as Response

					if (result === undefined)
						return run(context, request, i + 1)

					try {
						return respond(context, forwardEarly(result))
					} catch (error) {
						return fail(context, error as Error)
					}
				},
				(error) => fail(context, error as Error)
			)
		}

		return (
			request: Request,
			server?: Server | null
		): MaybePromise<Response> => {
			const context = new Context(request)
			materializeSetHeaders(context.set)
			if (armEager(request, context))
				return emptyResponse.clone() as Response

			extractPath(request.url, context)
			context.server = server ?? null

			return run(context, request, 0)
		}
	}

	return (
		request: Request,
		server?: Server | null
	): MaybePromise<Response> => {
		const context = new Context(request)

		extractPath(request.url, context)
		context.server = server ?? null

		try {
			return findRoute(
				context,
				request,
				map,
				router,
				onNotFound,
				handleRouteError,
				routeAfterResponse,
				strictPath,
				hasWS,
				hasDynamicWS,
				app
			)
		} catch (error) {
			return failRoute(context, error as Error)
		}
	}
}

export function applyHoc(
	app: AnyElysia,
	fetch: (request: Request, ...rest: any[]) => MaybePromise<Response>
): (request: Request, ...rest: any[]) => MaybePromise<Response> {
	const hoc = app['~ext']?.hoc
	if (!hoc?.length) return fetch

	let handler = fetch
	for (let i = hoc.length - 1; i >= 0; i--) handler = hoc[i](handler, app)

	return handler
}
