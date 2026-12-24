import {
	problem,
	status,
	type SelectiveProblem,
	type SelectiveStatus
} from './error'
import {
	EmptyObject,
	assign,
	create,
	defineProperty,
	freeze,
	isArray,
	isNotEmpty,
	markSingletons,
	nullObject,
	redirect
} from './utils'

import type { AnyElysia } from './base'
import type { Server } from './universal/server'
import {
	dangerousKeys,
	defaultHeaderInit,
	defaultHeaders,
	defaultSetMarker,
	isBun,
	type StatusMap
} from './constants'
import type { Cookie } from './cookie/cookie'
import type { BaseCookie } from './cookie/types'

import type {
	RouteSchema,
	Prettify,
	SingletonBase,
	ResolvePath,
	HTTPHeaders,
	InputSchema,
	DefaultSingleton,
	AfterResponseHandler,
	MaybePromise
} from './types'

let contextCache = new WeakMap<AnyElysia, new (request: Request) => any>()

// `store` of an app without `.state()`, HTTP and WebSocket contexts share it
const emptyStores = new WeakMap<AnyElysia, object>()

function storeOf(app: AnyElysia) {
	let store = app['~ext']?.store ?? emptyStores.get(app)
	if (!store) emptyStores.set(app, (store = nullObject()))

	return store
}

// top-level base: Bun's AOT compiler guards a constructor against its direct
// base class, and a base built at runtime fails that guard on every request
// The fields are set here: JSC keeps what a base constructor sets inline, and
// spills what a derived one adds
class Decorator {
	declare qi: number
	declare path: string
	declare server: Server | null
	declare set: {
		headers: Record<string, string>
		status?: number | string
		cookie?: Record<string, unknown>
	}
	declare request: Request

	constructor(request: Request, headers: Record<string, string>) {
		this.request = request
		this.set = { headers, status: undefined, cookie: undefined }
		this.server = this.path = this.qi = undefined as any
	}

	get defer() {
		const queue = ((this as any)['~afterResponse'] ??= [])
		const append = (fn: Function) => void queue.push(fn)
		Object.defineProperty(this, 'defer', { value: append })

		return append
	}
}

function decoratorMembers(members: object) {
	// an own `__proto__` (a table written past decorate's own guard) would
	// run the prototype setter below and cut Decorator out of the chain
	for (const key of dangerousKeys) delete (members as any)[key]

	// a context inherits every member, so each is shared: the derive identity
	// scan (`for..in`) never sees one under a symbol key
	for (const key of Reflect.ownKeys(members))
		markSingletons((members as Record<PropertyKey, unknown>)[key], 0)
	return members
}

function buildDecorator(members: object) {
	class AppDecorator extends Decorator {}
	assign(AppDecorator.prototype, decoratorMembers(members))
	return AppDecorator
}

const contextMembers = (app: AnyElysia) => ({
	...app['~ext']?.decorator,
	store: storeOf(app),
	status,
	problem,
	redirect
})

export const createBaseContext = (app: AnyElysia) =>
	buildDecorator(contextMembers(app))

export function clearContextCache(app?: AnyElysia) {
	if (app !== undefined) contextCache.delete(app)
	else contextCache = new WeakMap()
}

const emptyProto = EmptyObject.prototype

