import { RouteValidator } from '../validator/route'
import {
	getQueryParseChannels,
	isBridgeLive,
	isMaybeEmptySchema
} from '../type/bridge'
import {
	EmptyObject,
	frozenRootOf,
	isSocketQuiet,
	list,
	nullObject
} from '../utils'
import { sucrose } from '../sucrose'
import { parseQueryFromURL } from '../parse-query'
import { compileCookieConfig } from '../cookie/config'
import {
	buildCookieJar,
	hasSyncHmac,
	parseCookieRaw,
	parseCookieRawDeferred,
	parseCookieRawLazy,
	signCookieValues
} from '../cookie/utils'
import {
	deriveModes,
	joinDeriveEntries,
	replaceDeriveContext,
	mergeDerive
} from '../compile/handler/utils'
import {
	composeRouteHook,
	localMacroRoot,
	resolveWSLocalHook,
	runIntrospect
} from '../compile/handler'
import {
	Capture,
	inAotBuild,
	Compiled,
	aotDriftMessage,
	reportAotDrift,
	frozenRouteValidator,
	getReconstruct,
	isBridgeNotInitialized,
	warnAotDrift,
	type CapturedHandler
} from '../compile/aot'

import {
	ElysiaWS,
	isBufferSource,
	isGeneratorObject,
	isHTTPBody,
	trackWSSettling,
	wsMembers,
	type WSConnectionData
} from './context'
import { createMessageParser } from './parser'
import {
	ElysiaError,
	ElysiaStatus,
	ValidationError,
	elysiaErrorProblem,
	internalServerErrorBodyString,
	problemBody,
	problemResponse
} from '../error'

import {
	adoptErrorType,
	fallbackErrorResponse,
	resolveStatus
} from '../handler/error'
import {
	drainDisposables,
	finalizeRouteErrorOf,
	forwardError,
	forwardErrorOf,
	registerDeriveDisposable,
	returnedErrorClasses
} from '../handler/utils'

import { isBun } from '../constants'
import { mapResponse } from '../adapter/web-standard/handler'
import { handleSet, materializeSetHeaders } from '../adapter/utils'

import type { AnyElysia } from '../base'
import type { Context } from '../context'
import type {
	AnyWSLocalHook,
	ServerWebSocket,
	WebSocketHandler,
	WSAfterResponse,
	WSOptions,
	WSOptionsEntry,
	WSUpgradeHandler
} from './types'
import type { InternalRoute, AppHook } from '../types'

type AnyFn = (...args: any[]) => any
type Server = {
	upgrade(request: Request, options?: { headers?: any; data?: any }): boolean
}

const EMPTY_HOOKS: readonly AnyFn[] = Object.freeze([]) as any

function concatHooks(
	...sources: Array<AnyFn | AnyFn[] | undefined | null>
): readonly AnyFn[] {
	let result: AnyFn[] | undefined

	for (let i = 0; i < sources.length; i++) {
		const s = sources[i]
		if (s == null) continue
		const arr = Array.isArray(s) ? s : [s]
		if (arr.length === 0) continue
		result = result ? result.concat(arr) : arr
	}

	return result ?? EMPTY_HOOKS
}

// the first hook that answers wins, as on HTTP
async function applyMapResponse(
	ws: ElysiaWS<any>,
	value: unknown,
	mapResponses: readonly AnyFn[]
): Promise<unknown> {
	;(ws as any).responseValue = value

	for (let i = 0; i < mapResponses.length; i++) {
		const r = mapResponses[i](ws)
		const result = typeof (r as any)?.then === 'function' ? await r : r
		if (result !== undefined) return result
	}

	return value
}

const isEmptyPayload = (payload: unknown) => {
	if (payload === '' || payload == null) return true
	if (typeof payload === 'string') return false
	if (isBufferSource(payload))
		return (payload as ArrayBufferView).byteLength === 0

	return false
}

function waitForDrain(ws: ElysiaWS<any>) {
	const data = ws.raw.data

	return new Promise<void>((resolve) => {
		;(data.resumeWaiters ??= new Set()).add(resolve)
	})
}

export function drainWaiters(ws: ElysiaWS<any>) {
	const waiters = ws.raw.data.resumeWaiters
	if (!waiters || waiters.size === 0) return

	ws.raw.data.resumeWaiters = undefined
	for (const fn of waiters) fn()
}

const textBody = /(?:^text\/)|(?:[/+](?:json|xml)\b)/i

// A Response sends its body (text unless typed binary), a Blob its bytes
async function frameOfHTTPBody(
	value: Response | Blob
): Promise<string | ArrayBuffer | undefined> {
	if (value instanceof Blob) return value.arrayBuffer()
	if (!value.body) return

	// no content-type reads as text: Bun omits it for `new Response('…')`
	const type = value.headers.get('content-type')
	return type === null || textBody.test(type)
		? value.text()
		: value.arrayBuffer()
}

