import { serializeCookie } from '../cookies'
import { hasHeaderShorthand, isNotEmpty, sse, StatusMap } from '../utils'
import { ElysiaCustomStatusResponse } from '../error'

import type { Context } from '../context'
import { env } from '../universal'
import { isBun } from '../universal/utils'
import { MaybePromise } from '../types'

export const handleFile = (
	response: File | Blob,
	set?: Context['set'],
	request?: Request
): Response => {
	if (!isBun && response instanceof Promise)
		return response.then((res) => handleFile(res, set, request)) as any

	const size = response.size

	const rangeHeader = request?.headers.get('range')
	if (rangeHeader) {
		const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader)
		if (match) {
			if (!match[1] && !match[2])
				return new Response(null, {
					status: 416,
					headers: mergeHeaders(
						new Headers({ 'content-range': `bytes */${size}` }),
						set?.headers ?? {}
					)
				})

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

			if (start >= size || start > end) {
				return new Response(null, {
					status: 416,
					headers: mergeHeaders(
						new Headers({ 'content-range': `bytes */${size}` }),
						set?.headers ?? {}
					)
				})
			}

			const contentLength = end - start + 1
			const rangeHeaders = new Headers({
				'accept-ranges': 'bytes',
				'content-range': `bytes ${start}-${end}/${size}`,
				'content-length': String(contentLength)
			})

			// Blob.slice() exists at runtime but is absent from the ESNext lib typings
			// (no DOM lib). Cast through unknown to the minimal interface we need.
			// Pass response.type as third arg so the sliced blob preserves MIME type.
			return new Response(
				(
					response as unknown as {
						slice(
							start: number,
							end: number,
							contentType?: string
						): Blob
					}
				).slice(start, end + 1, response.type),
				{
					status: 206,
					headers: mergeHeaders(rangeHeaders, set?.headers ?? {})
				}
			)
		}
	}

	const immutable =
		set &&
		(set.status === 206 ||
			set.status === 304 ||
			set.status === 412 ||
			set.status === 416)

	const defaultHeader = immutable
		? {}
		: ({
				'accept-ranges': 'bytes',
				'content-range': size
					? `bytes 0-${size - 1}/${size}`
					: undefined
			} as Record<string, string>)

	if (!set && !size) return new Response(response as Blob)

	if (!set)
		return new Response(response as Blob, {
			headers: defaultHeader
		})

	if (set.headers instanceof Headers) {
		for (const key of Object.keys(defaultHeader))
			if (key in set.headers) set.headers.append(key, defaultHeader[key])

		if (immutable) {
			set.headers.delete('content-length')
			set.headers.delete('accept-ranges')
		}

		return new Response(response as Blob, set as any)
	}

	if (isNotEmpty(set.headers))
		return new Response(response as Blob, {
			status: set.status as number,
			headers: Object.assign(defaultHeader, set.headers)
		})

	return new Response(response as Blob, {
		status: set.status as number,
		headers: defaultHeader
	})
}

export const parseSetCookies = (headers: Headers, setCookie: string[]) => {
	if (!headers) return headers

	headers.delete('set-cookie')

	for (let i = 0; i < setCookie.length; i++) {
		const index = setCookie[i].indexOf('=')

		headers.append(
			'set-cookie',
			`${setCookie[i].slice(0, index)}=${
				setCookie[i].slice(index + 1) || ''
			}`
		)
	}

	return headers
}

export const responseToSetHeaders = (
	response: Response,
	set?: Context['set']
) => {
	if (set?.headers) {
		if (response) {
			if (hasHeaderShorthand)
				Object.assign(set.headers, response.headers.toJSON())
			else
				for (const [key, value] of response.headers.entries())
					if (key in set.headers) set.headers[key] = value
		}

		if (set.status === 200) set.status = response.status

		// ? `content-encoding` prevent response streaming
		if (set.headers['content-encoding'])
			delete set.headers['content-encoding']

		return set
	}

	if (!response)
		return {
			headers: {},
			status: set?.status ?? 200
		}

	if (hasHeaderShorthand) {
		set = {
			headers: response.headers.toJSON(),
			status: set?.status ?? 200
		}

		// ? `content-encoding` prevent response streaming
		if (set.headers['content-encoding'])
			delete set.headers['content-encoding']

		return set
	}

	set = {
		headers: {},
		status: set?.status ?? 200
	}

	for (const [key, value] of response.headers.entries()) {
		// ? `content-encoding` prevent response streaming

		if (key === 'content-encoding') continue

		if (key in set.headers) set.headers[key] = value
	}

	return set
}

