import {
	EmptyObject,
	isByteStream,
	isNotEmpty,
	isThenable,
	list,
	nullObject,
	sseData,
	textEncoder
} from '../utils'
import {
	defaultHeaders,
	hasHeaderShorthand,
	isBun,
	skipClone,
	StatusMap
} from '../constants'
import { ElysiaStatus } from '../error'

import { serializeCookie } from '../cookie/serialize'
import type { ElysiaFile } from '../universal/file'
import type { Context } from '../context'

import { isBorrowedResponse } from './response-ownership'

const setCookie = 'set-cookie' as const
const contentTypeHeader = 'content-type' as const
const octetStream = 'application/octet-stream' as const

// header names are case-insensitive: the spelling a handler already used for `k`
export function headerKey(h: Record<string, unknown>, k: string) {
	if (h[k] === undefined)
		for (const key in h)
			if (key.length === k.length && key.toLowerCase() === k) return key

	return k
}

export const hget = (h: Headers | Record<string, unknown>, k: string) =>
	h instanceof Headers ? h.get(k) : h[headerKey(h, k)]

// write a header on either shape; `soft` keeps a present key on Headers
// and a truthy value on a plain object
export function hput(
	h: Headers | Record<string, unknown>,
	k: string,
	v: unknown,
	soft?: 1
) {
	if (h instanceof Headers) {
		if (!soft || !h.has(k)) h.set(k, v as string)
		return
	}

	const key = headerKey(h, k)
	if (!soft || !h[key]) h[key] = v
}

export function materializeSetHeaders(set: Context['set']) {
	const headers = set.headers
	if ((headers as any)[defaultHeaders] !== headers) return headers

	return (set.headers = Object.assign(new EmptyObject(), headers))
}

const sseFormat = (data: string) => sseData(data) + '\n'
const identityFormat = (data: string) => data

export const isImmutableFileStatus = (status: unknown) =>
	status === 206 || status === 304 || status === 412 || status === 416

const isNullBodyStatus = (status: unknown) =>
	status === 204 || status === 205 || status === 304

export function normalizeContentType(contentType: string) {
	if (contentType === 'application/json') return contentType

	const end = contentType.indexOf(';')
	return (end === -1 ? contentType : contentType.slice(0, end))
		.trim()
		.toLowerCase()
}

function isResumable(request: Request, headers?: Context['set']['headers']) {
	const validator = request.headers.get('if-range')
	if (!validator) return true
	if (!headers) return false

	return (
		validator === hget(headers, 'last-modified') ||
		// weak etag !== same bytes
		(validator === hget(headers, 'etag') && !validator.startsWith('W/'))
	)
}

// A Node stream is not safe to cancel so convert it to web stream
// undici keeps the file open when cancelled unread and closes outside any promise
// `Readable.toWeb` enqueues after a cancel so both end the process
export function toWebBody(body: any) {
	if (
		isBun ||
		typeof body?.pipe !== 'function' ||
		typeof body[Symbol.asyncIterator] !== 'function' ||
		// already read or destroyed: left for Response to refuse
		body.readableDidRead ||
		body.readableAborted
	)
		return body

	// an error that finds no reader would end the process
	body.on?.('error', () => {})

	let iterator: AsyncIterator<unknown>

	return new ReadableStream(
		{
			async pull(controller) {
				const { done, value } = await (iterator ??=
					body[Symbol.asyncIterator]()).next()

				if (done) return controller.close()

				controller.enqueue(
					typeof value === 'string'
						? textEncoder.encode(value)
						: // copied as undici does
							value instanceof Uint8Array ||
							  value instanceof ArrayBuffer
							? new Uint8Array(value as Uint8Array)
							: value
				)
			},
			cancel() {
				body.destroy?.()
			}
		},
		{ highWaterMark: 0 }
	)
}