export async function handleWSResponse(
	ws: ElysiaWS<any>,
	value: unknown,
	mapResponses: readonly AnyFn[],
	// an error hook's answer has a status of its own, its schema applies
	status?: number,
	/** a generator resumed after its first yield */
	onFeed?: () => void
): Promise<void> {
	if (value === undefined) return

	if (isGeneratorObject(value)) {
		const iter = value as Iterator<unknown> | AsyncIterator<unknown>
		try {
			for (let started = false; ; started = true) {
				if (started) onFeed?.()

				// a native Promise first, as HTTP's first step: an own `then`
				// may shadow its method. Then any thenable a custom iterator
				// hands back, as HTTP's later pulls
				const step: any = iter.next()
				const { value: yielded, done } =
					step instanceof Promise || typeof step?.then === 'function'
						? await step
						: step

				// a closed socket never drains, an empty or skipped chunk
				// would keep the generator running for good
				if (done || ws.readyState > 1) return

				if (yielded === undefined) continue

				let mapped = mapResponses.length
					? await applyMapResponse(ws, yielded, mapResponses)
					: yielded
				if (isHTTPBody(mapped)) mapped = await frameOfHTTPBody(mapped)

				const frame = await ws['~frame'](mapped, status)
				if (frame === null) continue

				let sent = ws.raw.send(frame)
				const canBackpressure = !isEmptyPayload(frame)

				while (
					canBackpressure &&
					typeof sent === 'number' &&
					sent <= 0
				) {
					// closing
					if (ws.readyState >= 2) return

					await waitForDrain(ws)

					if (ws.readyState >= 2) return

					if (sent === -1) break
					sent = ws.raw.send(frame)
				}
			}
		} finally {
			if (typeof (iter as any).return === 'function')
				try {
					const r = (iter as any).return()
					if (r instanceof Promise || typeof r?.then === 'function')
						await r
				} catch {}
		}
	}

	let mapped = mapResponses.length
		? await applyMapResponse(ws, value, mapResponses)
		: value
	if (isHTTPBody(mapped)) mapped = await frameOfHTTPBody(mapped)

	const frame = await ws['~frame'](mapped, status)
	if (frame !== null) ws.raw.send(frame)
}

const frameOf =
	(error: unknown) =>
	(value: unknown): string =>
		value instanceof Response
			? internalServerErrorBodyString(error)
			: value instanceof ElysiaStatus
				? frameOf(error)(value.response)
				: typeof value === 'object' && value !== null
					? // a `toJSON` answering `undefined` serializes to nothing
						(JSON.stringify(value) ??
						internalServerErrorBodyString(error))
					: String(value)

function wsErrorFrameFallback(error: any): string | Promise<string> {
	// a thrown Response keeps its status: readable sync, its body is not
	if (error instanceof Response && error.status >= 100)
		return JSON.stringify(
			problemBody({ type: error.type, status: error.status })
		)

	const frame = frameOf(error)
	const masked = () => internalServerErrorBodyString(error)

	try {
		const status = resolveStatus(error?.status)
		if (typeof status === 'number' && status < 100) return masked()

		const served = fallbackErrorResponse(
			{
				set: {
					headers: new EmptyObject(),
					status: typeof status === 'number' ? status : 500
				}
			} as any,
			error,
			(value: unknown) => value
		)

		return served instanceof Promise
			? served.then(frame, masked)
			: frame(served)
	} catch {
		return masked()
	}
}

function wsErrorFrame(error: any): string | Promise<string> {
	if (error instanceof ValidationError)
		try {
			return JSON.stringify(error.payload)
		} catch {}

	if (error instanceof ElysiaStatus)
		try {
			return JSON.stringify({
				status: error.status,
				error: error.response
			})
		} catch {}

	if (typeof error?.toResponse === 'function') {
		if (
			error instanceof ElysiaError &&
			error.toResponse === ElysiaError.prototype.toResponse
		)
			try {
				return JSON.stringify(problemBody(elysiaErrorProblem(error)))
			} catch {}

		try {
			const r = error.toResponse()
			return Promise.resolve(r).then((resolved) =>
				resolved instanceof Response
					? resolved.text()
					: wsErrorFrameFallback(error)
			)
		} catch {}
	}

	return wsErrorFrameFallback(error)
}

function sendErrorFrame(ws: ElysiaWS<any>, error: unknown) {
	const frame = wsErrorFrame(error)

	if (typeof frame === 'string') {
		try {
			ws.raw.send(frame)
		} catch {}
		return
	}
	return frame.then(
		(f) => {
			try {
				ws.raw.send(f)
			} catch {}
		},
		// a frame that failed to build is still an answer: the masked 500
		() => {
			try {
				ws.raw.send(internalServerErrorBodyString(error))
			} catch {}
		}
	)
}

const wsOptions = [
	'maxPayloadLength',
	'backpressureLimit',
	'closeOnBackpressureLimit',
	'idleTimeout',
	'publishToSelf',
	'sendPings',
	'perMessageDeflate'
] as const

