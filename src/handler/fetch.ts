import decodeComponent from 'deuri'

import { defaultAdapter } from '../adapter/constants'

import type { AnyElysia } from '../base'
import {
	emptyResponse,
	getNotFoundBody,
	getNotFound,
	drainDeferred,
	drainDisposables,
	forwardError,
	forwardErrorOf,
	returnedErrorClasses
} from './utils'

import { createContext, type Context } from '../context'
import { origin } from '../constants'
import { createErrorHandler, maskedResponse, signFailed } from './error'
import { compileCookieConfig } from '../cookie/config'
import { signCookieValues } from '../cookie/utils'
import {
	flattenChain,
	frozenRootOf,
	nullObject,
	isNotEmpty,
	isThenable,
	authorityEnd
} from '../utils'
import { handleSet, hput, materializeSetHeaders } from '../adapter/utils'
import { InternalServerError, NotFound, PROBLEM_JSON } from '../error'

import type { AppHook, CompiledHandler, MaybePromise } from '../types'
import type { WSMatcher } from '../ws/types'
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
	return isThenable(result)
		? (Promise.resolve(result).catch(
				catchError(context, handleError, afterResponse)
			) as Promise<Response>)
		: (result as Response)
}

function createWSMatcher(
	map: NonNullable<AnyElysia['~map']>,
	router: AnyElysia['~router'],
	hasDynamicWS: boolean,
	handleError: ErrorHandler,
	afterResponse: (context: Context, status?: number) => void
): WSMatcher {
	return (context, request, path, method) => {
		if (method !== 'GET') return

		const wsMap = map['WS']
		// '/' by id, see `methodMap` in `findRoute`
		const handler =
			path.length === 1 && path === '/' ? wsMap?.['/'] : wsMap?.[path]
		const found =
			handler === undefined && hasDynamicWS
				? router?.find('WS', path)
				: undefined

		if (handler === undefined && !found) return

		const upgrade = request.headers.get('upgrade')
		if (!upgrade || upgrade.toLowerCase() !== 'websocket') return

		if (handler)
			return dispatchResult(
				(handler as CompiledHandler)(context),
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
	matchWS: WSMatcher | undefined,
	app: AnyElysia
) {
	const path = context.path
	const method = request.method

	if (matchWS) {
		const ws = matchWS(context, request, path, method)
		if (ws !== undefined) return ws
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

	let result: unknown
	if (handler)
		result =
			// a number is a lazy route's encoded index, see `~map`
			typeof handler === 'number'
				? app['~dispatch'](~handler, context)
				: handler(context)
	else {
		const found = router?.find(method, path) ?? router?.find('*', path)
		if (!found) return onNotFound(context)

		context.params =
			path.indexOf('%') === -1 ? found.params : decodeParams(found.params)

		const store = found.store
		result =
			typeof store === 'number'
				? app['~dispatch'](store, context)
				: store(context)
	}

	return dispatchResult(result, context, handleError, afterResponse)
}

type BaseMapResponse = (
	response: unknown,
	set: Context['set'],
	request?: Request,
	owned?: boolean
) => unknown

const empty = () => emptyResponse.clone() as Response

function finalMap(
	app: AnyElysia,
	response: unknown,
	set: Context['set'],
	context: Context,
	sign?: (set: Context['set']) => unknown
) {
	const baseMapResponse = (app['~config']?.adapter ?? defaultAdapter).response
		.map as BaseMapResponse
	const request = context.request
	if (!sign) return baseMapResponse(response, set, request, true)

	// a body can write while it is mapped, signed again in `handleSet`
	;(set as { '~sign'?: Function })['~sign'] = sign

	let pending: any
	try {
		pending = sign(set)
	} catch {}

	const map = () => baseMapResponse(response, set, request, true)
	return pending ? pending.then(map, map) : map()
}

function mapWithHooks(
	app: AnyElysia,
	mapResponseHooks: ((context: Context) => unknown)[],
	// a matched route's chain stops once its request aborted, as compiled
	abort: boolean,
	response: unknown,
	set: Context['set'],
	context: Context,
	sign?: (set: Context['set']) => unknown
) {
	;(context as { responseValue?: unknown }).responseValue = response

	const aborted = () => abort && (context as any)['~sig']?.aborted === true
	const done = (value: unknown) =>
		aborted() ? empty() : finalMap(app, value, set, context, sign)

	const run = (i: number): unknown => {
		for (; i < mapResponseHooks.length; i++) {
			if (aborted()) return empty()

			const result = mapResponseHooks[i](context)

			if (isThenable(result)) {
				if (abort) (context as any)['~sig'] ??= context.request.signal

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

function scheduleAfterResponse(
	context: Context,
	status?: number,
	afterResponses?: AppHook['afterResponse'] | null,
	traceAR?: (
		context: Context,
		afterResponses?: AppHook['afterResponse'] | null
	) => (() => void) | undefined
) {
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

		await drainDeferred(context, false, afterResponses)

		// derive values are released after the user's own callbacks
		await drainDisposables(context)

		end?.()
	})
}

const simpleNotFound = (context: Context) => {
	scheduleAfterResponse(context, 404)
	return notFound(context)
}

function createRouteFinalizer(
	app: AnyElysia,
	plainMap: (
		response: unknown,
		set: Context['set'],
		context: Context,
		sign?: (set: Context['set']) => unknown
	) => unknown,
	abortSignal: boolean,
	allowUnsafe: boolean | undefined,
	failRoute: (
		context: Context,
		error: Error,
		sign?: (set: Context['set']) => unknown
	) => MaybePromise<Response>,
	fail: (
		context: Context,
		error: Error,
		sign?: (set: Context['set']) => unknown
	) => MaybePromise<Response>,
	afterResponse: (
		context: Context,
		status?: number,
		afterResponses?: AppHook['afterResponse'] | null
	) => void,
	routeAfterResponse: (context: Context, status?: number) => void
): NonNullable<AnyElysia['~finalizeError']> {
	let routeHandlers: WeakMap<object, ErrorHandler> | undefined

	return (context, error, sign, wholeChain, route, result, step) => {
		if (wholeChain) return fail(context, error, sign)
		if (!route) return failRoute(context, error, sign)

		let handle = routeHandlers?.get(route)
		if (!handle) {
			handle = createErrorHandler(
				route.error?.length ? (route.error as any) : undefined,
				(route.mapResponse?.length
					? mapWithHooks.bind(
							null,
							app,
							route.mapResponse as any,
							abortSignal
						)
					: plainMap) as any,
				allowUnsafe
			)

			;(routeHandlers ??= new WeakMap()).set(route, handle)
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
}

export function createFetchHandler(
	app: AnyElysia
): (request: Request) => MaybePromise<Response> {
	const cfg = app['~config']
	const map = app['~map']! ?? nullObject()
	const router = app['~router']!
	const strictPath = !!cfg?.strictPath
	const abortSignal = cfg?.abortSignal !== false
	const allowUnsafe = cfg?.allowUnsafeValidationDetails
	const plainMap = finalMap.bind(null, app)

	if (
		!app['~hookChain'] &&
		!app['~hasWS'] &&
		!frozenRootOf(app)['~config']?.cookie?.sign &&
		!app['~ext']?.hocOrigin
	) {
		const Context = createContext(app)

		let handleError: ErrorHandler | undefined
		const routeError: ErrorHandler = (...args) =>
			(handleError ??= createErrorHandler(
				undefined,
				plainMap as any,
				allowUnsafe,
				true
			))(...args)

		const failRoute = (
			context: Context,
			error: Error,
			sign?: (set: Context['set']) => unknown
		) =>
			finalizeError(
				context,
				routeError,
				scheduleAfterResponse,
				error,
				sign
			)

		app['~finalizeError'] = createRouteFinalizer(
			app,
			plainMap,
			abortSignal,
			allowUnsafe,
			failRoute,
			failRoute,
			scheduleAfterResponse,
			scheduleAfterResponse
		)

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
					simpleNotFound,
					routeError,
					scheduleAfterResponse,
					strictPath,
					undefined,
					app
				)
			} catch (error) {
				return failRoute(context, error as Error)
			}
		}
	}

	return createFullFetchHandler(
		app,
		map,
		router,
		strictPath,
		abortSignal,
		allowUnsafe,
		plainMap
	)
}

function createFullFetchHandler(
	app: AnyElysia,
	map: NonNullable<AnyElysia['~map']>,
	router: NonNullable<AnyElysia['~router']>,
	strictPath: boolean,
	abortSignal: boolean,
	allowUnsafe: boolean | undefined,
	plainMap: (
		response: unknown,
		set: Context['set'],
		context: Context,
		sign?: (set: Context['set']) => unknown
	) => unknown
): (request: Request) => MaybePromise<Response> {
	const Context = createListenedContext(app)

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

	const mapResponse = mapResponseHooks?.length
		? mapWithHooks.bind(null, app, mapResponseHooks, false)
		: plainMap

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
	) => scheduleAfterResponse(context, status, afterResponses, traceAR)

	const fail = (
		context: Context,
		error: Error,
		sign: ((set: Context['set']) => unknown) | undefined = rootSign
	) => finalizeError(context, handleError, afterResponse, error, sign)

	const routeAfterResponse = (context: Context, status?: number) =>
		afterResponse(context, status, null)

	const matchWS = app['~hasWS']
		? createWSMatcher(
				map,
				router,
				!!app['~hasDynamicWS'],
				handleRouteError,
				routeAfterResponse
			)
		: undefined

	// what a matched route throws: before routing, `fail`
	const failRoute: typeof fail = (context, error, sign) =>
		finalizeError(
			context,
			handleRouteError,
			routeAfterResponse,
			error,
			sign
		)

	app['~finalizeError'] = createRouteFinalizer(
		app,
		plainMap,
		abortSignal,
		allowUnsafe,
		failRoute,
		fail,
		afterResponse,
		routeAfterResponse
	)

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

			return isThenable(mapped)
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

	const route = (context: Context, request: Request) =>
		findRoute(
			context,
			request,
			map,
			router,
			onNotFound,
			handleRouteError,
			routeAfterResponse,
			strictPath,
			matchWS,
			app
		)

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
			route
		})

	if (requestHooks) {
		const onRequests = requestHooks

		const respond = (context: Context, result: unknown) => {
			const response = mapEarly(result, context.set, context) as
				| Response
				| PromiseLike<Response>

			// an adapter may map to any thenable, not only a native Promise
			if (isThenable(response))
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
					if (isThenable(result))
						return resume(context, request, i, result)

					if (armedAbort(context)) return empty()

					if (result !== undefined)
						return respond(context, forwardEarly(result))
				}

				routed = true
				return route(context, request)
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
					if (armedAbort(context)) return empty()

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
			if (armEager(request, context)) return empty()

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
			return route(context, request)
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