export function handleFile(
	response: File | Blob | ElysiaFile,
	set?: Context['set'],
	request?: Request,
	size = (response as File | Blob).size
): Response {
	const rangeHeader =
		(set?.status ?? 200) === 200 && request?.headers.get('range')

	if (rangeHeader && isResumable(request!, set?.headers)) {
		const match = /^bytes=(\d*)-(\d*)/i.exec(rangeHeader)
		if (match) {
			let start: number
			let end: number

			if (!match[1] && match[2]) {
				const suffix = parseInt(match[2])
				start = Math.max(0, size - suffix)
				end = size - 1
			} else {
				start = match[1] ? parseInt(match[1]) : 0
				end = match[2]
					? Math.min(parseInt(match[2]), size - 1)
					: size - 1
			}

			const setHeaders = set?.headers ?? new EmptyObject()
			const rangeRes = (
				body: Blob | null,
				status: number,
				headers: Record<string, string>
			) =>
				new Response(body, {
					status,
					headers: mergeHeaders(new Headers(headers), setHeaders)
				})

			if ((!match[1] && !match[2]) || start >= size || start > end)
				return rangeRes(null, 416, {
					'content-range': `bytes */${size}`,
					'content-length': '0'
				})

			return rangeRes(
				toWebBody(
					(response as any).slice(start, end + 1, response.type)
				),
				206,
				{
					'accept-ranges': 'bytes',
					'content-range': `bytes ${start}-${end}/${size}`,
					'content-length': String(end - start + 1)
				}
			)
		}
	}

	const body = toWebBody(
		'value' in response ? response.value : response
	) as Blob
	const immutable = !!set && isImmutableFileStatus(set.status)

	const defaultHeader: Record<string, string> = immutable
		? new EmptyObject()
		: { 'accept-ranges': 'bytes' }
	if (!immutable && size)
		defaultHeader['content-range'] = `bytes 0-${size - 1}/${size}`

	if (!set)
		return new Response(body, size ? { headers: defaultHeader } : undefined)

	if (set.headers instanceof Headers) {
		for (const key in defaultHeader)
			hput(set.headers, key, defaultHeader[key], 1)

		if (immutable) {
			set.headers.delete('content-length')
			set.headers.delete('accept-ranges')
		}

		return new Response(body, set as any)
	}

	return new Response(body, {
		status: set.status as number,
		headers: Object.assign(defaultHeader, set.headers)
	})
}

function normalizeHeaders(set: Context['set']) {
	const headers = set.headers
	if (!(headers instanceof Headers)) return

	const flat: Record<string, unknown> = new EmptyObject()

	for (const [key, value] of headers) if (key !== setCookie) flat[key] = value

	const cookies = headers.getSetCookie()
	if (cookies.length) flat[setCookie] = cookies

	set.headers = flat as Context['set']['headers']
}

export function parseSetCookies(headers: Headers, setCookies: string[]) {
	if (!headers) return headers

	headers.delete(setCookie)

	for (let i = 0; i < setCookies.length; i++)
		headers.append(setCookie, setCookies[i])

	return headers
}

export function responseToSetHeaders(response: Response, set?: Context['set']) {
	if (set) {
		if (set.headers instanceof Headers) normalizeHeaders(set)
		materializeSetHeaders(set)
	}

	const headers: Record<string, any> = set?.headers ?? new EmptyObject()
	if (response) {
		if (hasHeaderShorthand)
			Object.assign(headers, response.headers.toJSON())
		else
			for (const [key, value] of response.headers.entries())
				headers[key] = value
	}

	// ? `content-encoding` prevents response streaming
	if (headers['content-encoding']) delete headers['content-encoding']

	if (set?.headers) {
		if (set.status === undefined || set.status === 200)
			set.status = response.status
		return set
	}

	return { headers, status: set?.status ?? 200 }
}

interface CreateHandlerParameter {
	mapResponse(
		response: unknown,
		set: Context['set'],
		request?: Request,
		owned?: boolean
	): Response
	mapCompactResponse(
		response: unknown,
		request?: Request,
		owned?: boolean
	): Response
}

const describesFields = (schema: any): boolean =>
	schema?.type === 'object' ||
	schema?.type === 'array' ||
	!!schema?.allOf?.some(describesFields)

const hasFields = (value: unknown) =>
	Array.isArray(value) ||
	Object.prototype.toString.call(value) === '[object Object]'

const hasToSSE = (v: any) => typeof v?.toSSE === 'function'

// an sse() payload carries a `toSSE` function; a data chunk with a key of
// that name is not one
const unwrapChunk = (chunk: any, value: any, typedSSE: boolean) =>
	hasToSSE(chunk)
		? { ...chunk, ...value, data: value.data }
		: typedSSE
			? value.data
			: value