export function buildWSRoute(
	route: InternalRoute,
	app: AnyElysia
): [fetch: WSUpgradeHandler, options: Partial<WebSocketHandler<any>>] {
	const localHook = resolveWSLocalHook(
		localMacroRoot(
			(route[7] as AnyElysia) ?? (route[3] as AnyElysia) ?? app,
			app
		),
		route[4] as AnyWSLocalHook | undefined,
		app
	) as AnyWSLocalHook | undefined
	const hook = localHook ?? (nullObject() as AnyWSLocalHook)

	const instance = (route[3] as AnyElysia | undefined) ?? app
	const appHookChain = route[5] as Parameters<typeof composeRouteHook>[2]
	const inheritedChain = route[6] as Parameters<typeof composeRouteHook>[3]

	// the local hook introspected by its macros, so `composed` carries it too
	const composed = (composeRouteHook(
		instance,
		localHook,
		appHookChain,
		inheritedChain,
		app,
		route[7] as AnyElysia | undefined
	) ?? hook) as AnyWSLocalHook
	// a chain macro's `introspect` runs here for the schemas, and on
	// `flatAppHook` below for the events: each reads its own object
	runIntrospect(composed)

	let validators: RouteValidator<any>

	const programId = frozenRootOf(app)['~programId']
	const captured = Compiled.getHandler(programId, 'WS', route[1])
	let live = false
	let entry: CapturedHandler | undefined
	if (inAotBuild())
		Capture.handler(
			(entry = {
				method: 'WS',
				path: route[1],
				alias: '',
				code: '',
				k: Compiled.routeShape?.(composed, undefined, app)
			})
		)
	else if (Compiled.hasProgram(programId)) {
		const shape = Compiled.routeShape?.(composed, undefined, app)
		live = shape === undefined || captured?.k !== shape
	}

	const frozenEager =
		isBridgeLive() || live
			? undefined
			: frozenRouteValidator(
					composed as any,
					app,
					'WS',
					route[1] as string
				)

	if (frozenEager) validators = frozenEager as any
	else
		try {
			validators = new RouteValidator(composed as any, {
				models: frozenRootOf(app)['~ext']?.models,
				app,
				normalize: frozenRootOf(app)['~config']?.normalize,
				sanitize: frozenRootOf(app)['~config']?.sanitize,
				schemas: (composed as { schemas?: any }).schemas,
				aot: live ? undefined : { method: 'WS', path: route[1] },
				eager: frozenRootOf(app)['~config']?.precompile
			})
		} catch (error) {
			if (!isBridgeNotInitialized(error)) throw error
			if (live) {
				reportAotDrift('WS', route[1], error)

				throw new Error(aotDriftMessage('WS', route[1]), {
					cause: error
				})
			}

			const frozen = frozenRouteValidator(
				composed as any,
				app,
				'WS',
				route[1] as string
			)
			if (!frozen) throw error

			validators = frozen as any
		}

	if (live && captured) warnAotDrift('WS', route[1])

	const responseValidator = validators.response

	// a message is a success: an error status' schema is never its own
	const defaultResponseValidator =
		responseValidator?.get(200) ??
		Array.from(responseValidator ?? []).find(
			([status]) => status < 300
		)?.[1]
	const responseMayReturnPromise = responseValidator
		? Array.from(responseValidator.values()).some(
				// `{ 200: undefined }` declares a status without a schema
				(validator: any) => validator?.mayReturnPromise
			)
		: false

	// the merged schema: a guard may require what the route has optional
	const cookieRoot = (validators.cookie as any)?.schema
	// t.MaybeEmpty is optional as a property only: an empty root jar is still validated
	const isMaybeEmpty =
		isMaybeEmptySchema ?? getReconstruct()?.isMaybeEmptySchema
	const cookieIsOptional =
		!!cookieRoot?.['~optional'] && !isMaybeEmpty?.(cookieRoot)

	const queryChannels = (
		getQueryParseChannels ?? getReconstruct()?.getQueryParseChannels
	)?.((validators.query as any)?.schema)
	const queryArray = queryChannels?.array
	const queryObject = queryChannels?.object

	// No compact prefix: only the HTTP JIT runs `~beforeHandlePrefix`
	// so `beforeHandle` (auth) would silently never run
	const flatAppHook =
		(composeRouteHook(
			instance,
			undefined,
			appHookChain,
			inheritedChain,
			app,
			route[7] as AnyElysia | undefined,
			false
		) as Partial<AppHook> | undefined) ?? ({} as Partial<AppHook>)
	runIntrospect(flatAppHook)

	const parseHooks = concatHooks(hook.parse as any) as any[]

	const transforms = concatHooks(
		flatAppHook.transform as any,
		hook.transform as any
	)

	const allBeforeHandles = concatHooks(
		flatAppHook.beforeHandle as any,
		hook.beforeHandle as any
	)

	const upgradeDeriveModes = deriveModes(
		allBeforeHandles as unknown as Function[],
		joinDeriveEntries([flatAppHook, hook as Partial<AppHook>]) ??
			concatHooks(
				(flatAppHook as any)['~deriveEntries'],
				(hook as any)['~deriveEntries']
			)
	)

	// a derive runs at the upgrade only; a plain occurrence of the same
	// function still runs per message
	const messageBeforeHandles: readonly AnyFn[] = allBeforeHandles.filter(
		(_, i) => upgradeDeriveModes?.[i] === undefined
	)

	const afterHandles = concatHooks(
		flatAppHook.afterHandle as any,
		hook.afterHandle as any
	)

	const mapResponses = concatHooks(
		flatAppHook.mapResponse as any,
		hook.mapResponse as any
	)

	const afterResponses = concatHooks(
		flatAppHook.afterResponse as any,
		hook.afterResponse as any
	)

	const errorHandlers = concatHooks(
		hook.error as any,
		flatAppHook.error as any
	)

	const errorClasses = returnedErrorClasses({ error: errorHandlers })
	// a returned error answers as a thrown one, as on HTTP: checked before
	// a thenable is assimilated, and on what it resolves to
	const forward = errorClasses ? forwardErrorOf(errorClasses) : forwardError

	// analyze without schema
	const inference = sucrose(
		hook.message as any,
		{
			beforeHandle: [
				...allBeforeHandles,
				...concatHooks(
					hook.open as any,
					hook.close as any,
					hook.drain as any,
					hook.ping as any,
					hook.pong as any
				),
				typeof hook.upgrade === 'function' ? hook.upgrade : undefined
			].filter(Boolean) as any,
			parse: parseHooks as any,
			transform: transforms as any,
			error: errorHandlers as any,
			afterHandle: afterHandles as any,
			mapResponse: mapResponses as any,
			afterResponse: afterResponses as any
		},
		true
	)

	const readsCookie = captured && !live ? !!captured.c : inference.cookie
	const needsCookie = !!(validators.cookie || readsCookie)
	// a hook can write `set.cookie` without reading `cookie`: a signing config
	// still signs it, as on an HTTP route, the upgrade just gets no jar
	const cookieConfig =
		needsCookie || frozenRootOf(app)['~config']?.cookie?.sign
			? compileCookieConfig(
					composed.cookie as any,
					frozenRootOf(app)['~config']?.cookie as any,
					frozenRootOf(app)['~ext']?.models,
					(composed as { schemas?: any }).schemas
				)
			: undefined

	// strip mode stubs the cookie modules only when no WS route built a config
	if (entry) {
		entry.cookie = !!cookieConfig
		entry.readsCookie = readsCookie
	}

	// sign like an HTTP route when a hook or error answers with HTTP
	const signCookies = cookieConfig?.hasSign
		? (set: Context['set']) =>
				signCookieValues(set.cookie, cookieConfig, set)
		: undefined

	const parseMessage = createMessageParser(
		parseHooks as any,
		(validators.body as any)?.schema?.type === 'string'
	)

	// every HTTP answer from the upgrade lane ends as on HTTP: the route's
	// mapResponse (first defined wins), signed cookies, then `set`
	const finalizeUpgradeResponse = async (
		response: unknown,
		set: Context['set'],
		context: Context,
		afterResponse: WSAfterResponse | undefined
	) => {
		if (mapResponses.length) {
			;(context as any).responseValue = response

			for (let i = 0; i < mapResponses.length; i++) {
				let r: unknown = mapResponses[i](context)
				if (typeof (r as any)?.then === 'function') r = await r
				if (r !== undefined) {
					response = r
					break
				}
			}
		}

		// a failed sign drops signed cookies and throws: a 500
		if (signCookies) {
			// the body can write while it is mapped, signed in `handleSet`
			;(set as { '~sign'?: Function })['~sign'] = signCookies
			await signCookies(set)
		}

		const sent = await mapResponse(response, set, context.request)
		afterResponse?.(context, sent.status, afterResponses as any)

		return sent
	}

	// an upgrade's error settles as a matched route's does
	const finalizeOwnError = finalizeRouteErrorOf({
		error: errorHandlers as any,
		mapResponse: mapResponses as any,
		runAfterResponse: afterResponses as any
	})

	async function handleError(ws: ElysiaWS<any>, error: unknown) {
		const errCtx: any = Object.create(ws as any)
		errCtx.error = error
		if (
			frozenRootOf(app)['~config']?.allowUnsafeValidationDetails &&
			error instanceof ValidationError
		)
			error.allowUnsafeValidationDetails = true

		const shared = (ws as any).set
		const set = (errCtx.set = {
			get headers() {
				return shared.headers
			},
			set headers(v) {
				shared.headers = v
			},
			get cookie() {
				return shared.cookie
			},
			set cookie(v) {
				shared.cookie = v
			},
			status: shared.status
		} as Context['set'])

		for (let i = 0; i < errorHandlers.length; i++) {
			let r: unknown
			try {
				r = errorHandlers[i](errCtx)
				if (typeof (r as any)?.then === 'function') r = await r
			} catch {
				break
			}

			if (r !== undefined) {
				// a returned error is served as one no hook answers
				if (r instanceof Error) return sendErrorFrame(ws, r)

				r = adoptErrorType(r, error)

				// the status the answer carries, as on HTTP
				if (r instanceof ElysiaStatus || r instanceof Response)
					set.status = r.status
				else if (set.status === undefined || set.status === 200)
					set.status = 500

				try {
					await handleWSResponse(
						errCtx,
						r,
						mapResponses,
						resolveStatus(set.status) as number
					)
				} catch (thrown) {
					// it failed to send (a body read threw): say so, not nothing
					await sendErrorFrame(ws, thrown)
				}

				return
			}
		}

		// settled before the caller's afterResponse runs
		await sendErrorFrame(ws, error)
	}

	const bodyValidator = validators.body as any

	function onMessageValidationError(ws: ElysiaWS<any>, error: unknown) {
		if (errorHandlers.length === 0) {
			if (
				frozenRootOf(app)['~config']?.allowUnsafeValidationDetails &&
				error instanceof ValidationError
			)
				(error as ValidationError).allowUnsafeValidationDetails = true

			return sendErrorFrame(ws, error)
		}

		return handleError(ws, error)
	}

	const syncDispatchEligible =
		transforms.length === 0 &&
		messageBeforeHandles.length === 0 &&
		afterHandles.length === 0 &&
		afterResponses.length === 0 &&
		mapResponses.length === 0

	// this per-message function never create a closure themselves
	function sendWSResponse(ws: ElysiaWS<any>, value: unknown) {
		return handleWSResponse(ws, value, mapResponses).catch((error) =>
			handleError(ws, error)
		)
	}

	function finishMessageAsync(ws: ElysiaWS<any>, result: Promise<unknown>) {
		return result.then(
			(resolved) => finishMessageResult(ws, resolved),
			(error) => handleError(ws, error)
		)
	}

	// Bun delivers no message to a closed socket, but one awaiting its hooks
	// can outlive the close: drop it before the handler runs
	const closing = (ws: ElysiaWS<any>) => ws.readyState > 1

	function runMessageAsync(ws: ElysiaWS<any>, decoded: Promise<unknown>) {
		return decoded.then(
			(m) => (closing(ws) ? undefined : runMessage(ws, m)),
			(error) => onMessageValidationError(ws, error)
		)
	}

	function dispatchParsedAsync(ws: ElysiaWS<any>, parsed: Promise<unknown>) {
		return parsed.then(
			(message) =>
				closing(ws) ? undefined : dispatchParsedSync(ws, message),
			(error) => handleError(ws, error)
		)
	}

	function finishMessageResult(ws: ElysiaWS<any>, value: unknown) {
		if (value === undefined) return

		// classifying may run a Proxy's traps: inside the try, so a throw
		// reaches the error hooks
		try {
			forward(value)
			if (
				responseMayReturnPromise ||
				(responseValidator && isBufferSource(value)) ||
				isGeneratorObject(value) ||
				isHTTPBody(value)
			)
				return sendWSResponse(ws, value)
			;(ws as any).send(value)
		} catch (error) {
			return handleError(ws, error)
		}
	}

	function dispatchParsedSync(
		ws: ElysiaWS<any>,
		message: unknown,
		transformed?: 1
	): void | Promise<void> {
		if (transforms.length && !transformed)
			return transformMessage(ws, message).then(
				(m) => dispatchParsedSync(ws, m, 1),
				(error) => handleError(ws, error)
			)

		if (bodyValidator) {
			let decoded: unknown

			try {
				decoded = bodyValidator.From(message, 'body', true)
			} catch (error) {
				return onMessageValidationError(ws, error)
			}

			if (decoded instanceof Promise) return runMessageAsync(ws, decoded)

			message = decoded
		}

		return runMessage(ws, message)
	}

	function runMessageSync(ws: ElysiaWS<any>, message: unknown) {
		try {
			ws.body = message as any

			const result = forward((hook.message as AnyFn)(ws, message))

			if (result instanceof Promise) return finishMessageAsync(ws, result)

			// a foreign thenable is assimilated as on HTTP, never called raw
			if (typeof (result as any)?.then === 'function')
				return finishMessageAsync(ws, Promise.resolve(result))

			return finishMessageResult(ws, result)
		} catch (error) {
			return handleError(ws, error)
		}
	}

	// `transform` gets the parsed message before validation, as on HTTP
	async function transformMessage(ws: ElysiaWS<any>, message: unknown) {
		ws.body = message as any

		for (let i = 0; i < transforms.length; i++) {
			const r = transforms[i](ws as any)
			if (typeof (r as any)?.then === 'function') await r
		}

		return ws.body as unknown
	}

	async function runMessageFull(ws: ElysiaWS<any>, message: unknown) {
		try {
			ws.body = message as any

			// a beforeHandle answer skips the handler only: afterHandle still
			// runs, as on HTTP
			let response: unknown
			for (let i = 0; i < messageBeforeHandles.length; i++) {
				let r: unknown = forward(messageBeforeHandles[i](ws as any))
				if (typeof (r as any)?.then === 'function') r = forward(await r)
				if (r !== undefined) {
					response = r
					break
				}
			}

			if (closing(ws)) return

			if (response === undefined) {
				const result = forward((hook.message as AnyFn)(ws, message))
				response =
					typeof (result as any)?.then === 'function'
						? forward(await result)
						: result
			}

			if (response !== undefined)
				await handleWSResponse(ws, response, mapResponses)

			for (let i = 0; i < afterHandles.length; i++) {
				const r = afterHandles[i](ws as any)
				if (typeof (r as any)?.then === 'function') await r
			}
		} catch (error) {
			await handleError(ws, error)
		}
	}

	const runMessage = syncDispatchEligible ? runMessageSync : runMessageFull

	function dispatchMessageSync(
		connection: ElysiaWS<any>,
		rawMessage: string | Buffer
	) {
		const ws: ElysiaWS<any> = Object.create(connection)

		try {
			const p = parseMessage(ws as any, rawMessage)
			if (p instanceof Promise) return dispatchParsedAsync(ws, p)

			return dispatchParsedSync(ws, p)
		} catch (error) {
			return handleError(ws, error)
		}
	}

	async function dispatchMessageFull(
		connection: ElysiaWS<any>,
		rawMessage: string | Buffer
	) {
		const ws: ElysiaWS<any> = Object.create(connection)

		try {
			let message = parseMessage(ws as any, rawMessage)
			if (message instanceof Promise) message = await message

			if (transforms.length) message = await transformMessage(ws, message)

			if (bodyValidator) {
				const decoded = bodyValidator.From(message, 'body', true)
				message = decoded instanceof Promise ? await decoded : decoded
			}

			await runMessageFull(ws, message)
		} catch (error) {
			await handleError(ws, error)
		} finally {
			for (let i = 0; i < afterResponses.length; i++) {
				try {
					const r = afterResponses[i](ws as any)
					if (typeof (r as any)?.then === 'function') await r
				} catch {}
			}
		}
	}

	const dispatchMessage = afterResponses.length
		? dispatchMessageFull
		: dispatchMessageSync

	// a macro and the route may both set one: each runs, a throw skips no other
	function wrapLifecycle(
		fns: AnyFn | AnyFn[] | undefined,
		kind?: 'open' | 'body' | 'close'
	) {
		const hooks = concatHooks(fns)
		if (hooks.length === 0) return

		const call = (fn: AnyFn, ws: ElysiaWS<any>, a: unknown, b: unknown) =>
			kind === 'close'
				? fn(ws, a, b)
				: kind === 'body'
					? fn(ws, a)
					: fn(ws)

		const answer = (ws: ElysiaWS<any>, value: unknown, index: number) =>
			handleWSResponse(
				ws,
				value,
				mapResponses,
				undefined,
				// messages wait for every `open` hook, only the last may feed
				kind === 'open' && index === hooks.length - 1
					? () => ws.raw.data.opened?.()
					: undefined
			)

		const finishAsync = async (
			ws: ElysiaWS<any>,
			a: unknown,
			b: unknown,
			start: number,
			pending: Promise<void> | undefined,
			firstResult: unknown,
			isThenable: boolean
		): Promise<void> => {
			if (pending) await pending
			else
				try {
					const resolved = isThenable
						? forward(await firstResult)
						: firstResult
					if (resolved !== undefined)
						await answer(ws, resolved, start - 1)
				} catch (error) {
					await handleError(ws, error)
				}

			for (let i = start; i < hooks.length; i++) {
				try {
					const result = forward(call(hooks[i], ws, a, b))
					const resolved =
						typeof (result as any)?.then === 'function'
							? forward(await result)
							: result
					if (resolved !== undefined) await answer(ws, resolved, i)
				} catch (error) {
					await handleError(ws, error)
				}
			}
		}

		return (
			connection: ElysiaWS<any>,
			a?: unknown,
			b?: unknown
		): void | Promise<void> => {
			const ws: ElysiaWS<any> = Object.create(connection)
			if (kind === 'body') ws.body = a as any
			else if (kind === 'close') {
				;(ws as any).code = a
				;(ws as any).reason = b
			}

			for (let i = 0; i < hooks.length; i++) {
				let result: unknown
				let isThenable: boolean
				try {
					result = forward(call(hooks[i], ws, a, b))
					isThenable = typeof (result as any)?.then === 'function'
				} catch (error) {
					return finishAsync(
						ws,
						a,
						b,
						i + 1,
						handleError(ws, error),
						undefined,
						false
					)
				}

				if (isThenable || result !== undefined)
					return finishAsync(
						ws,
						a,
						b,
						i + 1,
						undefined,
						result,
						isThenable
					)
			}
		}
	}

	const onOpen = wrapLifecycle(hook.open as any, 'open')
	const onDrain = wrapLifecycle(hook.drain as any)
	const onPing = wrapLifecycle(hook.ping as any, 'body')
	const onPong = wrapLifecycle(hook.pong as any, 'body')
	const onClose = wrapLifecycle(hook.close as any, 'close')

	const fetchHandler = async (
		context: Context,
		afterResponse?: WSAfterResponse
	) => {
		const request = context.request
		let upgraded = false

		try {
			// own header object, as on HTTP: the `.headers()` defaults are
			// shared and not extensible
			materializeSetHeaders((context as any).set)
			;(context as any).route = route[1]

			// raw input first, as on HTTP: `transform` reads and may rewrite
			// it, validation then checks what it left
			if (validators.query || inference.query) {
				const url = request.url
				;(context as any).query = parseQueryFromURL(
					url,
					(context as any).qi ?? url.indexOf('?'),
					queryArray,
					queryObject,
					(validators.query as any)?.mayReturnPromise
				)
			}

			if (validators.headers || inference.headers)
				(context as any).headers = isBun
					? request.headers.toJSON()
					: Object.fromEntries(request.headers)

			if (cookieConfig && needsCookie) {
				const cookieHeader = request.headers.get('cookie')

				if (validators.cookie) {
					const raw = await parseCookieRaw(cookieHeader, cookieConfig)

					let r: unknown = raw
					if (!cookieIsOptional || Object.keys(raw).length) {
						r = (validators.cookie as any).From(raw, 'cookie', true)
						if (r instanceof Promise) r = await r
					}

					;(context as any).cookie = buildCookieJar(
						(context as any).set,
						r as any,
						cookieConfig
					)
				} else if (!cookieConfig.hasSign) {
					;(context as any).cookie = buildCookieJar(
						(context as any).set,
						parseCookieRawDeferred(cookieHeader, cookieConfig),
						cookieConfig,
						undefined,
						1
					)
				} else if (hasSyncHmac && cookieConfig.verify === 'lazy') {
					;(context as any).cookie = buildCookieJar(
						(context as any).set,
						parseCookieRawLazy(cookieHeader, cookieConfig),
						cookieConfig,
						1
					)
				} else {
					;(context as any).cookie = buildCookieJar(
						(context as any).set,
						await parseCookieRaw(
							cookieHeader,
							cookieConfig,
							cookieConfig.verify === 'lazy' ? 1 : undefined
						),
						cookieConfig
					)
				}
			}

			for (let i = 0; i < transforms.length; i++) {
				const r = transforms[i](context as any)
				if (typeof (r as any)?.then === 'function') await r
			}

			if (validators.params) {
				let r = (validators.params as any).From(
					context.params ?? nullObject(),
					'params',
					true
				)
				if (r instanceof Promise) r = await r
				context.params = r as any
			}

			if (validators.query) {
				let r = validators.query.From(
					(context as any).query,
					'query',
					true
				)
				if (r instanceof Promise) r = await r
				;(context as any).query = r
			}

			if (validators.headers) {
				let r = validators.headers.From(
					(context as any).headers,
					'headers',
					true
				)
				if (r instanceof Promise) r = await r
				;(context as any).headers = r
			}

			for (let i = 0; i < allBeforeHandles.length; i++) {
				const fn = allBeforeHandles[i]
				let r: unknown = forward(fn(context as any))
				if (typeof (r as any)?.then === 'function') r = forward(await r)

				const deriveMode = upgradeDeriveModes?.[i]

				// a derived error answers like a `beforeHandle`'s: thrown above
				if (deriveMode !== undefined && !(r instanceof ElysiaStatus)) {
					if (
						r &&
						(typeof r === 'object' || typeof r === 'function')
					) {
						if (deriveMode) {
							const previous = context
							context = replaceDeriveContext(context, r)
							for (const key of Reflect.ownKeys(r))
								registerDeriveDisposable(
									context,
									(context as any)[key],
									previous
								)
						} else mergeDerive(context, r)
					}
				} else if (r !== undefined) {
					return await finalizeUpgradeResponse(
						r,
						(context as any).set,
						context,
						afterResponse
					)
				}
			}

			for (const key in context)
				if (wsMembers.has(key))
					throw new Error(
						`[Elysia] WS ${route[1]}: context key "${key}" (from derive or decorate) collides with a WebSocket property; rename it`
					)

			let upgradeHeaders: Iterable<[string, any]> | undefined
			if (hook.upgrade != null) {
				const r =
					typeof hook.upgrade === 'function'
						? hook.upgrade(context as any)
						: hook.upgrade
				const resolved = forward(
					typeof (r as any)?.then === 'function' ? await r : r
				)
				if (
					resolved instanceof ElysiaStatus ||
					resolved instanceof Response
				)
					return await finalizeUpgradeResponse(
						resolved,
						(context as any).set,
						context,
						afterResponse
					)

				if (resolved && typeof resolved === 'object')
					upgradeHeaders =
						resolved instanceof Headers
							? resolved
							: Object.entries(resolved)
			}

			const server = (app as any).server as Server | null
			if (!server)
				return await finalizeUpgradeResponse(
					problemResponse({
						status: 500,
						type: 'internal-server-error',
						title: 'Internal Server Error',
						detail: 'WebSocket upgrade requires a running server. Call .listen() first.'
					}),
					(context as any).set,
					context,
					afterResponse
				)

			// the 101 carries what the hooks wrote, as an HTTP answer would:
			// signed cookies and `set.headers`, the `upgrade` headers on top.
			// A failed sign throws into the error lane before any upgrade
			const set = (context as any).set as Context['set']
			if (signCookies) await signCookies(set)
			handleSet(set)

			let headers = set.headers as any
			if (upgradeHeaders) {
				// a copy: a refused upgrade answers from `set` without these
				headers = new Headers(headers)
				for (const [key, value] of upgradeHeaders)
					if (key.toLowerCase() !== 'set-cookie')
						headers.set(key, value)
					else
						for (const cookie of list(value))
							headers.append(key, cookie)
			}

			upgraded = server.upgrade(request, {
				headers,
				data: {
					id: undefined,
					context: context as any,
					validator: responseValidator,
					defaultValidator: defaultResponseValidator,
					open: onOpen as any,
					message: hook.message ? dispatchMessage : undefined,
					drain: onDrain as any,
					close: onClose as any,
					ping: onPing as any,
					pong: onPong as any
				} satisfies WSConnectionData
			})

			if (!upgraded)
				return await finalizeUpgradeResponse(
					new Response('Expected a websocket connection', {
						status: 400
					}),
					(context as any).set,
					context,
					afterResponse
				)
		} catch (error) {
			// a forged signed cookie reads as absent, as on a route's error lane
			if (signCookies)
				Reflect.set((context as any).set, '~forgedAbsent', 1)

			return await finalizeOwnError(app, context, error, signCookies)
		} finally {
			// once afterResponse is scheduled, it releases them after its own
			if (
				!upgraded &&
				(context as any)['~dispose'] &&
				!(context as any)._arf
			)
				void drainDisposables(context)
		}
	}

	return [fetchHandler, pickWSOptions(hook)] as const
}

