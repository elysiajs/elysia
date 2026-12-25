import {
	createResponseHandler,
	createStreamHandler,
	handleFile,
	handleSet,
	hget,
	hput,
	isImmutableFileStatus,
	isNullBodyStatus,
	materializeSetHeaders,
	toWebBody
} from '../utils'

import { isProduction } from '../../universal/is-production'
import type { ElysiaFile } from '../../universal/file'
import {
	defaultHeaderInit,
	defaultHeaders,
	defaultSetMarker,
	isBun,
	isElysiaFile
} from '../../constants'
import { Cookie } from '../../cookie/cookie'
import {
	dropBody,
	ELYSIA_TO_FORM_DATA,
	EmptyObject,
	entries,
	getPrototypeOf,
	isArray,
	isNotEmpty,
	isThenable,
	list
} from '../../utils'
import {
	ElysiaStatus,
	internalServerErrorBody,
	PROBLEM_JSON
} from '../../error'

import type { Context } from '../../context'
import type { MaybePromise } from '../../types'

const textPlainInit = {
	headers: { 'content-type': 'text/plain' }
} as const

function handleElysiaFile(
	file: ElysiaFile,
	set: Context['set'] = {
		headers: new EmptyObject()
	},
	request?: Request
) {
	const contentType = file.type

	const headers = materializeSetHeaders(set)
	// unknown extension: keep the runtime's content-type
	if (contentType !== 'application/octet-stream')
		hput(headers, 'content-type', contentType, 1)

	const stats = file.stats
	if (stats)
		return stats.then((stat) => {
			const size = stat.size as number

			if (size !== undefined && !isImmutableFileStatus(set.status))
				hput(headers, 'content-length', size)

			return handleFile(file, set, request, size)
		}) as any

	return handleFile(file.value as any, set, request)
}

// undici fills a FormData body from a loop that a cancel can't stop, and its
// next chunk then throws outside any promise
function handleForm(form: FormData, set?: Context['set']): Response {
	if (isBun) return new Response(form, set as ResponseInit)

	const multipart = new Response(form)

	return multipart.blob().then((blob) => {
		set ??= { headers: new EmptyObject() }
		// a Blob lowercases its type, and a boundary is case-sensitive
		hput(
			materializeSetHeaders(set),
			'content-type',
			multipart.headers.get('content-type'),
			1
		)

		return new Response(blob, set as ResponseInit)
	}) as any
}

// a plain object or array, which needs no lookup by class name
const isPlainJSON = (value: any, proto: unknown) =>
	proto === Array.prototype ||
	((proto === Object.prototype ||
		proto === EmptyObject.prototype ||
		proto === null) &&
		typeof value.next !== 'function')

const textHeaders = isBun ? undefined : textPlainInit

function mapByTag(
	response: unknown,
	set: Context['set'] | undefined,
	request: Request | undefined,
	owned: boolean | undefined,
	hasSet: boolean
): Response {
	const activeSet = hasSet ? set : undefined

	const type = typeof response
	if (type === 'string') {
		if (!hasSet)
			return isBun
				? new Response(response as string)
				: new Response(response as string, textHeaders)

		if (!isBun && !hget(set!.headers, 'content-type'))
			hput(materializeSetHeaders(set!), 'content-type', 'text/plain')

		// a literal here costs no allocation under Bun AOT
		return new Response(response as string, {
			status: set!.status as number,
			statusText: (set as ResponseInit).statusText,
			headers: set!.headers as any
		})
	}

	if (response == null)
		return hasSet
			? new Response(null, set as ResponseInit)
			: new Response('')

	if (type === 'number' || type === 'boolean')
		return hasSet
			? new Response(
					(response as number | boolean) + '',
					set as ResponseInit
				)
			: new Response((response as number | boolean) + '')

	const proto = getPrototypeOf(response)
	if (isPlainJSON(response, proto))
		return hasSet
			? Response.json(response, set as ResponseInit)
			: Response.json(response)

	const ctor = proto?.constructor
	switch (
		typeof ctor === 'function'
			? ctor.name
			: typeof (response as any).next === 'function'
				? ''
				: undefined
	) {
		case 'ElysiaForm':
			if (typeof (response as any)[ELYSIA_TO_FORM_DATA] === 'function')
				return handleForm(
					(response as any)[ELYSIA_TO_FORM_DATA](),
					activeSet
				)
			break

		case 'Object':
			if (typeof (response as any)?.next === 'function')
				return handleStream(
					response as any,
					set,
					request,
					undefined,
					owned
				) as any

			return Response.json(response, activeSet as ResponseInit)

		case 'ElysiaFile':
			return handleElysiaFile(response as ElysiaFile, activeSet, request)

		case 'File':
		case 'Blob':
			return handleFile(response as Blob, activeSet, request)

		case 'ElysiaStatus':
			return withStatus(
				response as ElysiaStatus<200>,
				set,
				request,
				owned
			)

		case 'Array':
		case undefined:
			return Response.json(response, activeSet as ResponseInit)

		case 'Response':
			return hasSet || owned
				? handleResponse(
						response as Response,
						activeSet,
						request,
						owned
					)
				: (response as Response)

		case 'Error':
			return errorToResponse(response as Error, activeSet, request, owned)

		case 'Promise':
			return (response as Promise<any>).then((x) =>
				remap(x, set, request, owned, hasSet)
			) as any

		// ? Maybe response or Blob
		case 'Function':
		case 'AsyncFunction':
		case 'GeneratorFunction':
		case 'AsyncGeneratorFunction':
			return remap((response as Function)(), set, request, owned, hasSet)

		case 'FormData':
			return handleForm(response as FormData, activeSet)
	}

	return mapFallback(response, set, request, owned, hasSet) as Response
}