function cleanChunk(validator: any, chunk: any, typedSSE: boolean) {
	const payload = hasToSSE(chunk)
		? { ...chunk }
		: typedSSE
			? { data: chunk }
			: chunk

	if (validator.Clean)
		return hasFields(payload) || !describesFields(validator.schema)
			? unwrapChunk(chunk, validator.Clean(payload), typedSSE)
			: chunk

	try {
		const parsed: any = validator.EncodeFrom(payload, 'response', true)

		return parsed instanceof Promise
			? parsed.then(
					(value) => unwrapChunk(chunk, value, typedSSE),
					() => chunk
				)
			: unwrapChunk(chunk, parsed, typedSSE)
	} catch {
		return chunk
	}
}

async function safeReturn(target?: AsyncIterator<unknown>) {
	try {
		await target?.return?.()
	} catch {}
}

export function createStreamHandler({
	mapResponse,
	mapCompactResponse
}: CreateHandlerParameter) {
	return async (
		generator: Generator | AsyncGenerator | ReadableStream,
		set?: Context['set'],
		request?: Request,
		skipFormat?: boolean,
		owned = false
	) => {
		// `null` request = static pre-mapping (`mapStaticValue`), don't consume
		if (request === null) return undefined!

		if (isByteStream(generator)) {
			if (generator.locked)
				throw new TypeError(
					'Cannot transfer a locked or consumed byte stream'
				)

			if (set) {
				handleSet(set)
				hput(
					materializeSetHeaders(set),
					contentTypeHeader,
					octetStream,
					1
				)
			}

			return new Response(
				generator,
				set
					? (set as ResponseInit)
					: { headers: { [contentTypeHeader]: octetStream } }
			)
		}

		// taken before the first pull: a stream the error hook answers with
		// is not this route's response
		const pickChunk = (set as any)?.['~chunk']
		if (pickChunk) (set as any)['~chunk'] = undefined

		const typedSSE =
			!skipFormat && 'sse' in generator && (generator as any).sse === true
		const sourceIterator =
			typeof (generator as any).next === 'function'
				? (generator as AsyncIterator<unknown>)
				: undefined

		// Since ReadableStream doesn't have next, init might be undefined
		let init = (
			typedSSE ? undefined : (generator as Generator).next?.()
		) as IteratorResult<unknown> | undefined

		// a native Promise first (an own `then` may shadow its method), then
		// any thenable a custom iterator hands back, as the later pulls do
		if (isThenable(init)) init = (await init) as IteratorResult<unknown>

		// nothing is sent yet: a status yielded first is the response, as if
		// returned
		if (init?.value instanceof ElysiaStatus && !init.done) {
			await safeReturn(sourceIterator)
			;(init as IteratorResult<unknown>).done = true
		}

		const sign = (set as { '~sign'?: Function } | undefined)?.['~sign']
		if (sign)
			try {
				await sign(set)
			} catch (error) {
				await safeReturn(sourceIterator)

				throw error
			}

		if (set) handleSet(set)

		const yieldedStream = init?.value instanceof ReadableStream
		if (yieldedStream)
			// @ts-ignore
			generator = init.value
		else if (init && (typeof init?.done === 'undefined' || init?.done)) {
			let value = init.value
			if (pickChunk) {
				if (isThenable(value)) value = await value

				const wrapped = value instanceof ElysiaStatus
				const validator = pickChunk(
					wrapped ? value.status : (set?.status ?? 200)
				)
				if (validator) {
					let body = wrapped ? value.response : value
					if (isThenable(body)) body = await body

					if (typeof (body as any)?.next === 'function') {
						if (set) (set as any)['~chunk'] = pickChunk
					} else if (
						!(body instanceof Error) &&
						!(body instanceof Response) &&
						!(body instanceof ReadableStream)
					)
						body = await validator.EncodeFrom(
							body,
							'response',
							true
						)

					if (wrapped) value.response = body
					else value = body
				}
			}

			return set
				? mapResponse(value, set, request, owned)
				: mapCompactResponse(value, request, owned)
		}

		// Node, Deno and workerd throw on a body with such a status, which a
		// generator sets on its first step
		if (!isBun && set && isNullBodyStatus(set.status)) {
			await safeReturn(sourceIterator)
			if (generator instanceof ReadableStream)
				generator.cancel().catch(() => {})

			return new Response(null, set as ResponseInit)
		}

		// Check if stream is from a pre-formatted Response body
		const isSSE =
			typedSSE ||
			(!skipFormat &&
				// First SSE result is wrapped with sse(), an `sse` key of a
				// data chunk says nothing
				((hasToSSE(init?.value) ? init!.value.sse : undefined) ??
					// @ts-ignore ReadableStream is wrapped with sse()
					generator?.sse ??
					(set &&
						(
							hget(set.headers, contentTypeHeader) as
								| string
								| undefined
						)?.startsWith('text/event-stream'))))

		const format = isSSE ? sseFormat : identityFormat

		const contentType = isSSE
			? 'text/event-stream'
			: init?.value && typeof init?.value === 'object'
				? ArrayBuffer.isView(init.value)
					? octetStream
					: 'application/json'
				: 'text/plain'

		set ??= { status: 200, headers: new EmptyObject() } as Context['set']
		const headers = materializeSetHeaders(set)

		// a body is framed by its size or by chunks, never both (RFC 9112 6.2)
		if (!typedSSE && hget(headers, 'content-length') == null)
			hput(headers, 'transfer-encoding', 'chunked', 1)
		hput(headers, contentTypeHeader, contentType, 1)
		hput(headers, 'cache-control', 'no-cache', 1)

		const sourceStream =
			generator instanceof ReadableStream ? generator : undefined

		const iterator: AsyncIterator<unknown> = sourceStream
			? streamIterator(sourceStream)
			: (sourceIterator ?? (generator as any)[Symbol.asyncIterator]())

		const outerIterator =
			yieldedStream && !init!.done ? sourceIterator : undefined

		let end = false
		let finalizing: Promise<void> | undefined
		let onAbort: (() => void) | undefined
		const signal = request?.signal

		const finalize = (
			mode: 'close' | 'error',
			controller?: ReadableStreamDefaultController,
			error?: unknown
		) => {
			if (end) return finalizing

			end = true
			if (signal && onAbort) {
				signal.removeEventListener('abort', onAbort)
				onAbort = undefined
			}
			finalizing = safeReturn(iterator).then(() =>
				safeReturn(outerIterator)
			)

			if (!controller) return finalizing

			try {
				if (mode === 'error') controller.error(error)
				else controller.close()
			} catch {}
		}

		// Synchronous except for a Blob, whose bytes arrive later: an async
		// function here cost a Promise and an await per chunk
		const enqueueValue = (
			controller: ReadableStreamDefaultController,
			value: unknown
		): Promise<void> | undefined => {
			let chunk: Uint8Array
			if (hasToSSE(value))
				// @ts-ignore
				chunk = textEncoder.encode(value.toSSE())
			else if (value instanceof Blob)
				return value.arrayBuffer().then((buffer) => {
					controller.enqueue(new Uint8Array(buffer))
				})
			else if (value instanceof ArrayBuffer) chunk = new Uint8Array(value)
			else if (ArrayBuffer.isView(value))
				chunk = new Uint8Array(
					value.buffer,
					value.byteOffset,
					value.byteLength
				)
			else
				chunk = textEncoder.encode(
					format(
						typeof value === 'object'
							? JSON.stringify(value)
							: (value as any).toString()
					)
				)

			controller.enqueue(chunk)
		}

		const validator = sourceStream
			? undefined
			: pickChunk?.(set.status ?? 200)

		const enqueueWith = (validator: any): typeof enqueueValue =>
			validator?.Clean || validator?.mayReturnPromise
				? (controller, value) => {
						const cleaned = cleanChunk(validator, value, typedSSE)

						return cleaned instanceof Promise && cleaned !== value
							? cleaned.then(enqueueValue.bind(null, controller))
							: enqueueValue(controller, cleaned)
					}
				: enqueueValue

		const enqueueChunk = enqueueWith(validator)

		// one controller per stream: the pull callbacks are made once, not per
		// chunk
		let controller!: ReadableStreamDefaultController

		const fail = (error: unknown) => {
			finalize('error', controller, error)
		}

		// `null` / `undefined` are skipped; returning without an enqueue
		// would leave the stream waiting for a pull that never comes
		const step = (
			result: IteratorResult<unknown>
		): Promise<void> | undefined => {
			while (true) {
				if (result.done || end) {
					finalize('close', controller)
					return
				}

				const chunk = result.value
				// the status line is sent: the body of a yielded status, under
				// its own schema, is the last chunk
				if (chunk instanceof ElysiaStatus)
					return Promise.resolve(
						chunk.response != null &&
							enqueueWith(
								sourceStream
									? undefined
									: pickChunk?.(chunk.status)
							)(controller, chunk.response)
					).then(() => finalize('close', controller))

				if (chunk != null) return enqueueChunk(controller, chunk)

				const next = iterator.next() as
					| IteratorResult<unknown>
					| Promise<IteratorResult<unknown>>
				if (isThenable(next)) return Promise.resolve(next).then(step)

				result = next as IteratorResult<unknown>
			}
		}

		return new Response(
			new ReadableStream(
				{
					start(c) {
						controller = c

						if (signal) {
							onAbort = () => finalize('close', controller)

							if (signal.aborted) onAbort()
							else
								signal.addEventListener('abort', onAbort, {
									once: true
								})
						}

						if (!init || yieldedStream || init.value == null) return

						try {
							return enqueueChunk(controller, init.value)?.catch(
								fail
							)
						} catch (error) {
							fail(error)
						}
					},

					pull() {
						// Respect abort/cancel that happened between pull() calls.
						if (end) return

						// A sync generator steps without a microtask per chunk
						try {
							const next = iterator.next() as
								| IteratorResult<unknown>
								| Promise<IteratorResult<unknown>>

							// a custom async iterator may hand back any thenable
							return (
								isThenable(next)
									? Promise.resolve(next).then(step)
									: step(next as IteratorResult<unknown>)
							)?.catch(fail)
						} catch (error) {
							fail(error)
						}
					},

					cancel() {
						finalize('close')
					}
				},
				typedSSE ? { highWaterMark: 0 } : undefined
			),
			set as any
		)
	}
}

