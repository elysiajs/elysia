import { emptyResponse, getNotFound } from './utils'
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
	problem,
	titleOf,
	validationProblemBase,
	PROBLEM_JSON
} from '../error'
import { hasHeaderShorthand, StatusMap } from '../constants'
import {
	EmptyObject,
	assign,
	defineProperty,
	entries,
	extractPath,
	getPrototypeOf,
	hasOwn,
	isFn,
	isNotEmpty,
	isPlainObject,
	isStr,
	isThenable
} from '../utils'
import { materializeSetHeaders } from '../adapter/utils'

import type { Context } from '../context'
import type { AppHook } from '../types'

// one descriptor for every error: per-error closures cost ~150 B a response
// and drop the context to dictionary mode on V8
const lazyProp = (key: string, compute: (c: any) => unknown) => ({
	configurable: true,
	enumerable: true,
	get(this: any) {
		const value = compute(this)
		defineData(this, key, value)

		return value
	},
	set(this: any, value: unknown) {
		defineData(this, key, value)
	}
})

const lazyQuery = lazyProp('query', (c) =>
	parseQueryFromURL(c.request.url, c.qi)
)

const lazyHeaders = lazyProp('headers', ({ request: { headers } }) =>
	hasHeaderShorthand ? headers.toJSON() : Object.fromEntries(headers)
)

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
			: entries(source)) {
			const key = name.toLowerCase()
			if (key === 'vary' || key.startsWith('access-control-'))
				headers[key] = value as string
		}

		return internalServerErrorResponse(undefined, headers)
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
	isStr(type)
		? error?.['~verr'] !== true &&
			error?.constructor?.name !== 'ValidationError'
		: isHTTPError(error)

export function adoptErrorType(result: any, error: any) {
	const body = result?.response
	const type = error?.type

	if (
		!isStr(type) ||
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
			...(isStr(code) ? { code } : {})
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
	if (isFn(error?.toResponse))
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
	isStr(status) ? (StatusMap[status as keyof StatusMap] ?? +status) : status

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
		!isStr(response) && (error instanceof Error || Error.isError?.(error))
			? undefined
			: response

	if (declared !== undefined && !(masked && typeof declared === 'object'))
		return declared

	if (masked) return mask

	const message = error.message ?? ''

	return asDetail && message === '' && !hasOwn(error, 'message')
		? undefined
		: message
}

/**
 * RFC 9457 extension members of an error claiming a problem type. Sync
 * only: anything but a plain object, a Promise included, adds nothing.
 * `type`, `code` and `status` stay the error's own, `detail` only when a
 * string
 */
function extensionOf(self: any) {
	const extension = self.extension
	const members = isFn(extension) && extension.call(self)

	// a parsed query or body is an EmptyObject, built by this same copy
	if (
		!isPlainObject(members) &&
		!(members && getPrototypeOf(members) === EmptyObject.prototype)
	)
		return

	// no Object.prototype on the chain: an own `__proto__` key stays a member
	const served = new EmptyObject()

	for (const [key, value] of entries(members))
		// a function is behavior, not data: `toJSON`, `next` or `then` would
		// take over how the document is served
		if (
			!isFn(value) &&
			key !== 'type' &&
			key !== 'code' &&
			key !== 'status' &&
			(key !== 'detail' || isStr(value))
		)
			served[key] = value

	return served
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

	// the error's own body failed to build (a throwing custom `error`
	// callback): response validation stays a masked 500, reading nothing
	// more from the error
	if (error?.['~verr'] === true)
		return send(
			error.type === 'response'
				? internalServerErrorResponse(undefined)
				: problem(validationProblemBase)
		)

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
		if (headers) assign(materializeSetHeaders(context.set), headers)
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
		includeCode = claimsProblem,
		ext = members
	) => {
		const code = includeCode ? self.code : undefined

		return send(
			problem((served ?? 500) as any, {
				type: isStr(type) ? type : 'about:blank',
				...(isStr(code) ? { code } : {}),
				// before `detail`: the error's own wins over its extension's
				...ext,
				// left out, not `undefined`: a `mapResponse` hook sees this body
				...(detail === undefined ? {} : { detail: detail as string })
			})
		)
	}

	const sendDetail = (): unknown => {
		let detail: unknown
		try {
			const raw = self.detail
			detail = isFn(raw) ? undefined : raw
			if (claimsProblem) members = extensionOf(self)
		} catch (cause) {
			return failed(cause)
		}

		if (detail !== undefined) {
			mergeHeaders()
			return sendProblem(detail)
		}

		if (!claimsProblem) return legacy()

		mergeHeaders()

		// A masked 5xx `detail` names the status it serves, as `title` does
		return sendProblem(
			// an extension's `detail` wins over the message
			members?.detail ??
				statusFallbackBody(error, served, titleOf(served), true)
		)
	}

	const errorWithStatus = error instanceof Error && typeof status === 'number'
	if (
		owned ||
		(errorWithStatus && status >= 100 && !(isProduction() && status >= 500))
	) {
		let val: unknown
		try {
			const raw = self.value
			val = isFn(raw) ? (claimsProblem ? raw.call(self) : undefined) : raw
		} catch (cause) {
			return failed(cause)
		}

		if (val === undefined) return sendDetail()
		// Only `value` is awaited, a promised `detail` is plain data
		if (val instanceof Promise)
			return val.then(
				(resolved: unknown) =>
					resolved === undefined
						? sendDetail()
						: (mergeHeaders(), send(resolved)),
				failed
			)

		mergeHeaders()
		return send(val)
	}

	if (claimsProblem && errorWithStatus && status >= 500)
		return sendProblem(titleOf(status), false, undefined)

	return legacy()
}