interface CreateHandlerParameter {
	mapResponse(
		response: unknown,
		set: Context['set'],
		request?: Request
	): Response
	mapCompactResponse(response: unknown, request?: Request): Response
}

const enqueueBinaryChunk = (
	controller: ReadableStreamDefaultController,
	chunk: unknown
): MaybePromise<boolean> => {
	if (chunk instanceof Blob)
		return chunk.arrayBuffer().then((buffer) => {
			controller.enqueue(new Uint8Array(buffer))
			return true as const
		})

	if (chunk instanceof Uint8Array) {
		controller.enqueue(chunk)
		return true
	}

	if (chunk instanceof ArrayBuffer) {
		controller.enqueue(new Uint8Array(chunk))
		return true
	}

	if (ArrayBuffer.isView(chunk)) {
		controller.enqueue(
			new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
		)
		return true
	}

	return false
}

const hasFields = (value: unknown) =>
	Array.isArray(value) ||
	Object.prototype.toString.call(value) === '[object Object]'

const cleanChunk = (
	validator: any,
	chunk: any,
	typedSSE?: boolean
): MaybePromise<unknown> => {
	if (!validator || !hasFields(chunk)) return chunk

	const isSSE = typeof chunk.toSSE === 'function'
	let payload = chunk
	if (isSSE) {
		const { sse: _sse, toSSE: _toSSE, ...rest } = chunk
		payload = rest
	} else if (typedSSE) payload = { data: chunk }

	// toSSE reads the payload it was made with, a cleaned one needs its own
	const unwrap = (value: any) =>
		isSSE
			? sse({ ...payload, ...value, data: value?.data })
			: typedSSE
				? (value?.data ?? chunk)
				: value

	try {
		if (validator.provider === 'standard') {
			const pick = (result: any) =>
				result.issues ? chunk : unwrap(result.value)
			const result = validator.schema['~standard'].validate(payload)

			return result instanceof Promise
				? result.then(pick, () => chunk)
				: pick(result)
		}

		return validator.Clean ? unwrap(validator.Clean(payload)) : chunk
	} catch {
		return chunk
	}
}