export async function* streamResponse(response: Response) {
	const body = response.body
	if (body) yield* body as any
}

export function handleSet(set: Context['set']) {
	if (typeof set.status === 'string')
		set.status = StatusMap[set.status as keyof typeof StatusMap]

	if (set.headers instanceof Headers) normalizeHeaders(set)

	const proto = Object.getPrototypeOf(set.headers)
	if (
		proto !== null &&
		proto !== Object.prototype &&
		proto !== EmptyObject.prototype
	) {
		const flat: Record<string, unknown> = new EmptyObject()

		for (const key of Object.keys(set.headers)) flat[key] = set.headers[key]
		set.headers = flat as Context['set']['headers']
	}

	if (set.cookie && isNotEmpty(set.cookie)) {
		const pending = (set as { '~sign'?: Function })['~sign']?.(set)
		if (pending) {
			pending.catch(() => {})
			throw new Error(
				'[Elysia] a signed cookie was written while the response was mapped'
			)
		}

		materializeSetHeaders(set)
		const cookie = serializeCookie(set.cookie)

		if (cookie) {
			const key = headerKey(set.headers, setCookie)
			const existing = set.headers[key] as string | string[] | undefined
			if (key !== setCookie) delete set.headers[key]

			if (existing) {
				const kept = list(existing)
				const added = list(cookie).filter(
					(value) => !kept.includes(value)
				)

				set.headers[setCookie] = (
					added.length ? kept.concat(added) : existing
				) as any
			} else set.headers[setCookie] = cookie
		}
	}

	if (set.headers[setCookie] && Array.isArray(set.headers[setCookie]))
		set.headers = parseSetCookies(
			new Headers(set.headers as any) as Headers,
			set.headers[setCookie]
		) as any
}