function mapResponseWithSet(
	response: unknown,
	set: Context['set'],
	request?: Request,
	owned?: boolean
): Response {
	if ((set as any)[defaultSetMarker])
		set = { headers: set.headers, status: undefined, cookie: undefined }

	handleSet(set)

	// A body with a null-body status is a TypeError per the Fetch spec (Node,
	// Deno, workerd); only Bun accepts it. Serve what the status allows
	// instead of a 500, a returned `status()` carries its own status
	if (
		!isBun &&
		isNullBodyStatus(set.status) &&
		!(response instanceof Response) &&
		!(response instanceof ElysiaStatus)
	) {
		dropBody(response)

		return new Response(null, set as ResponseInit)
	}

	return mapByTag(response, set, request, owned, true)
}

function withStatus(
	response: ElysiaStatus<any, any>,
	set: Context['set'] | undefined,
	request?: Request,
	owned?: boolean
) {
	// each member read once and in this order, as the slow lane reads them
	const status = response.status
	const extra = response.headers
	const body = response.response

	if (!set && isBun && !extra) {
		// Bun: a bare string, plain object, or array needs no header record
		if (typeof body === 'string') return new Response(body, { status })
		if (
			body !== null &&
			typeof body === 'object' &&
			isPlainJSON(body, getPrototypeOf(body))
		)
			return Response.json(body, { status })
	}

	if (set) set.status = status
	else set = { status, headers: new EmptyObject() } as Context['set']

	if (extra) {
		const headers = materializeSetHeaders(set)
		for (const [key, value] of entries(extra)) {
			const k = key.toLowerCase()
			if (k !== 'set-cookie') hput(headers, k, value)
			else if (headers instanceof Headers)
				for (const cookie of list(value)) headers.append(key, cookie)
			else
				headers['set-cookie'] = headers['set-cookie']
					? list(headers['set-cookie']).concat(value)
					: value
		}
	}

	return mapResponseWithSet(body, set, request, owned)
}

function mapFast(response: unknown, init?: ResponseInit) {
	if (typeof response === 'string')
		return init !== undefined
			? new Response(response, init)
			: new Response(response)
	if (
		response !== null &&
		typeof response === 'object' &&
		isPlainJSON(response, getPrototypeOf(response))
	)
		return init !== undefined
			? Response.json(response, init)
			: Response.json(response)
}