function buildEmptyContext(members: object, headers: object | null) {
	const immutable = headers !== null && Object.isFrozen(headers)
	const proto = create(Decorator.prototype)
	assign(proto, decoratorMembers(members))

	const makeHeaders = immutable
		? () => headers! as Record<string, string>
		: headers === null
			? isBun
				? () => create(emptyProto)
				: () => new EmptyObject()
			: isBun
				? () => assign(create(emptyProto), headers)
				: () => assign(new EmptyObject(), headers)

	const makeSet = () => ({
		headers: makeHeaders(),
		status: undefined,
		cookie: undefined
	})

	// Flat function constructors avoid derived-class `super()` overhead in
	// Bun AOT; the never-taken `!request` branch reserves 8 inline slots so
	// params/query/body/headers stay off the butterfly in JSC
	function Context(this: any, request: Request, server?: Server | null) {
		this.request = request
		this.set = {
			headers: immutable
				? headers
				: headers === null
					? isBun
						? create(emptyProto)
						: new EmptyObject()
					: assign(
							isBun ? create(emptyProto) : new EmptyObject(),
							headers
						),
			status: undefined,
			cookie: undefined
		}

		this.server = server
		this.path = this.qi = undefined
		if (!request) this.params = this.query = this.body = undefined
	}

	Context.prototype = proto
	defineProperty(proto, 'constructor', {
		value: Context,
		writable: true,
		configurable: true
	})

	const leanProto = create(proto)
	defineProperty(leanProto, 'set', {
		configurable: true,
		enumerable: true,
		get(this: any) {
			const set = makeSet()
			defineProperty(this, 'set', {
				value: set,
				writable: true,
				enumerable: true,
				configurable: true
			})
			return set
		},
		set(this: any, value: unknown) {
			defineProperty(this, 'set', {
				value,
				writable: true,
				enumerable: true,
				configurable: true
			})
		}
	})

	function LeanContext(this: any, request: Request, server?: Server | null) {
		this.request = request
		this.server = server
		this.path = this.qi = undefined

		if (!request)
			this.params = this.query = this.body = this.headers = undefined
	}
	LeanContext.prototype = leanProto

	;(Context as any)['~lean'] = LeanContext
	if (immutable) {
		const defaultSet = {
			headers: headers! as Record<string, string>,
			status: undefined,
			cookie: undefined
		}
		defineProperty(defaultSet, defaultSetMarker, { value: true })
		;(Context as any)['~defaultSet'] = freeze(defaultSet)
	}

	return Context
}

export function createContext(
	app: AnyElysia
): new (request: Request, server?: Server | null) => Context {
	const cached = contextCache.get(app)
	if (cached) return cached

	const ext = app['~ext']
	const adapter = app['~config']?.adapter
	const headers =
		ext?.headers && isNotEmpty(ext.headers)
			? assign(nullObject(), ext.headers)
			: null

	// undici reads own keys that are not enumerable too, so off Bun the marker
	// would be sent as a header
	if (
		isBun &&
		headers &&
		(!adapter || adapter.response.supportsDefaultHeaderSink)
	) {
		defineProperty(headers, defaultHeaders, { value: headers })
		try {
			const prebaked = new Headers(headers as any)
			const sc = headers['set-cookie']
			if (isArray(sc)) {
				prebaked.delete('set-cookie')
				for (let i = 0; i < sc.length; i++)
					prebaked.append('set-cookie', sc[i])
			}
			defineProperty(headers, defaultHeaderInit, {
				value: { headers: prebaked }
			})
		} catch {}
		freeze(headers)
	}

	const context = buildEmptyContext(
		contextMembers(app),
		headers
	) as unknown as new (request: Request) => Context

	contextCache.set(app, context)
	return context
}

interface ContextBase<
	in out Route extends RouteSchema,
	in out Singleton extends SingletonBase
> {
	server: Server | null
	redirect: redirect

	set: {
		headers: HTTPHeaders
		status?: number | keyof StatusMap
		/**
		 * ! Internal Property
		 *
		 * Use `Context.cookie` instead
		 */
		cookie?: Record<string, BaseCookie>
		/**
		 * @deprecated Removed in 2.0, return `redirect(url)` instead
		 */
		redirect?: never
	}

	status: {} extends Route['response']
		? typeof status
		: SelectiveStatus<Route['response']>

	problem: {} extends Route['response']
		? typeof problem
		: SelectiveProblem<Route['response']>

	/**
	 * Append a callback to run after the response is sent
	 */
	defer(fn: AfterResponseHandler<Route, Singleton>): MaybePromise<void>

	/**
	 * Path extracted from incoming URL
	 *
	 * Represent a value extracted from URL
	 *
	 * @example '/id/9'
	 */
	readonly path: string
	/**
	 * Path as registered to router
	 *
	 * Represent a path registered to a router, not a URL:
	 * `/a/` registered answers `/a`, and its route stays `/a/`.
	 *
	 * @example '/id/:id'
	 */
	route?: string
	/**
	 * Per-request id, populated when `.trace(...)` is registered.
	 */
	rid?: string
	/**
	 * The incoming request
	 *
	 * Read what you need from it before responding: later, eg. in a timer or a
	 * promise nobody awaits, its url and headers may be empty
	 */
	request: Request
	store: Singleton['store']
}