function applySetHeaders(
	target: Headers,
	setHeaders: Context['set']['headers'],
	present: Headers
) {
	let cookies: string[] | undefined
	for (const [key, value] of setHeaders instanceof Headers
		? setHeaders
		: (Object.entries(setHeaders) as [string, string][]))
		if (key.length === 10 && key.toLowerCase() === setCookie) {
			cookies ??= target.getSetCookie()
			for (const cookie of list(value))
				if (!cookies.includes(cookie)) {
					target.append(setCookie, cookie)
					cookies.push(cookie)
				}
		} else if (!present.has(key)) target.set(key, value)
}

function mergeHeaders(
	responseHeaders: Headers,
	setHeaders: Context['set']['headers']
) {
	const headers = new Headers(responseHeaders)
	applySetHeaders(headers, setHeaders, responseHeaders)

	return headers
}

function cancelPropagatingBody(
	clonedBody: ReadableStream,
	orphanedBranch: ReadableStream,
	preserveOrphan = false
) {
	const reader = clonedBody.getReader()

	return new ReadableStream({
		async pull(controller) {
			const { done, value } = await reader.read()

			if (done) controller.close()
			else controller.enqueue(value)
		},
		cancel(reason) {
			if (preserveOrphan) {
				// Tee waits for every branch before resolving cancellation
				// Detach this response while leaving the owner reusable branch intact
				reader.cancel(reason).catch(() => {})
				return
			}

			orphanedBranch.cancel(reason)
			return reader.cancel(reason)
		}
	})
}

