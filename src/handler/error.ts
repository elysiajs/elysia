import { getNotFound } from './utils'
import { parseQueryFromURL } from '../parse-query'
import {
	NotFound,
	type ValidationError,
	ElysiaStatus,
	type HTTPError,
	defineData,
	isHTTPError,
	isProduction,
	internalServerErrorResponse,
	internalServerErrorBodyString,
	problemBody,
	titleOf,
	validationProblemBase,
	PROBLEM_JSON
} from '../error'
import { hasHeaderShorthand, StatusMap } from '../constants'
import {
	EmptyObject,
	extractPath,
	isNotEmpty,
	isPlainObject,
	isThenable
} from '../utils'
import { materializeSetHeaders } from '../adapter/utils'

import type { Context } from '../context'
import type { AppHook } from '../types'

// one descriptor for every error: per-error closures cost ~150 B a response
// and drop the context to dictionary mode on V8
const lazyQuery = {
	configurable: true,
	enumerable: true,
	get(this: any) {
		const value = parseQueryFromURL(this.request.url, this.qi)
		defineData(this, 'query', value)

		return value
	},
	set(this: any, value: unknown) {
		defineData(this, 'query', value)
	}
}

function parseQuery(context: Context) {
	const c = context as any

	if (c.query !== undefined || c.qi === undefined) return

	Object.defineProperty(context, 'query', lazyQuery)
}

const lazyHeaders = {
	configurable: true,
	enumerable: true,
	get(this: any) {
		const { headers } = this.request
		const value = hasHeaderShorthand
			? headers.toJSON()
			: Object.fromEntries(headers)

		defineData(this, 'headers', value)

		return value
	},
	set(this: any, value: unknown) {
		defineData(this, 'headers', value)
	}
}

// from failed cookie signing
export const signFailed = (set: Context['set']) =>
	(set as { '~signFailed'?: true })['~signFailed'] === true ||
	(!Object.isExtensible(set) &&
		(set.cookie as { '~signFailed'?: true } | undefined)?.[
			'~signFailed'
		] === true)

/**
 * The 500 an error ends in once it cannot be settled: reads nothing from
 * either error, sends no cookie and only the CORS headers, never throws
 */
export function maskedResponse(context: Context, thrown: unknown) {
	try {
		console.error(thrown)
	} catch {}

	const headers: Record<string, string> = { 'content-type': PROBLEM_JSON }
	try {
		context.set.status = 500

		const source = context.set.headers as any
		for (const [name, value] of source instanceof Headers
			? source
			: Object.entries(source)) {
			const key = name.toLowerCase()
			if (key === 'vary' || key.startsWith('access-control-'))
				headers[key] = value as string
		}

		return new Response(internalServerErrorBodyString(undefined), {
			status: 500,
			headers
		})
	} catch {
		return internalServerErrorResponse(undefined)
	}
}

/**
 * Whether an error claims a problem type, judged on `type` as the caller
 * read it once: a getter read again could answer anything else, `undefined`
 * included
 */
export const claimsProblemType = (error: any, type: unknown) =>
	typeof type === 'string'
		? error?.['~verr'] !== true &&
			error?.constructor?.name !== 'ValidationError'
		: isHTTPError(error)

export function adoptErrorType(result: any, error: any) {
	const body = result?.response
	const type = error?.type

	if (
		typeof type !== 'string' ||
		!claimsProblemType(error, type) ||
		body?.type !== 'about:blank' ||
		result.headers?.['content-type'] !== PROBLEM_JSON
	)
		return result

	const code = error.code

	return new ElysiaStatus(
		result.status,
		{
			...body,
			type,
			...(typeof code === 'string' ? { code } : {})
		},
		result.headers
	)
}

const default500 = (set: Context['set']) => {
	if (set.status === undefined || set.status === 200) set.status = 500
}

// Response served once every error hook has declined the error
function fallbackResponse(
	context: Context,
	error: any,
	mapResponse: (
		response: unknown,
		set: Context['set'],
		context?: Context
	) => unknown
): unknown {
	let r: unknown
	// only `toResponse` itself falls back: a throwing map is not retried
	if (typeof error?.toResponse === 'function')
		try {
			r = error.toResponse()
		} catch {}

	const fallback = () => fallbackErrorResponse(context, error, mapResponse)
	const respond = (v: unknown) =>
		v instanceof Response
			? mapResponse(v, context.set, context)
			: fallback()

	return r instanceof Promise ? r.then(respond, fallback) : respond(r)
}

export const resolveStatus = (status: unknown) =>
	typeof status === 'string'
		? (StatusMap[status as keyof StatusMap] ?? +status)
		: status

export function errorStatus(status: unknown) {
	const resolved = resolveStatus(status)

	return typeof resolved === 'number' &&
		resolved % 1 === 0 &&
		resolved >= 200 &&
		resolved <= 599
		? resolved
		: 500
}

/**
 * Body served by an error that carries a status but no usable body:
 * its declared `response`, otherwise its message, or `mask` in its place
 * on a production 5xx
 */