function pickWSOptions(hook: AnyWSLocalHook) {
	const options: Partial<WebSocketHandler<any>> = nullObject()
	for (const k of wsOptions)
		if ((hook as any)[k] !== undefined)
			(options as any)[k] = (hook as any)[k]

	return options
}

export function resolveWSOptions(
	entries: WSOptionsEntry[],
	quiet?: boolean
): WSOptions | undefined {
	if (!entries || entries.length === 0) return undefined
	if (entries.length === 1) return { ...entries[0].value }

	const ordered = entries.toSorted((a, b) => b.depth - a.depth)

	const result = {} as WSOptions
	let warned: Set<string> | undefined

	for (const entry of ordered)
		for (const key in entry.value) {
			const incoming = (entry.value as any)[key]
			if (
				key in result &&
				(result as any)[key] !== incoming &&
				!quiet &&
				!warned?.has(key)
			) {
				;(warned ??= new Set()).add(key)
				console.warn(
					`[Elysia] Conflicting WebSocket option '${key}' across .use(websocket()). Using nearest-root registration.`
				)
			}

			;(result as any)[key] = incoming
		}

	return result
}

const wsLimits = ['maxPayloadLength', 'backpressureLimit', 'idleTimeout']
const routeOwnedKeys = new WeakMap<WSOptions, Set<string>>()