export function createResponseHandler() {
	return (
		response: Response,
		set?: Context['set'],
		request?: Request,
		owned = false
	) => {
		// Framework-fresh Response (error/static clone-at-source): single-owner
		if (skipClone.has(response) && !response.bodyUsed) {
			skipClone.delete(response)
			owned = true
		}

		const explicitlyBorrowed = isBorrowedResponse(response)
		const borrowed = !owned || explicitlyBorrowed
		const mustClone = owned && explicitlyBorrowed

		if (!borrowed && response.bodyUsed)
			throw new TypeError(
				'Cannot reuse a consumed Response across requests'
			)

		let status: Context['set']['status']

		if (set) {
			status = response.status === 200 ? set.status : response.status
			if (typeof status === 'string')
				status = StatusMap[status as keyof typeof StatusMap]
			const statusUnchanged =
				status === undefined || status === response.status

			if (
				!mustClone &&
				statusUnchanged &&
				!set.cookie &&
				!isNotEmpty(set.headers)
			)
				return response
		} else if (!mustClone) return response

		if (!borrowed && response.body?.locked)
			throw new TypeError('Cannot patch a Response whose body is locked')

		let body = response.body

		// Node, Deno and workerd throw on a body with such a status
		if (set && isNullBodyStatus(status)) {
			if (!borrowed) body?.cancel().catch(() => {})
			body = null
		} else if (borrowed) {
			const cloned = response.clone()

			body =
				cloned.body && response.body
					? cancelPropagatingBody(
							cloned.body,
							response.body,
							explicitlyBorrowed
						)
					: cloned.body
		}

		return new Response(body, {
			headers: set
				? mergeHeaders(response.headers, set.headers)
				: response.headers,
			status: (set ? status : response.status) as any,
			statusText: response.statusText
		})
	}
}

function teeChunkCost(chunk: unknown) {
	if (typeof chunk === 'string') return chunk.length
	if (typeof chunk === 'object' && chunk !== null) {
		const size =
			(chunk as { byteLength?: number }).byteLength ??
			(chunk as { size?: number }).size
		if (typeof size === 'number') return size
	}

	return 64
}

const doneResult = { done: true as const, value: undefined } as const

interface Pending<T> {
	resolve: (r: IteratorResult<T>) => void
	reject: (e: unknown) => void
}

function streamIterator(source: ReadableStream): AsyncIterator<unknown> {
	let reader:
		| {
				read(): Promise<IteratorResult<unknown>>
				cancel(reason?: unknown): Promise<void>
				releaseLock(): void
		  }
		| undefined

	return {
		next: () => (reader ??= source.getReader()).read(),
		async return(reason?: unknown) {
			if (!reader) {
				await source.cancel(reason)
				return doneResult
			}

			try {
				await reader.cancel(reason)
			} finally {
				reader.releaseLock()
			}

			return doneResult
		}
	}
}

/**
 * Tee a returned `ReadableStream` so afterResponse, `defer()` and derive
 * dispose wait for it, as for a tee'd generator. A `bytes()` stream is left
 * alone (exact-stream contract), and so is a `Response`: reading its `.body`
 * would move it off Bun's native send path
 */
export function observeStream(
	source: ReadableStream
):
	| [ReadableStream, AsyncIterable<unknown>, AsyncIterableIterator<unknown>]
	| undefined {
	if (source.locked || isByteStream(source)) return

	const [value, observer] = tee({
		[Symbol.asyncIterator]: () => streamIterator(source)
	})

	const body = new ReadableStream(
		{
			async pull(controller) {
				try {
					const result = await value.next()
					if (result.done) controller.close()
					else controller.enqueue(result.value)
				} catch (error) {
					controller.error(error)
				}
			},
			cancel(reason) {
				return value.return?.(reason) as Promise<void> | undefined
			}
		},
		{ highWaterMark: 0 }
	)

	if ((source as any).sse === true) (body as any).sse = true

	// the value branch, stopped by an exit that never sends `body`
	return [body, observer, value]
}