export function statusFallbackBody(
	error: any,
	status: unknown,
	mask = 'Internal Server Error',
	asDetail?: boolean
) {
	const masked = isProduction() && (status as number) >= 500
	const response = error.response
	const declared =
		typeof response !== 'string' &&
		(error instanceof Error || Error.isError?.(error))
			? undefined
			: response

	if (declared !== undefined && !(masked && typeof declared === 'object'))
		return declared

	if (masked) return mask

	const message = error.message ?? ''

	return asDetail && message === '' && !Object.hasOwn(error, 'message')
		? undefined
		: message
}

function problemOf(
	self: any,
	type: unknown,
	detail: unknown,
	status: number,
	claimsProblem: boolean,
	members?: Record<string, unknown>
) {
	const code = claimsProblem ? self.code : undefined

	return new ElysiaStatus(
		status as any,
		problemBody({
			type: typeof type === 'string' ? type : 'about:blank',
			...(typeof code === 'string' ? { code } : {}),
			// before `detail`: the error's own wins over its extension's
			...members,
			// left out, not `undefined`: a `mapResponse` hook sees this body
			...(detail === undefined ? {} : { detail: detail as string }),
			status
		}),
		{ 'content-type': PROBLEM_JSON }
	)
}

/**
 * RFC 9457 extension members of an error claiming a problem type. Sync
 * only: anything but a plain object, a Promise included, adds nothing.
 * `type`, `code` and `status` stay the error's own, `detail` only when a
 * string
 */
export function extensionOf(self: any) {
	const extension = self.extension
	const members = typeof extension === 'function' && extension.call(self)

	// a parsed query or body is an EmptyObject, built by this same copy
	if (
		!isPlainObject(members) &&
		!(members && Object.getPrototypeOf(members) === EmptyObject.prototype)
	)
		return

	// no Object.prototype on the chain: an own `__proto__` key stays a member
	const served = new EmptyObject()

	for (const [key, value] of Object.entries(members))
		// a function is behavior, not data: `toJSON`, `next` or `then` would
		// take over how the document is served
		if (
			typeof value !== 'function' &&
			key !== 'type' &&
			key !== 'code' &&
			key !== 'status' &&
			(key !== 'detail' || typeof value === 'string')
		)
			served[key] = value

	return served
}

export function readAnnotation(
	self: any,
	key: 'value' | 'detail',
	claimsProblem: boolean
) {
	const annotation = self[key]

	return typeof annotation === 'function'
		? claimsProblem && key === 'value'
			? annotation.call(self)
			: undefined
		: annotation
}

export function fallbackErrorResponse(
	context: Context,
	error: any,
	mapResponse: (
		response: unknown,
		set: Context['set'],
		context?: Context
	) => unknown
): unknown {
	const send = (value: unknown) => mapResponse(value, context.set, context)

	if (error instanceof ElysiaStatus || error instanceof Response)
		return send(error)

	const self = (error ?? {}) as HTTPError & {
		readonly value?: unknown
		readonly detail?: unknown
	}
	const status = self.status
		? errorStatus(self.status)
		: resolveStatus(self.status)
	const owned = isHTTPError(error)
	// Read once: what the claim is checked on is what gets served
	const type: unknown = self.type
	const claimsProblem = claimsProblemType(error, type)
	const served = (
		typeof status === 'number' ? status : resolveStatus(context.set.status)
	) as number

	// An error inside the error path has nowhere left to fall
	const failed = (cause: unknown) => maskedResponse(context, cause)

	// Only this copy's HTTPError: another Error's `headers` may be an HTTP
	// client's copy of an upstream response (openai v4's APIError), so it is
	// not even read
	const mergeHeaders = () => {
		const headers = owned && self.headers
		if (headers) Object.assign(materializeSetHeaders(context.set), headers)
	}

	// Legacy lane: what an error that never self-described has always served
	const legacy = (): unknown => {
		if (error?.status) return send(statusFallbackBody(error, status))

		if (error?.message != null) default500(context.set)

		return send(internalServerErrorResponse(error))
	}

	// read past `value`: a response it served never runs `extension`
	let members: Record<string, unknown> | undefined
	const sendProblem = (
		detail: unknown,
		code = claimsProblem,
		ext = members
	) => send(problemOf(self, type, detail, served, code, ext))

	const serveMessage = () => {
		if (!claimsProblem) return legacy()

		mergeHeaders()

		// A masked 5xx `detail` names the status it serves, as `title` does
		return sendProblem(
			// an extension's `detail` wins over the message
			members?.detail ??
				statusFallbackBody(error, served, titleOf(served), true)
		)
	}

	const serveAnnotation = (key: 'value' | 'detail'): unknown => {
		let annotation: unknown

		try {
			annotation = readAnnotation(self, key, claimsProblem)
			if (key === 'detail' && claimsProblem) members = extensionOf(self)
		} catch (cause) {
			return failed(cause)
		}

		if (annotation === undefined)
			return key === 'value' ? serveAnnotation('detail') : serveMessage()

		// Only `value` is awaited, a promised `detail` is plain data
		if (key === 'value' && annotation instanceof Promise)
			return annotation.then((resolved: unknown) => {
				// Resolving `undefined` annotates nothing, fall to `detail`
				if (resolved === undefined) return serveAnnotation('detail')

				mergeHeaders()

				return send(resolved)
			}, failed)

		mergeHeaders()

		return key === 'value' ? send(annotation) : sendProblem(annotation)
	}

	// the error's own body failed to build (a throwing custom `error`
	// callback): response validation stays a masked 500, reading nothing
	// more from the error
	if (error?.['~verr'] === true)
		return send(
			error.type === 'response'
				? internalServerErrorResponse(undefined)
				: new ElysiaStatus(422, problemBody(validationProblemBase), {
						'content-type': PROBLEM_JSON
					})
		)

	const errorWithStatus = error instanceof Error && typeof status === 'number'
	if (
		owned ||
		(errorWithStatus && status >= 100 && !(isProduction() && status >= 500))
	)
		return serveAnnotation('value')

	if (claimsProblem && errorWithStatus && status >= 500)
		return sendProblem(titleOf(status), false, undefined)

	return legacy()
}