export function accumulateWSOptions(
	target: WSOptions,
	routeOptions: WSOptions,
	quiet?: boolean
) {
	let owned = routeOwnedKeys.get(target)
	if (!owned) routeOwnedKeys.set(target, (owned = new Set()))

	for (const key in routeOptions) {
		const incoming = (routeOptions as any)[key]
		const current = (target as any)[key]

		if (key in target && current !== incoming) {
			if (isBun && !quiet) {
				console.warn(
					`[Elysia] Conflicting per-route WebSocket option '${key}'\nBun uses one global WebSocket config per server, per-route values are not enforced (for limits the strictest route wins, otherwise the last-registered route).`
				)
			}

			// deliberately not gated on `isBun`: the merge, not the warning,
			// is where the safety lives
			if (
				owned.has(key) &&
				typeof current === 'number' &&
				typeof incoming === 'number' &&
				current < incoming &&
				wsLimits.includes(key)
			)
				continue
		}

		owned.add(key)
		;(target as any)[key] = incoming
	}
}

const MAX_INFLIGHT_MESSAGES = 256

export function declaredWSOptions(app: AnyElysia) {
	const config =
		resolveWSOptions(app['~ext']!.capability!.ws!.options!, true) ??
		(nullObject() as WSOptions)

	for (const route of app['~routes'])
		if (route[0] === 'WS' && route[4])
			accumulateWSOptions(
				config,
				pickWSOptions(route[4] as AnyWSLocalHook) as WSOptions,
				true
			)

	return config
}

