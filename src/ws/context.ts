import type {
	ServerWebSocket,
	ServerWebSocketSendStatus,
	BufferSource,
	WebSocketReadyState,
	WSResponsePayload,
	WSResponseValidator,
	WSValidatorLike
} from './types'

import { ValidationError, ElysiaStatus } from '../error'
import type { RouteSchema } from '../types'
import { assignOwn, requestId } from '../utils'
import { hasClosedObject, stripRejected } from '../type/validator/clean-safe'

export const isBufferSource = (value: unknown): value is BufferSource =>
	typeof value === 'object' &&
	value !== null &&
	(ArrayBuffer.isView(value) ||
		value instanceof ArrayBuffer ||
		(typeof SharedArrayBuffer !== 'undefined' &&
			value instanceof SharedArrayBuffer))

type WSFrame = string | BufferSource | null

const serialize = (
	value: unknown,
	status: ElysiaStatus<any, any> | undefined
): WSFrame => {
	if (status)
		return JSON.stringify({
			status: status.status,
			error: value
		})

	if (value === undefined) return null
	if (typeof value === 'string') return value
	if (isBufferSource(value)) return value
	if (typeof value === 'object') return JSON.stringify(value)

	return value as string
}

export interface WSConnectionData {
	id: string | undefined
	open?: (elysia: ElysiaWS<any>) => void | Promise<void>
	message?: (
		elysia: ElysiaWS<any>,
		rawMessage: string | Buffer
	) => void | Promise<void>
	drain?: (elysia: ElysiaWS<any>) => void | Promise<void>
	close?: (
		elysia: ElysiaWS<any>,
		code: number,
		reason: string
	) => void | Promise<void>
	ping?: (elysia: ElysiaWS<any>, data: Buffer) => void | Promise<void>
	pong?: (elysia: ElysiaWS<any>, data: Buffer) => void | Promise<void>

	closeHandlerInvoked?: boolean
	/** the socket may close before the hook that `ws.close()` runs has settled */
	release?: (ws: ServerWebSocket<WSConnectionData>) => void
	/** in-flight message, ping and pong handlers */
	inflight?: number
	/** settles when an async `open` hook finished; dispatch chains onto it */
	opening?: Promise<void>
	/** ends `opening` early: a generator that yields is a feed, its setup is done */
	opened?: () => void
	/** async socket lifecycle callbacks other than message/open */
	settling?: number
	elysia?: ElysiaWS<any>
	context?: Record<string, unknown>

	resumeWaiters?: Set<() => void>

	validator?: WSResponseValidator
	defaultValidator?: WSValidatorLike
}

export function trackWSSettling(
	data: WSConnectionData,
	result: void | Promise<void>,
	onSettled?: () => void
) {
	if (!(result instanceof Promise)) return

	data.settling = (data.settling ?? 0) + 1
	const release = () => {
		data.settling!--
		onSettled?.()
	}

	result.then(release, release)
}

// A Response or Blob body JSON-encodes to "{}" as a frame: the handler's
// return sends the body instead. Plain data (the common case) is cleared by
// its prototype before any class check
export const isHTTPBody = (value: unknown): value is Response | Blob => {
	if (typeof value !== 'object' || value === null) return false

	const proto = Object.getPrototypeOf(value)
	if (proto === Object.prototype || proto === Array.prototype) return false

	return value instanceof Response || value instanceof Blob
}

function memoize<T>(view: ElysiaWS<any>, key: string, value: T): T {
	const self = view.raw.data.elysia ?? view

	Object.defineProperty(self, key, {
		value,
		enumerable: true,
		writable: true,
		configurable: true
	})

	return value
}

export class ElysiaWS<Route extends RouteSchema = {}> {
	raw: ServerWebSocket<WSConnectionData>
	body: Route['body'] = undefined as any

	constructor(
		raw: ServerWebSocket<WSConnectionData>,
		context?: Record<string, unknown>
	) {
		this.raw = raw

		if (context) {
			// keep in step with the `wsMembers` check at the upgrade (route.ts)
			for (const key in context) {
				if (key === 'ws' || key === 'body') continue

				if (key === '__proto__')
					assignOwn(this, { [key]: context[key] })
				else (this as any)[key] = context[key]
			}

			// `for..in` skips symbol keys, which a derive may return
			for (const key of Object.getOwnPropertySymbols(context))
				if (Object.prototype.propertyIsEnumerable.call(context, key))
					(this as any)[key] = (context as any)[key]
		}
	}

	get ws(): this {
		return this
	}