export function applyErrorStatus(context: Context, error: any) {
	// the native lane leaves the url unread (see `~light`)
	if (context.path === undefined && context.request?.url)
		extractPath(context.request.url, context)

	if (error?.status) context.set.status = errorStatus(error.status)
	else default500(context.set)
}

type Sign = ((set: Context['set']) => unknown) | undefined

const isPristineNotFound = (context: Context, error: any) =>
	error instanceof NotFound &&
	error.response === 'Not Found' &&
	!context.set.cookie &&
	!isNotEmpty(context.set.headers)

/**
 * Dispatches an error to its hooks once, then settles it: an answer or a
 * declined error. A hook that throws, or a failure while settling, throws
 * out to the caller, which masks it (see `finalizeError`).
 *
 * A route that ran its hooks inline passes `step`: 1 settles `result`, 2
 * masks `error`
 */
export function createErrorHandler(
	onErrors: AppHook['error'] | undefined,
	mapResponse: (
		response: unknown,
		set: Context['set'],
		...any: unknown[]
	) => unknown,
	allowUnsafe = false,
	// no mapResponse hook: a declined plain 404 is the cached one
	cachedNotFound = false
) {
	const total = onErrors?.length ?? 0

	const map = (sign: Sign): typeof mapResponse =>
		sign
			? (response, set, context) =>
					mapResponse(response, set, context, sign)
			: mapResponse

	const serve = (
		context: Context,
		error: any,
		result: unknown,
		sign: Sign
	) => {
		const mapper = map(sign)
		if (result === undefined)
			return cachedNotFound && !sign && isPristineNotFound(context, error)
				? getNotFound()
				: fallbackResponse(context, error, mapper)

		// a returned error is served as one no hook answers, at its own status
		if (result instanceof Error) {
			// @ts-expect-error
			context.error = result
			context.set.status = errorStatus((result as any).status)

			return fallbackResponse(context, result, mapper)
		}

		if (result instanceof ElysiaStatus || result instanceof Response)
			context.set.status = result.status
		else default500(context.set)

		return mapper(adoptErrorType(result, error), context.set, context)
	}

	const signed = (context: Context, response: unknown) =>
		signFailed(context.set)
			? maskedResponse(context, new Error('Failed to sign cookies'))
			: response

	const settle = (
		context: Context,
		error: any,
		result: unknown,
		sign: Sign
	) => {
		const response = serve(context, error, result, sign) as any

		return isThenable(response)
			? Promise.resolve(response).then((response) =>
					signed(context, response)
				)
			: signed(context, response)
	}

	const run = (
		context: Context,
		error: any,
		sign: Sign,
		i: number
	): unknown => {
		for (; i < total; i++) {
			const result = onErrors![i](context as any)

			if (isThenable(result))
				// eslint-disable-next-line sonarjs/function-inside-loop -- continuation for the hook at index i
				return Promise.resolve(result).then((result) =>
					result === undefined
						? run(context, error, sign, i + 1)
						: settle(context, error, result, sign)
				)

			if (result !== undefined)
				return settle(context, error, result, sign)
		}

		return settle(context, error, undefined, sign)
	}

	return (
		context: Context,
		error: Error,
		sign?: Sign,
		result?: unknown,
		step?: 1 | 2
	) => {
		if (step === 2) return maskedResponse(context, error)
		if (step) return settle(context, error, result, sign)

		if (total) {
			materializeSetHeaders(context.set)
			if (context.headers === undefined)
				Object.defineProperty(context, 'headers', lazyHeaders)
		}
		// @ts-expect-error
		context.error = error
		if (allowUnsafe && (error as any)?.['~verr'] === true)
			(error as ValidationError).allowUnsafeValidationDetails = true
		applyErrorStatus(context, error)
		parseQuery(context)

		return run(context, error, sign, 0)
	}
}