export const createStreamHandler =
	({ mapResponse, mapCompactResponse }: CreateHandlerParameter) =>
	async (
		generator: Generator | AsyncGenerator | ReadableStream,
		set?: Context['set'],
		request?: Request,
		skipFormat?: boolean
	) => {
		const validators = (generator as any)['~chunk'] as
			| Record<number, unknown>
			| undefined

		const typedSSE = !skipFormat && (generator as any).sse === true

		let init = (generator as Generator).next?.() as
			| IteratorResult<unknown>
			| undefined

		if (set) handleSet(set)
		if (init instanceof Promise) init = await init

		if (init?.value instanceof ElysiaCustomStatusResponse && !init.done) {
			try {
				await (generator as Generator).return?.(undefined)
			} catch {}

			init = { done: true, value: init.value }
		}

		// Generator or ReadableStream is returned from a generator function
		if (init?.value instanceof ReadableStream) {
			// @ts-ignore
			generator = init.value
		} else if (init && (typeof init?.done === 'undefined' || init?.done)) {
			let value = init.value

			if (validators)
				if (value instanceof ElysiaCustomStatusResponse)
					value.response = await cleanChunk(
						validators[value.code],
						value.response
					)
				else
					value = await cleanChunk(
						validators[(set?.status as number) ?? 200],
						value
					)

			if (set) return mapResponse(value, set, request)

			return mapCompactResponse(value, request)
		}

		// a ReadableStream is sent as is
		let validator =
			typeof (generator as Generator).next === 'function'
				? validators?.[(set?.status as number) ?? 200]
				: undefined

		if (validator && init)
			init.value = await cleanChunk(validator, init.value, typedSSE)

		// Check if stream is from a pre-formatted Response body
		const isSSE =
			!skipFormat &&
			// @ts-ignore First SSE result is wrapped with sse()
			(init?.value?.sse ??
				// @ts-ignore ReadableStream is wrapped with sse()
				generator?.sse ??
				// User explicitly set content-type to SSE
				set?.headers['content-type']?.startsWith('text/event-stream'))

		// a line break inside a chunk continues the event instead of ending it
		const format = isSSE
			? (data: string) =>
					`data: ${data.replace(/\r\n?|\n/g, '\ndata: ')}\n\n`
			: (data: string) => data

		const contentType = isSSE
			? 'text/event-stream'
			: init?.value && typeof init?.value === 'object'
				? 'application/json'
				: 'text/plain'

		if (set?.headers) {
			if (!set.headers['transfer-encoding'])
				set.headers['transfer-encoding'] = 'chunked'
			if (!set.headers['content-type'])
				set.headers['content-type'] = contentType
			if (!set.headers['cache-control'])
				set.headers['cache-control'] = 'no-cache'
		} else
			set = {
				status: 200,
				headers: {
					'content-type': contentType,
					'transfer-encoding': 'chunked',
					'cache-control': 'no-cache',
					connection: 'keep-alive'
				}
			}

		const iterator: AsyncIterator<unknown> =
			typeof (generator as any).next === 'function'
				? (generator as AsyncIterator<unknown>)
				: (generator as any)[Symbol.asyncIterator]()

		let end = false

		return new Response(
			new ReadableStream({
				start(controller) {
					request?.signal?.addEventListener('abort', () => {
						end = true
						iterator.return?.()

						try {
							controller.close()
						} catch {}
					})

					if (
						!init ||
						init.value instanceof ReadableStream ||
						init.value === undefined ||
						init.value === null
					)
						return

					// @ts-ignore
					if (init.value.toSSE)
						// @ts-ignore
						controller.enqueue(init.value.toSSE())
					else if (enqueueBinaryChunk(controller, init.value)) return
					else if (typeof init.value === 'object')
						try {
							controller.enqueue(
								format(JSON.stringify(init.value))
							)
						} catch {
							controller.enqueue(format(init.value.toString()))
						}
					else controller.enqueue(format(init.value.toString()))
				},

				async pull(controller) {
					// Respect abort/cancel that happened between pull() calls.
					if (end) {
						try {
							controller.close()
						} catch {}
						return
					}

					try {
						const { value, done } = await iterator.next()
						let chunk = value

						if (done || end) {
							try {
								controller.close()
							} catch {}
							return
						}

						// the status line is sent: the body of a yielded
						// status, under its own schema, is the last chunk
						if (chunk instanceof ElysiaCustomStatusResponse) {
							end = true
							iterator.return?.()

							validator = validators?.[chunk.code]
							chunk = chunk.response

							if (chunk === undefined || chunk === null) {
								controller.close()
								return
							}
						}

						// null/undefined chunks are skipped; the runtime will
						// call pull() again since nothing was enqueued.
						if (chunk === undefined || chunk === null) return

						if (validator)
							chunk = await cleanChunk(validator, chunk, typedSSE)

						// @ts-ignore
						if (chunk.toSSE)
							// @ts-ignore
							controller.enqueue(chunk.toSSE())
						else if (enqueueBinaryChunk(controller, chunk)) return
						else if (typeof chunk === 'object')
							try {
								controller.enqueue(
									format(JSON.stringify(chunk))
								)
							} catch {
								controller.enqueue(format(chunk.toString()))
							}
						else controller.enqueue(format(chunk.toString()))
					} catch (error) {
						console.warn(error)

						try {
							controller.close()
						} catch {}
					}
				},

				cancel() {
					end = true
					iterator.return?.()
				}
			}),
			set as any
		)
	}

export async function* streamResponse(response: Response) {
	const body = response.body

	if (!body) return

	const reader = body.getReader()
	const decoder = new TextDecoder()

	try {
		while (true) {
			const { done, value } = await reader.read()
			if (done) break

			if (typeof value === 'string') yield value
			else yield decoder.decode(value)
		}
	} finally {
		reader.releaseLock()
	}
}