	// Raw-passthrough memoizing getters: installed on the prototype by the
	// rawPassthroughKeys loop below the class body.
	declare readonly sendText: ServerWebSocket['sendText']
	declare readonly sendBinary: ServerWebSocket['sendBinary']
	declare readonly terminate: ServerWebSocket['terminate']
	declare readonly publishText: ServerWebSocket['publishText']
	declare readonly publishBinary: ServerWebSocket['publishBinary']
	declare readonly subscribe: ServerWebSocket['subscribe']
	declare readonly unsubscribe: ServerWebSocket['unsubscribe']
	declare readonly isSubscribed: ServerWebSocket['isSubscribed']
	declare readonly remoteAddress: string
	declare readonly binaryType:
		| 'nodebuffer'
		| 'arraybuffer'
		| 'uint8array'
		| undefined

	get send(): (
		data: WSResponsePayload<Route['response']> | BufferSource,
		compress?: boolean
	) => ServerWebSocketSendStatus {
		const self = (this.raw.data.elysia as ElysiaWS<Route>) ?? this
		return memoize(this, 'send', self.#send.bind(self))
	}

	get ping(): (
		data?: WSResponsePayload<Route['response']> | BufferSource
	) => ServerWebSocketSendStatus {
		const self = (this.raw.data.elysia as ElysiaWS<Route>) ?? this
		return memoize(this, 'ping', self.#control.bind(self, 'ping'))
	}

	get pong(): (
		data?: WSResponsePayload<Route['response']> | BufferSource
	) => ServerWebSocketSendStatus {
		const self = (this.raw.data.elysia as ElysiaWS<Route>) ?? this
		return memoize(this, 'pong', self.#control.bind(self, 'pong'))
	}

	get publish(): (
		topic: string,
		data: WSResponsePayload<Route['response']> | BufferSource,
		compress?: boolean
	) => ServerWebSocketSendStatus {
		const self = (this.raw.data.elysia as ElysiaWS<Route>) ?? this
		return memoize(this, 'publish', self.#publish.bind(self))
	}

	get close(): (code?: number, reason?: string) => void {
		const self = (this.raw.data.elysia as ElysiaWS<Route>) ?? this
		return memoize(this, 'close', self.#close.bind(self))
	}

	// Native batching, but the callback gets this wrapper (not the raw
	// socket) so `send` still encodes and validates.
	get cork(): <R>(callback: (ws: this) => R) => R {
		const self = (this.raw.data.elysia as ElysiaWS<Route>) ?? this
		return memoize(this, 'cork', (callback: (ws: any) => any) =>
			self.raw.cork(() => callback(self))
		)
	}

	get id(): string {
		return (this.raw.data.id ??= requestId())
	}

	get readyState(): WebSocketReadyState {
		return this.raw.readyState
	}

	get subscriptions(): string[] {
		return this.raw.subscriptions
	}

	get data(): WSConnectionData {
		return this.raw.data
	}

	/**
	 * Validate, redact and serialize an outbound value, or return the
	 * `ValidationError` the payload was refused with.
	 */
	#frame(data: unknown): WSFrame | ValidationError
	#frame(
		data: unknown,
		allowAsync: true,
		answerStatus?: number
	): WSFrame | ValidationError | Promise<WSFrame | ValidationError>
	#frame(data: unknown, allowAsync?: true, answerStatus?: number) {
		const connectionData = this.raw.data
		const validators = connectionData?.validator as any
		const defaultValidator = connectionData?.defaultValidator

		const status = data instanceof ElysiaStatus ? data : undefined
		const v: WSValidatorLike | undefined =
			validators &&
			(status || answerStatus
				? validators.get(+(status ? status.status : answerStatus!))
				: defaultValidator)
		let value = status ? status.response : data

		if (v) {
			if ((v as any).mayReturnPromise) {
				let transformed: unknown
				try {
					transformed = (v as any).EncodeFrom(value, 'message', true)
				} catch (error) {
					if (error instanceof ValidationError) return error
					throw error
				}

				if (typeof (transformed as any)?.then === 'function') {
					const pending = Promise.resolve(transformed)
					if (!allowAsync) {
						void pending.catch(() => {})

						return new ValidationError('message', value, [
							{
								message:
									'Asynchronous Standard Schema validation is not supported by synchronous WebSocket responses'
							}
						])
					}

					return pending.then(
						(resolved) => serialize(resolved, status),
						(error) => {
							if (error instanceof ValidationError) return error
							throw error
						}
					)
				}

				return serialize(transformed, status)
			}

			const encode = (v as any).EncodeFrom

			if (typeof encode === 'function' && !(v as any).hasCodec)
				try {
					value = encode.call(v, value, 'message')
				} catch (error) {
					if (error instanceof ValidationError) return error
					throw error
				}
			else {
				let valid = v.Check(value)

				// Under normalize a closed object strips what its Check
				// rejects. Clean may work in place, on a copy here
				if (!valid && v.Clean && hasClosedObject((v as any).schema)) {
					value =
						stripRejected(
							(value) => v.Clean!(structuredClone(value)),
							value
						) ?? value
					valid = v.Check(value)
				}

				if (!valid)
					return new ValidationError(
						'message',
						value,
						v.Errors(value)
					)

				if (v.Clean) value = v.Clean(value)
			}
		}

		return serialize(value, status)
	}

	/** @internal Prepare one handler response without sending it. */
	async ['~frame'](data: unknown, answerStatus?: number) {
		if (data === undefined) return null

		const self = (this.raw.data.elysia as ElysiaWS<Route>) ?? this
		const frame = await self.#frame(data, true, answerStatus)

		return frame instanceof ValidationError ? frame.message : frame
	}

	#send(
		data: WSResponsePayload<Route['response']> | BufferSource,
		compress?: boolean
	): ServerWebSocketSendStatus {
		if (data === undefined) return 0
		if (typeof data !== 'string' && isBufferSource(data))
			return this.raw.send(data, compress)

		const frame = this.#frame(data)
		if (frame instanceof ValidationError)
			return this.raw.send(frame.message)
		if (frame === null) return 0

		return this.raw.send(frame, compress)
	}

	#control(
		kind: 'ping' | 'pong',
		data?: WSResponsePayload<Route['response']> | BufferSource
	): ServerWebSocketSendStatus {
		if (data === undefined) return this.raw[kind]()
		if (typeof data !== 'string' && isBufferSource(data))
			return this.raw[kind](data)

		const frame = this.#frame(data)
		if (frame instanceof ValidationError)
			return this.raw.send(frame.message)
		if (frame === null) return this.raw[kind]()

		return this.raw[kind](frame)
	}

	#publish(
		topic: string,
		data: WSResponsePayload<Route['response']> | BufferSource,
		compress?: boolean
	): ServerWebSocketSendStatus {
		if (data === undefined) return 0
		if (typeof data !== 'string' && isBufferSource(data))
			return this.raw.publish(topic, data, compress)

		// validate before stringifying (matches #control)
		const frame = this.#frame(data)
		if (frame instanceof ValidationError)
			return this.raw.send(frame.message)
		if (frame === null) return 0

		return this.raw.publish(topic, frame, compress)
	}

