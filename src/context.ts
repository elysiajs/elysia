import {
	problem,
	status,
	type SelectiveProblem,
	type SelectiveStatus
} from './error'
import {
	EmptyObject,
	isNotEmpty,
	markSingletons,
	nullObject,
	redirect
} from './utils'

import type { AnyElysia } from './base'
import type { Server } from './universal/server'
import { dangerousKeys, defaultHeaders, type StatusMap } from './constants'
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

let sharedEmptyDecorator: any = null

const defer = {
	configurable: true,
	get(this: any) {
		const queue = (this['~afterResponse'] ??= [])
		const append = (fn: Function) => queue.push(fn)
		Object.defineProperty(this, 'defer', { value: append })

		return append
	}
}

// top-level base: Bun's AOT compiler guards a constructor against its direct
// base class, and a base built at runtime fails that guard on every request
class Decorator {}
Object.defineProperty(Decorator.prototype, 'defer', defer)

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
	Object.assign(AppDecorator.prototype, decoratorMembers(members))
	return AppDecorator
}

const emptyMembers = { status, problem, redirect }

function contextMembers(app: AnyElysia) {
	const ext = app['~ext']
	if (!ext?.decorator && !ext?.store) return emptyMembers
	return { ...ext.decorator, store: ext.store, status, problem, redirect }
}

export function createBaseContext(app: AnyElysia) {
	const members = contextMembers(app)
	return members === emptyMembers
		? (sharedEmptyDecorator ??= buildDecorator(emptyMembers))
		: buildDecorator(members)
}

export function clearContextCache(app?: AnyElysia) {
	if (app !== undefined) {
		contextCache.delete(app)
		return
	}

	contextCache = new WeakMap()
	sharedEmptyDecorator = null
}

function buildEmptyContext(members: object, headers: object | null) {
	const immutableHeaders = headers !== null && Object.isFrozen(headers)

	class Context extends Decorator {
		declare params?: Record<string, string>
		declare headers?: Record<string, string>
		declare qi: number
		declare path: string
		declare server: Server | null
		declare set: {
			headers: Record<string, string>
			status?: number | string
			cookie?: Record<string, unknown>
		}
		declare rid?: string
		declare route?: string
		declare trace?: any[]
		declare '~sig'?: AbortSignal
		// the status a response schema ran under, which a later hook can't rewrite
		declare '~validated'?: number | string
		declare request: Request

		// a parameter property compiles to a class field, which caps JSC's
		// inline slots at 2 and spills every per-request field to a butterfly
		constructor(request: Request) {
			super()
			this.request = request
			this.set = {
				headers: immutableHeaders
					? (headers! as Record<string, string>)
					: headers === null
						? new EmptyObject()
						: Object.assign(new EmptyObject(), headers),
				status: undefined,
				cookie: undefined
			}
			this.server = this.path = this.qi = undefined as any
		}
	}

	Object.assign(Context.prototype, decoratorMembers(members))
	return Context
}

class DefaultContext extends Decorator {
	declare params?: Record<string, string>
	declare headers?: Record<string, string>
	declare qi: number
	declare path: string
	declare server: Server | null
	declare set: {
		headers: Record<string, string>
		status?: number | string
		cookie?: Record<string, unknown>
	}
	declare rid?: string
	declare route?: string
	declare trace?: any[]
	declare '~sig'?: AbortSignal
	declare '~validated'?: number | string
	declare request: Request

	constructor(request: Request) {
		super()
		this.request = request
		this.set = {
			headers: new EmptyObject(),
			status: undefined,
			cookie: undefined
		}
		this.server = this.path = this.qi = undefined as any
	}
}
Object.assign(DefaultContext.prototype, decoratorMembers(emptyMembers))

export function createContext(
	app: AnyElysia
): new (request: Request) => Context {
	const cached = contextCache.get(app)
	if (cached) return cached

	const ext = app['~ext']
	const adapter = app['~config']?.adapter
	const headers =
		ext?.headers && isNotEmpty(ext.headers)
			? Object.assign(nullObject(), ext.headers)
			: null

	if (headers && (!adapter || adapter.response.supportsDefaultHeaderSink)) {
		Object.defineProperty(headers, defaultHeaders, { value: headers })
		Object.freeze(headers)
	}

	const members = contextMembers(app)
	const context = (
		headers === null && members === emptyMembers
			? DefaultContext
			: buildEmptyContext(members, headers)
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
