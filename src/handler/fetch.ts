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

import { getHandler, isResponseParam } from '../compile/aot'
import { createContext, type Context } from '../context'
import { origin } from '../constants'
import { createErrorHandler, maskedResponse, signFailed } from './error'
import { compileCookieConfig } from '../cookie/config'
import { signCookieValues } from '../cookie/utils'
import {
	isFn,
	flattenChain,
	frozenRootOf,
	nullObject,
	isNotEmpty,
	isThenable,
	extractPath
} from '../utils'
import { handleSet, hput, materializeSetHeaders } from '../adapter/utils'
import { InternalServerError, NotFound, PROBLEM_JSON } from '../error'

import type { AppHook, CompiledHandler, MaybePromise } from '../types'
import type { WSAfterResponse, WSMatcher, WSUpgradeHandler } from '../ws/types'
import type { TraceCapability } from '../trace'
import type { RouteTable } from '../route-table'
import type { Server } from '../universal/server'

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
			params[key] = decodeComponent(value.replace(/%(?=2f|5c)/gi, '%25'))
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

	return function (request: Request, server?: Server | null) {
		const context = new Context(request)

		for (let i = 0; i < listeners.length; i++)
			try {
				listeners[i](context)
			} catch (error) {
				console.error(error)
			}

		context.server = server ?? null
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

const hasFlag = (
	handler: CompiledHandler | undefined,
	flag: '~light' | '~noAbort' | '~lean' | '~settled'
) => !!handler && Object.hasOwn(handler, flag) && !!handler[flag]

function dispatchResult(
	result: unknown,
	context: Context,
	handleError: ErrorHandler,
	afterResponse: ((context: Context, status?: number) => void) | undefined,
	handler?: CompiledHandler
): MaybePromise<Response> {
	return isThenable(result) && !hasFlag(handler, '~settled')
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
	afterResponse: WSAfterResponse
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

		if (found)
			context.params =
				path.indexOf('%') === -1
					? found.params
					: decodeParams(found.params)

		return dispatchResult(
			((handler ?? found!.store) as WSUpgradeHandler)(
				context,
				afterResponse
			),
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

	if (!handler) {
		const found = router?.find(method, path) ?? router?.find('*', path)
		if (!found) return onNotFound(context)

		context.params =
			path.indexOf('%') === -1 ? found.params : decodeParams(found.params)

		const store = found.store
		handler = typeof store === 'number' ? ~store : store
	}

	// a number is a lazy route's encoded index, see `~map`
	return typeof handler === 'number'
		? dispatchResult(
				app['~dispatch'](~handler, context),
				context,
				handleError,
				afterResponse
			)
		: dispatchResult(
				handler!(context),
				context,
				handleError,
				afterResponse,
				handler
			)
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
	if (!sign)
		return baseMapResponse(response, set, request, true)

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

type NativeRequestRunner = (
	context: Context,
	request: Request,
	handler: CompiledHandler,
	params?: Record<string, string>
) => MaybePromise<Response>

const nativeRequestRunners = new WeakMap<AnyElysia, NativeRequestRunner>()

export function createFetchHandler(
	app: AnyElysia
): (request: Request) => MaybePromise<Response> {
	nativeRequestRunners.delete(app)
	const cfg = app['~config']
	const map = app['~map']! ?? nullObject()
	const router = app['~router']!
	const strictPath = !!cfg?.strictPath
	const abortSignal = cfg?.abortSignal !== false
	const allowUnsafe = cfg?.allowUnsafeValidationDetails
	const plainMap = finalMap.bind(null, app)

	const Context = createListenedContext(app)

	const hook = app['~hookChain'] ? flattenChain(app['~hookChain']) : undefined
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

	let traceAR:
		| ((
				context: Context,
				afterResponses?: AppHook['afterResponse'] | null
		  ) => (() => void) | undefined)
		| undefined
	let traceRequest:
		| {
				provider: TraceCapability
				factories: any[]
		  }
		| undefined

	if (traceHandlers?.length) {
		const provider = app['~resolvedCapability']('trace')!
		const phases = provider.unionTracePhases(
			traceHandlers as unknown as Function[]
		)
		const hasReq = phases === null || phases.has('request')
		const hasAR = phases === null || phases.has('afterResponse')

		if ((hasReq || hasAR) && !isFn(provider.requestLane))
			throw new Error(
				'[Elysia] trace capability is from an older elysia copy: deduplicate elysia'
			)

		const factories = traceHandlers.map((fn) =>
			provider.createTracer(fn as any)
		)
		if (hasAR) traceAR = provider.afterResponseBracket(factories)
		if (hasReq) traceRequest = { provider, factories }
	}

	const afterResponse =
		afterResponseHooks || traceAR
			? (
					context: Context,
					status?: number,
					// `null` on a matched route's lane: its own are compiled into it
					afterResponses:
						| AppHook['afterResponse']
						| null
						| undefined = afterResponseHooks
				) =>
					scheduleAfterResponse(
						context,
						status,
						afterResponses,
						traceAR
					)
			: scheduleAfterResponse

	const fail = (
		context: Context,
		error: Error,
		sign: ((set: Context['set']) => unknown) | undefined = rootSign
	) => finalizeError(context, handleError, afterResponse, error, sign)

	const routeAfterResponse: WSAfterResponse =
		afterResponseHooks || traceAR
			? (context, status, afterResponses = null) =>
					afterResponse(context, status, afterResponses)
			: scheduleAfterResponse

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

	let routeHandlers: WeakMap<object, ErrorHandler> | undefined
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
				allowUnsafe,
				false,
				abortSignal && !!route.error?.length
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

	const onNotFound = (context: Context) => {
		if (errorHooks) return fail(context, new NotFound())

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

	if (traceRequest || requestHooks) {
		/**
		 * Arm `context['~sig']` unless this request is provably the untouched
		 * `Request` the Bun adapter received, in which case materializing
		 * `request.signal` is deferred to the first suspension
		 * @see `../adapter/origin`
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

		// an onRequest answer, see `rootSign`; even with no cookie yet its body
		// can write one while it is mapped
		const mapEarly: typeof mapResponse = rootSign
			? (response, set, context) => {
					const checked = (r: unknown) =>
						signFailed(set)
							? fail(context, new InternalServerError())
							: r
					const mapped = mapResponse(response, set, context, rootSign)

					return isThenable(mapped)
						? Promise.resolve(mapped).then(checked)
						: checked(mapped)
				}
			: mapResponse

		// an error an onRequest hook returns is a thrown one, as in the route lanes
		const earlyErrorClasses = returnedErrorClasses({ error: errorHooks })
		const forwardEarly = earlyErrorClasses
			? forwardErrorOf(earlyErrorClasses)
			: forwardError

		const route = (context: Context, request: Request) => {
			// a request hook can't change the route by assigning `path`
			extractPath(request.url, context)

			return findRoute(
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
		}

		if (traceRequest)
			return traceRequest.provider.requestLane({
				Context,
				onRequests: requestHooks,
				tracerFactories: traceRequest.factories,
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

		const onRequests = requestHooks!

		const respond = (context: Context, result: unknown) => {
			// the native lane leaves both to the route, which never runs
			if (context.path === undefined) {
				extractPath(context.request.url, context)
				materializeSetHeaders(context.set)
			}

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
			i: number,
			next?: CompiledHandler,
			params?: Record<string, string>
		): MaybePromise<Response> => {
			let routed = false
			try {
				for (; i < onRequests.length; i++) {
					const result = onRequests[i](context)

					// a pending hook is awaited even when the request aborted, so
					// its rejection reaches `fail` instead of going unhandled
					if (isThenable(result))
						return resume(context, request, i, result, next, params)

					if (armedAbort(context)) return empty()

					if (result !== undefined)
						return respond(context, forwardEarly(result))
				}

				routed = true
				if (!next) return route(context, request)
				if (params) context.params = params as any
				return dispatchResult(
					next(context),
					context,
					handleRouteError,
					routeAfterResponse,
					next
				)
			} catch (error) {
				return (routed ? failRoute : fail)(context, error as Error)
			}
		}

		const resume = (
			context: Context,
			request: Request,
			i: number,
			pending: PromiseLike<unknown>,
			next?: CompiledHandler,
			params?: Record<string, string>
		) => {
			if (abortSignal) (context as any)['~sig'] ??= request.signal

			return Promise.resolve(pending).then(
				(result) => {
					if (armedAbort(context)) return empty()

					if (result === undefined)
						return run(context, request, i + 1, next, params)

					try {
						return respond(context, forwardEarly(result))
					} catch (error) {
						return fail(context, error as Error)
					}
				},
				(error) => fail(context, error as Error)
			)
		}

		nativeRequestRunners.set(app, (context, request, next, params) =>
			run(context, request, 0, next, params)
		)

		return (
			request: Request,
			server?: Server | null
		): MaybePromise<Response> => {
			const context = new Context(request, server ?? null)
			materializeSetHeaders(context.set)

			if (armEager(request, context)) return empty()

			extractPath(request.url, context)
			return run(context, request, 0)
		}
	}

	return (
		request: Request,
		server?: Server | null
	): MaybePromise<Response> => {
		const context = new Context(request, server ?? null)

		extractPath(request.url, context)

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
				matchWS,
				app
			)
		} catch (error) {
			return failRoute(context, error as Error)
		}
	}
}

const plainCodes = Uint8Array.from({ length: 128 }, (_, code) =>
	/[\w\-.~!$&'()*+,;=:@]/.test(String.fromCharCode(code)) ? 1 : 0
)

function isPlainParam(value: string | undefined): value is string {
	if (!value || value === '.' || value === '..') return false

	for (let j = 0; j < value.length; j++)
		if (!plainCodes[value.charCodeAt(j)]) return false

	return true
}

function readParams(request: Request, names: string[]) {
	const matched = (request as any).params

	for (let i = 0; i < names.length; i++)
		if (!isPlainParam(matched[names[i]])) return

	return matched
}

const catchNativeLane = (
	result: PromiseLike<Response>,
	finalize: NonNullable<AnyElysia['~finalizeError']>,
	context: Context
) => Promise.resolve(result).catch((error) => finalize(context, error))

function laneFlags(handler: CompiledHandler | undefined) {
	return hasFlag(handler, '~light')
		? 1 |
				(hasFlag(handler, '~noAbort') ? 2 : 0) |
				(hasFlag(handler, '~lean') ? 8 : 0) |
				(hasFlag(handler, '~settled') ? 16 : 0)
		: 0
}

function runAbortableLane(
	handler: CompiledHandler,
	context: Context,
	request: Request,
	finalize: NonNullable<AnyElysia['~finalizeError']>,
	settled?: boolean
) {
	origin.request = request
	try {
		const result = handler(context)

		if (settled || result instanceof Response || !isThenable(result))
			return result
		return catchNativeLane(result, finalize, context)
	} catch (error) {
		return finalize(context, error as Error)
	} finally {
		origin.request = undefined
	}
}

/**
 * `fetch` for a route Bun's router already matched: no routing and no read of
 * `request.url`, the slowest part. Anything but the plain case goes to `fetch`
 */
export function createNativeLane(
	app: AnyElysia,
	fetch: (request: Request, server: unknown) => unknown,
	table: RouteTable
) {
	const Context = createContext(app)
	const LeanContext = ((Context as any)['~lean'] ?? Context) as typeof Context
	const finalize = app['~finalizeError']!
	const runRequest = nativeRequestRunners.get(app)
	const hasWS = !!app['~hasWS']
	const adapter = frozenRootOf(app)['~config']?.adapter ?? defaultAdapter
	// a custom parser may read `path`, which a lane leaves unset
	if (adapter.parse !== defaultAdapter.parse) return

	return (index: number, method: string, names: string[]) => {
		const maybeWS = hasWS && method === 'GET'
		const { length } = names

		if (!maybeWS && !runRequest && length < 2) {
			// an AOT route without a validator is cheap to build up front
			const frozen = getHandler(
				app['~programId'],
				method,
				table.path[index]
			)
			if (
				frozen?.l &&
				!frozen.a?.some(
					(name) => name === 'va' || isResponseParam(name)
				)
			)
				try {
					app.handler(index, true, undefined, table)
				} catch {}

			// a ready handler is final: `.compile()` reloads the server
			const ready = app['compiled']![index]
			const flags = laneFlags(ready)
			if ((flags & 25) === 25) {
				const run =
					flags & 2
						? ready
						: (context: Context) =>
								runAbortableLane(
									ready,
									context,
									context.request,
									finalize,
									true
								)

				const p0 = names[0]
				return p0 === undefined
					? (request: Request, server: unknown) =>
							run(
								new LeanContext(
									request,
									(server as Server) ?? null
								)
							)
					: (request: Request, server: unknown) => {
							const { params } = request as any
							if (!isPlainParam(params[p0]))
								return fetch(request, server)

							const context = new LeanContext(
								request,
								(server as Server) ?? null
							)
							context.params = params
							return run(context)
						}
			}
		}

		// kept until `.compile()` replaces the table
		let compiled: CompiledHandler[] | undefined
		let handler: CompiledHandler | undefined
		let flags = 0

		const p0 = length === 1 || length === 2 ? names[0] : undefined
		const p1 = length === 2 ? names[1] : undefined

		return (request: Request, server: unknown) => {
			if (!flags || compiled !== app['compiled']) {
				compiled = app['compiled']
				handler = compiled?.[index]
				flags = laneFlags(handler)
				if (!flags) return fetch(request, server)
			}

			if (maybeWS && request.headers.has('upgrade'))
				return fetch(request, server)

			let params: Record<string, string> | undefined
			if (p0 !== undefined) {
				const matched = (request as any).params
				if (
					!isPlainParam(matched[p0]) ||
					(p1 !== undefined && !isPlainParam(matched[p1]))
				)
					return fetch(request, server)
				params = matched
			} else if (length) {
				params = readParams(request, names)
				if (!params) return fetch(request, server)
			}

			const context =
				flags & 8
					? new LeanContext(request, (server as Server) ?? null)
					: new Context(request, (server as Server) ?? null)

			if (runRequest) {
				if (!(flags & 8)) materializeSetHeaders(context.set)
				origin.request = request
				try {
					return runRequest(context, request, handler!, params)
				} finally {
					origin.request = undefined
				}
			}

			if (params) context.params = params as any

			if (!(flags & 2))
				return runAbortableLane(
					handler!,
					context,
					request,
					finalize,
					!!(flags & 16)
				)

			try {
				const result = handler!(context)

				if (
					flags & 16 ||
					result instanceof Response ||
					!isThenable(result)
				)
					return result
				return catchNativeLane(result, finalize, context)
			} catch (error) {
				return finalize(context, error as Error)
			}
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