export function mapResponse(
	response: unknown,
	set: Context['set'],
	request?: Request,
	owned?: boolean
): Response {
	if (Object.hasOwn(set, 'redirect') && !isProduction()) {
		delete (set as any).redirect
		throw new Error(
			'[Elysia] set.redirect was removed in 2.0 — return redirect(url) instead'
		)
	}

	const headers = set.headers
	if (isBun && !set.cookie && (headers as any)[defaultHeaders] === headers) {
		const status = set.status
		const init = (headers as any)[defaultHeaderInit]
		if (
			init !== undefined &&
			(status === undefined || typeof status === 'number')
		) {
			const res = mapFast(
				response,
				status === undefined ? init : { status, headers: init.headers }
			)
			if (res !== undefined) return res
		}

		return mapResponseWithSet(response, set, request, owned)
	}

	if (
		set.status !== undefined ||
		set.cookie ||
		(headers as any)[defaultHeaders] === headers ||
		isNotEmpty(headers)
	)
		return mapResponseWithSet(response, set, request, owned)

	if (typeof response === 'string')
		return isBun
			? new Response(response)
			: new Response(response, textHeaders)

	return mapByTag(response, set, request, owned, false)
}

export function mapCompactResponse(
	response: unknown,
	request?: Request,
	owned?: boolean
): Response {
	if (typeof response === 'string')
		return isBun
			? new Response(response)
			: new Response(response, textHeaders)

	if (
		response !== null &&
		typeof response === 'object' &&
		getPrototypeOf(response) === Object.prototype &&
		typeof (response as any).next !== 'function'
	)
		return Response.json(response)

	return mapByTag(response, undefined, request, owned, false)
}

export function errorToResponse(
	error: Error & { toResponse?(): MaybePromise<Response> },
	set?: Context['set'],
	request?: Request,
	owned = false
) {
	if (error?.toResponse) {
		const targetSet =
			set ?? ({ headers: new EmptyObject() } as Context['set'])

		const apply = (resolved: unknown) => {
			if (resolved instanceof Response) targetSet.status = resolved.status
			return mapResponse(resolved, targetSet, request, owned)
		}

		const raw = error.toResponse()

		return (
			isThenable(raw) ? Promise.resolve(raw).then(apply) : apply(raw)
		) as Response
	}

	const status =
		set?.status && set.status !== 200 ? (set.status as number) : 500

	const body = internalServerErrorBody(error)
	body.status = status

	const headers = set ? materializeSetHeaders(set) : new EmptyObject()
	hput(headers, 'content-type', PROBLEM_JSON)

	return new Response(JSON.stringify(body), { status, headers })
}

function mapFallback(
	response: unknown,
	set?: Context['set'],
	request?: Request,
	owned = false,
	hasSet = false
): Response | undefined {
	const activeSet = hasSet ? set : undefined

	// recheck Response, Promise, Error because some library may extends Response
	if (response instanceof Response)
		return hasSet || owned
			? handleResponse(response, activeSet, request, owned)
			: response

	if (response instanceof Error)
		return errorToResponse(response as Error, activeSet, request, owned)

	if (response instanceof ElysiaStatus)
		return withStatus(response, set, request, owned)

	if (isElysiaFile(response))
		return handleElysiaFile(response, activeSet, request)

	if (
		typeof response === 'object' &&
		response !== null &&
		typeof (response as any)[ELYSIA_TO_FORM_DATA] === 'function'
	)
		return handleForm((response as any)[ELYSIA_TO_FORM_DATA](), activeSet)

	if (
		// @ts-expect-error
		typeof response?.next === 'function' ||
		response instanceof ReadableStream
	)
		return handleStream(
			response as any,
			set,
			request,
			undefined,
			owned
		) as any

	const next = (x: unknown) => remap(x, set, request, owned, hasSet)

	if (isThenable(response)) return Promise.resolve(response).then(next) as any

	// custom class with an array-like value
	// eg. Bun.sql`` result
	if (isArray(response))
		return Response.json(response, activeSet as ResponseInit) as any

	// @ts-expect-error
	if (typeof response?.toResponse === 'function')
		return next((response as any).toResponse())

	if (Cookie.isCookie(response)) return next(response.value)

	return new Response(toWebBody(response), activeSet as ResponseInit)
}

function remap(
	response: unknown,
	set: Context['set'] | undefined,
	request?: Request,
	owned?: boolean,
	hasSet?: boolean
) {
	return hasSet
		? mapResponseWithSet(response, set!, request, owned)
		: set
			? mapResponse(response, set, request, owned)
			: mapCompactResponse(response, request, owned)
}

const handleResponse = createResponseHandler()

const handleStream = createStreamHandler({
	mapResponse,
	mapCompactResponse
})