export type ErrorContext<
	in out Route extends RouteSchema = {},
	in out Singleton extends SingletonBase = DefaultSingleton,
	Path extends string | undefined = undefined
> = Prettify<
	{
		body: Route['body']
		query: undefined extends Route['query']
			? Record<string, string | undefined>
			: Route['query']
		params: undefined extends Route['params']
			? Path extends `${string}/${':' | '*'}${string}`
				? ResolvePath<Path>
				: { [key in string]: string }
			: Route['params']
		headers: undefined extends Route['headers']
			? Record<string, string | undefined>
			: Route['headers']
		cookie: undefined extends Route['cookie']
			? Record<string, Cookie<string | undefined>>
			: Record<string, Cookie<string | undefined>> & {
					[key in keyof Route['cookie']]-?: NonNullable<
						Cookie<Route['cookie'][key]>
					>
				}
	} & ContextBase<Route, Singleton> &
		Singleton['decorator'] &
		Singleton['derive']
>

type PrettifyIfObject<T> = T extends object ? Prettify<T> : T

export type Context<
	in out Route extends RouteSchema = {},
	in out Singleton extends SingletonBase = DefaultSingleton,
	Path extends string | undefined = undefined
> = Prettify<
	{
		body: PrettifyIfObject<Route['body'] & Singleton['derive']['body']>
		query: undefined extends Route['query']
			? {} extends NonNullable<Singleton['derive']['query']>
				? Record<string, string | undefined>
				: Singleton['derive']['query']
			: PrettifyIfObject<Route['query'] & Singleton['derive']['query']>
		params: undefined extends Route['params']
			? undefined extends Path
				? {} extends NonNullable<Singleton['derive']['params']>
					? Record<string, string>
					: Singleton['derive']['params']
				: Path extends `${string}/${':' | '*'}${string}`
					? ResolvePath<Path>
					: never
			: PrettifyIfObject<Route['params'] & Singleton['derive']['params']>
		headers: undefined extends Route['headers']
			? {} extends NonNullable<Singleton['derive']['headers']>
				? Record<string, string | undefined>
				: Singleton['derive']['headers']
			: PrettifyIfObject<
					Route['headers'] & Singleton['derive']['headers']
				>
		cookie: undefined extends Route['cookie']
			? Record<string, Cookie<unknown>>
			: Record<string, Cookie<unknown>> &
					Prettify<
						{
							[key in keyof Route['cookie']]-?: Cookie<
								Route['cookie'][key]
							>
						} & {
							[key in keyof Singleton['derive']['cookie']]-?: Cookie<
								Singleton['derive']['cookie'][key]
							>
						}
					>
	} & ContextBase<Route, Singleton> &
		Singleton['decorator'] &
		Omit<Singleton['derive'], keyof InputSchema>
>

export type LifecycleContext<
	Route extends RouteSchema = {},
	Singleton extends SingletonBase = DefaultSingleton,
	Path extends string | undefined = undefined,
	ParamsScope extends 'local' | 'plugin' | 'global' = 'local'
> = [ParamsScope] extends ['local']
	? Context<Route, Singleton, Path>
	: Omit<Context<Route, Singleton, Path>, 'params'> & {
			params: { [name: string]: string | undefined }
		}

// Mimic request before mapping route
export type PreContext<
	in out Singleton extends SingletonBase = {
		decorator: {}
		store: {}
		derive: {}
	}
> = Prettify<
	{
		store: Singleton['store']
		request: Request

		redirect: redirect
		server: Server | null

		set: {
			headers: HTTPHeaders
			status?: number
			/**
			 * @deprecated Removed in 2.0, return `redirect(url)` instead
			 */
			redirect?: never
		}

		status: typeof status
		problem: typeof problem
	} & Singleton['decorator']
>