function makeAsyncIter<T>(
	next: () => Promise<IteratorResult<T>>,
	onStop?: () => void
) {
	return Object.assign(nullObject() as AsyncIterableIterator<T>, {
		[Symbol.asyncIterator]() {
			return this
		},
		next,
		return: (result?: unknown) => {
			onStop?.()
			return Promise.resolve({ done: true as const, value: result as T })
		},
		throw: (error?: unknown) => {
			onStop?.()
			return Promise.reject(error)
		}
	})
}

/**
 * Split async source into a value iterator and a completion iterator
 *
 * A producer drains the source ahead of the value consumer (response/client)
 *
 * To prevent long/infinite stream, the unconsumed window is capped:
 * Producer backpressures whenever the window hits `cap` ENTRIES or
 * `capBytes` bytes, whichever comes first
 *
 * The second iterator yields nothing: it settles once the source ends
 * (rejects with its error) or the value iterator returns, which stops
 * the source so an infinite one can't keep afterResponse waiting
 */
export function tee<T>(
	source: AsyncIterable<T>,
	// backpressure
	cap = 64,
	capBytes = 1 << 22 // 4MiB
): AsyncIterableIterator<T>[] {
	const iterator: AsyncIterator<T> | Iterator<T> =
		(source as AsyncIterable<T>)[Symbol.asyncIterator]?.() ??
		(source as unknown as Iterable<T>)[Symbol.iterator]()

	const buffer: T[] = []
	const sizes: number[] = []
	let windowBytes = 0
	let done = false
	let stopped = false
	let failed = false
	let sourceError: unknown
	// a generator's `return` value is the response when nothing was yielded
	let end: IteratorResult<T> = doneResult as IteratorResult<any>
	let drainResume: (() => void) | null = null
	let pending: Pending<T> | null = null

	let finish!: Pending<T>
	const completed = new Promise<IteratorResult<T>>(
		(resolve, reject) => (finish = { resolve, reject })
	)
	// nobody may await the completion iterator
	completed.catch(() => {})

	const takePending = () => {
		const p = pending
		pending = null
		return p
	}
	const atCap = () => buffer.length >= cap || windowBytes >= capBytes

	const resumeProducer = () => {
		const resume = drainResume
		if (resume) {
			drainResume = null
			resume()
		}
	}

	const stop = () => {
		takePending()?.resolve(doneResult)

		if (stopped) return
		stopped = done = true
		buffer.length = sizes.length = windowBytes = 0
		resumeProducer()

		try {
			const r = iterator.return?.()
			if (isThenable(r)) Promise.resolve(r).catch(() => {})
		} catch {}

		finish.resolve(doneResult)
	}

	;(async () => {
		try {
			let result: IteratorResult<T> | undefined

			// a yielded status ends the response: the source is not resumed
			// past it
			while (!stopped && !(result?.value instanceof ElysiaStatus)) {
				result = await iterator.next()
				if (stopped) break
				if (result.done) {
					end = result
					break
				}

				// a waiting consumer takes the value directly
				const p = takePending()
				if (p) {
					p.resolve({ done: false, value: result.value })
					continue
				}

				const cost = teeChunkCost(result.value)
				buffer.push(result.value)
				sizes.push(cost)
				windowBytes += cost

				if (atCap() && !stopped)
					await new Promise<void>((resolve) => {
						drainResume = resolve
					})
			}
		} catch (error) {
			// a stopped source has nobody left to fail
			failed = !stopped
			sourceError = error
		} finally {
			done = true

			const p = takePending()
			if (failed) {
				p?.reject(sourceError)
				finish.reject(sourceError)
			} else {
				p?.resolve(end)
				finish.resolve(doneResult)
			}
		}
	})()

	// Synchronous-effect return, see the tee() doc comment
	const value = makeAsyncIter<T>(() => {
		if (buffer.length) {
			const value = buffer.shift()!
			windowBytes -= sizes.shift()!
			if (!atCap()) resumeProducer()

			return Promise.resolve({ done: false, value })
		}

		if (failed) return Promise.reject(sourceError)
		if (done) return Promise.resolve(end)

		return new Promise<IteratorResult<T>>(
			(resolve, reject) => (pending = { resolve, reject })
		)
	}, stop)

	const observer = makeAsyncIter<T>(() => completed)

	// the value branch is what the stream handler frames
	if ((source as any).sse === true) (value as any).sse = true

	return [value, observer]
}