	#close(code?: number, reason?: string): void {
		// Bun refuses it too, but only after the `close` hook has run
		if (code !== undefined && typeof code !== 'number')
			throw new TypeError('ws.close() requires a numeric code')

		const data = this.raw.data
		if (!data.closeHandlerInvoked && data.close) {
			data.closeHandlerInvoked = true
			try {
				const close = data.close

				const lifecycle = (
					data as WSConnectionData & {
						'~lifecycleRun'?: <T, Args extends unknown[]>(
							callback: (...args: Args) => T,
							...args: Args
						) => T
					}
				)['~lifecycleRun']

				const result = lifecycle
					? lifecycle(close, this, code ?? 1000, reason ?? '')
					: close(this, code ?? 1000, reason ?? '')
				if (result instanceof Promise) {
					const closing = result.catch(() => {})
					trackWSSettling(data, closing, () =>
						data.release?.(this.raw)
					)
					closing
						.then(() => this.raw.close(code, reason))
						.catch(() => this.raw.close(code, reason))
					return
				}
			} catch {}
		}
		this.raw.close(code, reason)
	}
}

const rawPassthroughKeys = [
	'sendText',
	'sendBinary',
	'terminate',
	'publishText',
	'publishBinary',
	'subscribe',
	'unsubscribe',
	'isSubscribed',
	'remoteAddress',
	'binaryType'
] as const

for (const key of rawPassthroughKeys)
	Object.defineProperty(ElysiaWS.prototype, key, {
		// Match the class-getter descriptor the loop replaces.
		configurable: true,
		enumerable: false,
		get(this: ElysiaWS<any>) {
			const raw = this.raw
			const value = (raw as any)[key]

			return typeof value === 'function'
				? memoize(this, key, value.bind(raw))
				: value
		}
	})

// Members a copied context key would land on: assigning one throws (getters)
// or breaks the connection (`raw`, the own field that takes `constructor`'s
// slot). The upgrade checks them with the same `for..in` as the copy: a
// non-enumerable key is never copied, so never collides
export const wsMembers = new Set(
	Object.getOwnPropertyNames(ElysiaWS.prototype).map((key) =>
		key === 'constructor' ? 'raw' : key
	)
)

export function isGeneratorObject(value: unknown): boolean {
	if (value == null || typeof value !== 'object') return false

	const v = value as any
	return (
		typeof v.next === 'function' &&
		(typeof v[Symbol.iterator] === 'function' ||
			typeof v[Symbol.asyncIterator] === 'function')
	)
}