export function applyErrorStatus(context: Context, error: any) {
	// the native lane leaves the url unread (see `~light`)
	if (context.path === undefined && context.request?.url)
		extractPath(context.request.url, context)

	materializeSetHeaders(context.set)
	if (error?.status) context.set.status = errorStatus(error.status)
	else default500(context.set)
}

type Sign = ((set: Context['set']) => unknown) | undefined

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
	cachedNotFound = false,
	abortOn = false
) {
	const total = onErrors?.length ?? 0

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
		const mapper: typeof mapResponse = sign
			? (response, set, context) =>
					mapResponse(response, set, context, sign)
			: mapResponse

		let response: any
		if (result === undefined)
			response =
				cachedNotFound &&
				!sign &&
				error instanceof NotFound &&
				error.response === 'Not Found' &&
				!context.set.cookie &&
				!isNotEmpty(context.set.headers)
					? getNotFound()
					: fallbackResponse(context, error, mapper)
		else if (result instanceof Error) {
			// a returned error is served as one no hook answers, at its own status
			// @ts-expect-error
			context.error = result
			context.set.status = errorStatus((result as any).status)
			response = fallbackResponse(context, result, mapper)
		} else {
			if (result instanceof ElysiaStatus || result instanceof Response)
				context.set.status = result.status
			else default500(context.set)

			response = mapper(
				adoptErrorType(result, error),
				context.set,
				context
			)
		}

		return isThenable(response)
			? Promise.resolve(response).then((response) =>
					signed(context, response)
				)
			: signed(context, response)
	}

	const settleOrAbort = (
		context: Context,
		error: any,
		result: unknown,
		sign: Sign
	) =>
		abortOn &&
		((context as any)['~sig'] ??= context.request.signal).aborted
			? emptyResponse.clone()
			: settle(context, error, result, sign)

	const run = (
		context: Context,
		error: any,
		sign: Sign,
		i: number
	): unknown => {
		for (; i < total; i++) {
			if (abortOn && i > 0 && (context as any)['~sig']?.aborted) break
			const result = onErrors![i](context as any)

			if (isThenable(result)) {
				if (abortOn)
					(context as any)['~sig'] ??= context.request.signal
				const next = i + 1
				return Promise.resolve(result).then((result) =>
					result === undefined
						? run(context, error, sign, next)
						: settleOrAbort(context, error, result, sign)
				)
			}

			if (result !== undefined)
				return settleOrAbort(context, error, result, sign)
		}

		return settleOrAbort(context, error, undefined, sign)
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
				defineProperty(context, 'headers', lazyHeaders)
		}
		// @ts-expect-error
		context.error = error
		if (allowUnsafe && (error as any)?.['~verr'] === true)
			(error as ValidationError).allowUnsafeValidationDetails = true
		applyErrorStatus(context, error)
		if (
			(context as any).query === undefined &&
			(context as any).qi !== undefined
		)
			defineProperty(context, 'query', lazyQuery)

		return run(context, error, sign, 0)
	}
}