/**
 * Name of the class a value is created from, to decide how to map it
 *
 * Read from prototype because an own `constructor` key, eg. from a parsed
 * JSON a handler passes through, says nothing about what the value is
 */
export const constructorName = (value: unknown): string | undefined =>
	value === undefined || value === null
		? undefined
		: Object.getPrototypeOf(value)?.constructor?.name

export const handleSet = (set: Context['set']) => {
	if (typeof set.status === 'string') set.status = StatusMap[set.status]

	if (set.cookie && isNotEmpty(set.cookie)) {
		const cookie = serializeCookie(set.cookie)

		if (cookie) set.headers['set-cookie'] = cookie
	}

	if (set.headers['set-cookie'] && Array.isArray(set.headers['set-cookie'])) {
		set.headers = parseSetCookies(
			new Headers(set.headers as any) as Headers,
			set.headers['set-cookie']
		) as any
	}
}

// Merge header by allocating a new one
// In Bun, response.headers can be mutable
// while in Node and Cloudflare Worker is not
// default to creating a new one instead
export function mergeHeaders(
	responseHeaders: Headers,
	setHeaders: Context['set']['headers']
) {
	// Direct clone preserves all headers including multiple set-cookie
	const headers = new Headers(responseHeaders)

	// Merge headers: Response headers take precedence, set.headers fill in non-conflicting ones
	if (setHeaders instanceof Headers)
		for (const key of setHeaders.keys()) {
			if (key === 'set-cookie') {
				if (headers.has('set-cookie')) continue

				for (const cookie of setHeaders.getSetCookie())
					headers.append('set-cookie', cookie)
			} else if (!responseHeaders.has(key))
				headers.set(key, setHeaders?.get(key) ?? '')
		}
	else
		for (const key in setHeaders)
			if (key === 'set-cookie')
				headers.append(key, setHeaders[key] as any)
			else if (!responseHeaders.has(key))
				headers.set(key, setHeaders[key] as any)

	return headers
}

// Mutate `target` Headers in place with non-conflicting entries from `source`.
// Used on Bun against a *clone* of the handler's Response so we can preserve
// the body's identity (e.g. Bun.file) while still merging set.headers without
// polluting the original Response. Rewrapping the response via
// `new Response(response.body, ...)` reads the body as a generic ReadableStream
// and severs the Bun.file association, which is what Bun.serve relies on for
// automatic Range-request handling of `new Response(Bun.file())` — the response
// shape `@elysiajs/static` returns.
function mergeHeadersInPlace(
	target: Headers,
	source: Context['set']['headers']
) {
	if (source instanceof Headers) {
		for (const key of source.keys()) {
			if (key === 'set-cookie') {
				if (target.has('set-cookie')) continue
				for (const cookie of source.getSetCookie())
					target.append('set-cookie', cookie)
			} else if (!target.has(key))
				target.set(key, source.get(key) ?? '')
		}
	} else {
		for (const key in source)
			if (key === 'set-cookie')
				target.append(key, source[key] as any)
			else if (!target.has(key))
				target.set(key, source[key] as any)
	}
}

export function mergeStatus(
	responseStatus: number,
	setStatus: Context['set']['status']
) {
	if (typeof setStatus === 'string') setStatus = StatusMap[setStatus]

	if (responseStatus === 200) return setStatus

	return responseStatus
}