export function buildGlobalWSHandler(): WebSocketHandler<WSConnectionData> {
	let lifecycle:
		| {
				closing: boolean
				sockets: Set<ServerWebSocket<WSConnectionData>>
				run<T, Args extends unknown[]>(
					callback: (...args: Args) => T,
					...args: Args
				): T
		  }
		| undefined
	const runLifecycle = <T, Args extends unknown[]>(
		callback: (...args: Args) => T,
		...args: Args
	) => (lifecycle ? lifecycle.run(callback, ...args) : callback(...args))
	function getElysia(ws: ServerWebSocket<WSConnectionData>): ElysiaWS<any> {
		let elysia = ws.data.elysia
		if (!elysia) {
			elysia = new ElysiaWS(ws as any, ws.data.context as any)
			ws.data.elysia = elysia
			ws.data.context = undefined
		}
		return elysia
	}

	const sendErrMsg = (ws: ServerWebSocket<any>, error: unknown) => {
		try {
			ws.send(
				typeof (error as any)?.message === 'string'
					? (error as any).message
					: 'Internal Server Error'
			)
		} catch {}
	}

	const releaseLifecycle = (ws: ServerWebSocket<WSConnectionData>) => {
		if (!isSocketQuiet(ws)) return

		// closed and nothing in flight: the connection's derive values go
		const elysia = ws.data.elysia as { '~dispose'?: unknown } | undefined
		if (elysia?.['~dispose']) void drainDisposables(elysia)

		if (!lifecycle?.closing) {
			delete (
				ws.data as WSConnectionData & { '~lifecycleRun'?: unknown }
			)['~lifecycleRun']
			lifecycle?.sockets.delete(ws)
		}
	}

	const admit = (ws: ServerWebSocket<WSConnectionData>) => {
		const data = ws.data
		const inflight = (data.inflight ?? 0) + 1
		if (inflight > MAX_INFLIGHT_MESSAGES) {
			try {
				ws.close(1013, 'Too many in-flight messages')
			} catch {}
			return false
		}
		data.inflight = inflight

		return true
	}

	const release = (ws: ServerWebSocket<WSConnectionData>) => {
		const data = ws.data
		const inflight = data.inflight
		if (inflight) {
			data.inflight = inflight - 1
			if (inflight === 1 && data.closeHandlerInvoked) releaseLifecycle(ws)
		}
	}

	function dispatch(
		ws: ServerWebSocket<WSConnectionData>,
		message: string | Buffer
	) {
		let result
		try {
			result = ws.data.message!(getElysia(ws), message)
		} catch (error) {
			// Sync throw from dispatch: send a last-resort frame and bail.
			release(ws)
			sendErrMsg(ws, error)
			return
		}

		if (result instanceof Promise)
			result.then(
				() => release(ws),
				(error) => {
					release(ws)
					sendErrMsg(ws, error)
				}
			)
		else release(ws)
	}

	function dispatchControl(
		ws: ServerWebSocket<WSConnectionData>,
		callback: NonNullable<WSConnectionData['ping']>,
		data: Buffer
	) {
		let result
		try {
			result = runLifecycle(callback, getElysia(ws), data)
		} catch (error) {
			release(ws)
			throw error
		}

		if (result instanceof Promise)
			trackWSSettling(ws.data, result, () => release(ws))
		else release(ws)
	}

	const handler: WebSocketHandler<WSConnectionData> = {
		message(ws, message) {
			const data = ws.data
			if (lifecycle?.closing || data.closeHandlerInvoked) return
			if (!data.message) return

			if (!admit(ws)) return

			const opening = data.opening
			if (opening)
				return void opening.then(() => {
					if (
						lifecycle?.closing ||
						data.closeHandlerInvoked ||
						ws.readyState > 1
					)
						return release(ws)
					dispatch(ws, message)
				})

			dispatch(ws, message)
		},
		open(ws) {
			if (lifecycle)
				Object.defineProperty(ws.data, '~lifecycleRun', {
					configurable: true,
					value: lifecycle.run
				})
			lifecycle?.sockets.add(ws)
			ws.data.release = releaseLifecycle
			if (lifecycle?.closing) {
				// The open handler never ran, so the close handler must not
				// tear down state that was never acquired
				ws.data.closeHandlerInvoked = true
				try {
					ws.terminate()
				} catch {}
				return
			}

			const open = ws.data.open
			const result = open && runLifecycle(open, getElysia(ws))
			if (result instanceof Promise) {
				const data = ws.data
				data.opening = new Promise((resolve) => {
					data.opened = () => {
						data.opening = data.opened = undefined
						resolve()
					}
				})
				trackWSSettling(data, result, () => {
					data.opened?.()
					releaseLifecycle(ws)
				})
			}
		},
		drain(ws) {
			if (lifecycle?.closing) return
			const elyWs = getElysia(ws)

			drainWaiters(elyWs)
			const drain = ws.data.drain
			trackWSSettling(ws.data, drain && runLifecycle(drain, elyWs), () =>
				releaseLifecycle(ws)
			)
		},
		close(ws, code, reason) {
			const elyWs = getElysia(ws)
			drainWaiters(elyWs)

			if (ws.data.closeHandlerInvoked) return releaseLifecycle(ws)

			ws.data.closeHandlerInvoked = true

			let result: void | Promise<void>
			try {
				const close = ws.data.close
				result = close && runLifecycle(close, elyWs, code, reason)
			} finally {
				if (!(result! instanceof Promise)) releaseLifecycle(ws)
			}
			if (result instanceof Promise) {
				const closing = result.catch(() => {})
				trackWSSettling(ws.data, closing, () => releaseLifecycle(ws))
			}
		},
		ping(ws, data) {
			if (lifecycle?.closing || ws.data.closeHandlerInvoked) return
			const ping = ws.data.ping
			if (!ping || !admit(ws)) return
			dispatchControl(ws, ping, data)
		},
		pong(ws, data) {
			if (lifecycle?.closing || ws.data.closeHandlerInvoked) return
			const pong = ws.data.pong
			if (!pong || !admit(ws)) return
			dispatchControl(ws, pong, data)
		}
	}

	Object.defineProperty(handler, '~lifecycle', {
		set(value) {
			lifecycle = value
		}
	})

	return handler
}