export const createResponseHandler = (handler: CreateHandlerParameter) => {
	const handleStream = createStreamHandler(handler)

	return (response: Response, set: Context['set'], request?: Request) => {
		const mergedStatus = mergeStatus(response.status, set.status)

		// On Bun, when status is unchanged, clone the handler's Response and
		// merge set.headers into the clone. Cloning preserves body identity
		// (Bun.file stays Bun.file), which is what Bun.serve relies on for
		// automatic Range-request handling of `new Response(Bun.file())` —
		// the shape `@elysiajs/static` returns. Rewrapping via
		// `new Response(response.body, ...)` would read the body as a plain
		// ReadableStream and sever that association, breaking 206 / Accept-Ranges
		// for every static asset on Bun (visible mainly as iOS Safari refusing
		// to play <video>; Apple requires byte-range support).
		//
		// Mutating the handler's Response directly would pollute it across
		// requests when the handler returns a cached/shared Response, so we
		// always clone first. Header-merge / streaming-decision both happen
		// against the clone's already-merged headers, so set.headers values
		// (e.g. an explicit transfer-encoding) participate in the decision.
		// On Node / Cloudflare Workers response.headers is immutable, so we
		// fall through to the rewrap path.
		if (isBun && mergedStatus === response.status) {
			const cloned = response.clone()
			mergeHeadersInPlace(cloned.headers, set.headers)

			const needsStreamHandling =
				!cloned.headers.has('content-length') &&
				cloned.headers.get('transfer-encoding') === 'chunked'

			if (!needsStreamHandling) return cloned
			// Streaming required — fall through to the rewrap path. The clone
			// is discarded; the rewrap path reads response.body directly.
		}

		const newResponse = new Response(response.body, {
			headers: mergeHeaders(response.headers, set.headers),
			status: mergedStatus
		})

		if (
			!(newResponse as Response).headers.has('content-length') &&
			(newResponse as Response).headers.get('transfer-encoding') ===
				'chunked'
		)
			return handleStream(
				streamResponse(newResponse as Response),
				responseToSetHeaders(newResponse as Response, set),
				request,
				true // don't auto-format SSE for pre-formatted Response
			) as any

		return newResponse
	}
}

export async function tee<T>(
	source: AsyncIterable<T>,
	branches = 2
): Promise<AsyncIterableIterator<T>[]> {
	const state = Array.from({ length: branches }, () => ({
		active: true,
		consumed: true
	}))
	if (!state.length) return []

	const iterator: AsyncIterator<T> | Iterator<T> =
		(source as AsyncIterable<T>)[Symbol.asyncIterator]?.() ??
		(source as unknown as Iterable<T>)[Symbol.iterator]()

	let active = state.length
	let current: T
	let hasValue = false
	let remaining = 0
	let done = false
	let failed = false
	let sourceError: unknown
	let pulling: Promise<void> | undefined
	let waiting: (() => void)[] = []

	const wake = () => {
		const pending = waiting
		waiting = []

		for (const resolve of pending) resolve()
	}

	const wait = () => new Promise<void>((resolve) => waiting.push(resolve))

	const pull = () => {
		pulling ??= Promise.resolve()
			.then(() => iterator.next())
			.then((result) => {
				if (result.done || !active || done) {
					done = true
					return
				}

				current = result.value
				hasValue = true
				remaining = active

				for (const branch of state)
					if (branch.active) branch.consumed = false
			})
			.catch((error) => {
				if (!active || done) return

				failed = done = true
				sourceError = error
			})
			.finally(() => {
				pulling = undefined
				wake()
			})
	}

	const stop = () => {
		if (done) return

		done = true
		wake()
		try {
			Promise.resolve(iterator.return?.()).catch(() => {})
		} catch {}
	}

	const close = (index: number) => {
		const branch = state[index]
		if (!branch.active) return false

		branch.active = false
		active--

		if (hasValue && !branch.consumed && --remaining === 0) {
			hasValue = false
			wake()
		}

		return true
	}

	const next = async (index: number): Promise<IteratorResult<T>> => {
		const branch = state[index]

		while (branch.active) {
			if (failed) {
				close(index)
				throw sourceError
			}

			if (hasValue && !branch.consumed) {
				branch.consumed = true
				const result = { done: false as const, value: current }

				if (--remaining === 0) {
					hasValue = false
					wake()
				}

				return result
			}

			if (done) {
				close(index)
				break
			}

			if (!hasValue) pull()
			await wait()
		}

		return { done: true, value: undefined }
	}

	return state.map((_, index) => ({
		next: () => next(index),
		async return(finalValue?: unknown) {
			if (close(index) && (index === 0 || !active)) stop()

			return { done: true, value: finalValue }
		},
		[Symbol.asyncIterator]() {
			return this
		}
	}))
}
