import Memoirist from 'memoirist'

import { applyHoc, createFetchHandler } from './handler/fetch'
import type { RouteErrorHooks } from './handler/utils'
import {
	chainResolver,
	compileHandler,
	attachSource,
	composeRouteHook,
	localMacroRoot,
	releaseAnalysisCaches,
	resolveLocalHook,
	runIntrospect
} from './compile/handler'
import {
	beginCompilerSession,
	Compiled,
	createAotFingerprint,
	endCompilerSession,
	Capture,
	inAotBuild,
	type AotFingerprint,
	type CompilerSession,
	type ProgramId
} from './compile/aot'
import { isSingleSchema } from './compile/utils'
import { isProduction } from './universal/is-production'
import type {
	WSLocalHook,
	WSMessageHandler,
	WSHandlerResponse,
	WSCapability,
	WSOptions,
	WSOptionsEntry
} from './ws/types'

import { ListenCallback, Serve, Server } from './universal'
import { isBun } from './universal/constants'
import { dangerousKeys } from './constants'

import {
	buildRouteTable,
	routeRow,
	RouteFlag,
	type RouteTable
} from './route-table'
import { traceCapabilityRequired, wsCapabilityRequired } from './generation'
import type { Generation } from './generation'
import { BunAdapter } from './adapter/bun'
import {
	clonePlainDeep,
	clonePlainDecorators,
	clearFlattenChainMemo,
	coalesceSchemas,
	createErrorEventHandler,
	eventProperties,
	pluginHash,
	getLoosePath,
	guardNonPlainLeaves,
	hookToGuard,
	hookOrigin,
	topPath,
	macroSource,
	pathOf,
	isHTMLBundle,
	isNotEmpty,
	isPlainObject,
	isRecordNumber,
	joinPath,
	macroOrigin,
	markSingletons,
	markPropertySingletons,
	mapDeriveEntry,
	mergeDeep,
	mergeResponse,
	nullObject,
	schemaProperties,
	type ChainNode,
	invalidateMacroEpoch,
	serializeMacroSeed,
	throwLifecycleErrors
} from './utils'

import { Ref as tRef, isBridgeLive, warmTypebox } from './type/bridge'
import { snapshotHookSchemas, snapshotSchema } from './schema-snapshot'

import type { TRef, TSchema } from 'typebox'
import type { AnySchema } from './type'
import type { TraceHandler, TraceCapability } from './trace'

import type {
	CompiledHandler,
	DefinitionBase,
	ElysiaConfig,
	EphemeralType,
	InternalRoute,
	MaybeArray,
	MaybePromise,
	MetadataBase,
	PublicRoute,
	RouteBase,
	SingletonBase,
	UnwrapArray,
	EventFn,
	LocalHook,
	AppHook,
	AppEvent,
	AnyErrorConstructor,
	Macro,
	ContextAppendType,
	Prettify,
	EventScope,
	InputSchema,
	InputSchemaKey,
	MacroToContext,
	OptionalHandler,
	ErrorHandler,
	ErrorDefinitionEntry,
	ResolveUsedRouteErrors,
	AfterHandler,
	BodyHandler,
	PreValidationTransform,
	MapResponse,
	AfterResponseHandler,
	PreHandler,
	MergeSchema,
	MergeElysiaInstances,
	GuardLocalHook,
	GuardDerive,
	GuardDeriveResponse,
	ResolveHandler,
	JoinPath,
	UnwrapRoute,
	UnwrapSchema,
	HeadersKeyCheck,
	AnyWSLocalHook,
	CreateEden,
	UsedRoutesUnder,
	UnionResponseStatus,
	ParentResponse,
	ParentInput,
	IntersectIfObjectSchema,
	MergeScopedSchemas,
	InlineHandlerNonMacro,
	InlineHandler,
	ElysiaHandlerToResponseSchemaAmbiguous,
	AnyLocalHook,
	DefaultEphemeral,
	DefaultSingleton,
	DefaultMetadata,
	Handler,
	HistoryEntry,
	MacroToProperty,
	MacroOptionContext,
	ObjectMacroDefs,
	WrapFn,
	ExcludeElysiaResponse,
	DeriveResponse,
	HTTPMethod,
	AddRoute,
	AddWSRoute,
	GracefulHandler,
	HookContextSchema,
	HookContextSingleton,
	LocalHookReturn,
	InstanceHookReturn,
	CatchAllHookReturn,
	CatchAllEntries,
	ErrorHookStatus,
	MacroCatchAll,
	WithoutMacroCatch,
	WithErrorEntries,
	PluginHookReturn,
	GlobalHookReturn,
	ScopedHookReturn,
	ScopedMapDeriveReturn,
	LegacyScope,
	GuardHookSingleton
} from './types'
import type { ElysiaStatus } from './error'
import { internalServerErrorResponse } from './error'
import {
	clearContextCache,
	type Context,
	type LifecycleContext,
	type ErrorContext
} from './context'

export type AnyElysia = Elysia<any, any, any, any, any, any, any, any>

/**
 * Merge two `Metadata` whose hooks all apply. `&` would intersect what both
 * sides respond with at a status, and their `~error`, which must union.
 * Same as in `types.ts`, kept off its public module
 */
type MergeMetadata<
	A extends MetadataBase,
	B extends MetadataBase
> = {} extends A['response']
	? A & B
	: {} extends B['response']
		? A & B
		: Omit<A & B, 'response'> & {
				response: UnionResponseStatus<A['response'], B['response']>
			}

// A factory declaring no parameter: one declaring one, even optional, is
// handed the parent
type IgnoresApp<Factory> = Factory extends (...a: infer A) => any
	? A extends []
		? true
		: false
	: false

// What `.use()` types an async factory's parameter as when the factory takes
// none, so one declaring a parameter, even an optional one, falls through to
// the overload that hands it the parent. A `type`, not an `interface`: a
// consumer's d.ts prints it inline, where an unexported interface can't be
// named (TS4023)
type NotTheParent = {
	'~notTheParent': true
}

// Same as in `types.ts`, kept off its public module
type RouteHookCapture = {
	beforeHandle?: unknown
	afterHandle?: unknown
	error?: unknown
}

// A WebSocket route's own `beforeHandle` and `error` hooks, captured like
// `RouteHookCapture`
type WSHookCapture = {
	beforeHandle?: unknown
	error?: unknown
}

// Keys a route's hook object can have besides its macros'. `derive` and
// `trace` run on a route too (`trace` needs `.use(trace())`), though
// `LocalHook` doesn't type them
type HookObjectKey =
	| keyof InputSchema
	| 'detail'
	| 'parse'
	| 'transform'
	| 'derive'
	| 'beforeHandle'
	| 'afterHandle'
	| 'mapResponse'
	| 'afterResponse'
	| 'error'
	| 'trace'
	| 'tags'

// `Input` takes in the whole hook object once it names a schema, macro or
// lifecycle key, which turns off the excess property check: a key left over
// is a typo. The verbs work the keys out once, in a defaulted type parameter
// (`NoInfer`: never from the hook object), so a valid hook object adds
// nothing to the parameter
type UnknownHookKey<Key extends PropertyKey> = [Key] extends [never]
	? unknown
	: { [K in NoInfer<Key>]: never }

const useNodesBuffer: ChainNode[] = []
// instance -> key of each registration on its chain, own and propagated ->
// the registration node it came from (a same-name twin's is another one).
// Made by the first key the instance holds: an instance with none has no map
const chainKeys = new WeakMap<object, Map<string, ChainNode>>()
// named instance -> its key prefix and the registrations it has named, see
// `ChainNode.key`
const keyCounters = new WeakMap<object, { p: string; n: number }>()
// instance -> named plugins whose `request` hooks it holds: once per app
const requestOrigins = new WeakMap<object, Set<number>>()

// a `hoc` entry's plugin: its registrant's hash, or an unnamed registration
// whose plugin is set once, by the first named plugin it passes through.
// A registration made with a context listener carries it here, with its wrap
type HocOrigin =
	| number
	| {
			origin?: number
			wrap?: WrapFn<any>
			context?: (context: Context) => unknown
	  }
	| undefined
const hocOriginOf = (o: HocOrigin) => (typeof o === 'object' ? o.origin : o)
const emptyHistory = Object.freeze([]) as readonly HistoryEntry[]

type CookieConfig = NonNullable<ElysiaConfig<any, any>['cookie']>

const mergeCookieConfig = (
	outer: CookieConfig | undefined,
	inner: CookieConfig | undefined
) => (outer || inner ? { ...outer, ...inner } : undefined)

const routeCookieConfigs = new WeakMap<object, (CookieConfig | undefined)[]>()

let mutationEpoch = 0
const extCallbackIndexes = new WeakMap<unknown[], Set<unknown> | HocIndex>()

type HocMap = Map<WrapFn<any>, HocOrigin | [Set<number>, HocOrigin[]]>

interface HocIndex {
	i: number
	m: HocMap
}

const addHoc = (
	m: HocMap,
	fn: WrapFn<any>,
	reg: HocOrigin,
	sync?: boolean
) => {
	if (!m.has(fn)) return m.set(fn, reg), true

	const origin = hocOriginOf(reg)
	let cur = m.get(fn)
	if (!Array.isArray(cur)) {
		if (!sync && hocOriginOf(cur) === origin) return false
		m.set(fn, (cur = [new Set<number>(), [cur]]))
	}

	const [set, list] = cur
	let w = 0
	for (const x of list) {
		const o = hocOriginOf(x)
		if (o !== undefined) set.add(o)
		else list[w++] = x
	}
	list.length = w

	return origin === undefined
		? !sync && w
			? false
			: (list.push(reg), true)
		: set.has(origin)
			? false
			: (set.add(origin), true)
}

// registers nothing: every value is nullish or an empty array. A hollow node
// takes no key, so it shifts no ordinal and installs nothing
const hasHook = (v: unknown) => v != null && (!Array.isArray(v) || v.length > 0)

const hollow = (added: object) => {
	for (const key in added)
		if (key !== 'schema' && hasHook((added as any)[key])) return false

	return true
}

const mergeExtCallbacks = <T>(target: T[] | undefined, incoming: T[]) => {
	if (!target) return incoming.slice()

	let seen = extCallbackIndexes.get(target) as Set<unknown> | undefined
	if (!seen) extCallbackIndexes.set(target, (seen = new Set()))

	// `seen` holds only entries of `target`, so never more than its indexed
	// prefix: from `seen.size` on covers every entry pushed since
	for (let i = seen.size; i < target.length; i++) seen.add(target[i])

	for (const fn of incoming)
		if (!seen.has(fn)) {
			target.push(fn)
			seen.add(fn)
		}

	return target
}

const markStoredSingletons = (table: object | undefined, source: object) => {
	if (!table) return

	for (const key in source)
		markSingletons((table as Record<string, unknown>)[key])
}

// the `~ext` tables a group child shares with its parent, see `group()`
const sharedTables = [
	'decorator',
	'store',
	'headers',
	'models',
	'parser'
] as const

const canRegisterLoose = (path: string, isDynamic: boolean) =>
	!isDynamic && (path.length === 0 || path.charCodeAt(path.length - 1) === 47)

const isSchemaValue = (value: unknown) => {
	if (value == null || typeof value === 'string') return true
	// A Standard Schema can also be a function.
	if (typeof value !== 'object' && typeof value !== 'function') return false

	return (
		isSingleSchema(value) ||
		typeof (value as { Check?: unknown }).Check === 'function'
	)
}

const toModel = (key: string, value: AnySchema) => {
	if ('~standard' in value) return value

	value = snapshotSchema(value, key)
	;(value as any).$id ??= key

	return value
}

// Any other value would register as local: a 1.x `'scoped'` auth hook or
// guard silently stops guarding the parent
const assertScope = (scope: unknown) => {
	if (
		scope !== undefined &&
		scope !== 'local' &&
		scope !== 'plugin' &&
		scope !== 'global'
	)
		throw new Error(
			`[Elysia] Invalid hook scope ${JSON.stringify(scope)}, expected 'local', 'plugin' or 'global' (1.x 'scoped' is 'plugin')`
		)
}

let warnedLegacyScope = false

// 1.x `{ as }` hook options, still accepted
const legacyScope = ({ as }: { as?: string }) => {
	if (!warnedLegacyScope) {
		warnedLegacyScope = true
		console.warn(
			"[Elysia] { as: scope } is deprecated, pass the scope as the first argument instead ('scoped' is now 'plugin')"
		)
	}

	return as === 'scoped' ? 'plugin' : as
}

// Runtime hook keys plus legacy Swagger metadata.
const hasHookKeys = (value: object) => {
	for (const key in value)
		if (
			schemaProperties.has(key) ||
			eventProperties.has(key) ||
			key === 'detail' ||
			key === 'tags'
		)
			return true

	return false
}

// 1.x `resolve` is gone: left in a hook it is never installed, so an auth
// gate written as `resolve` silently stops guarding. Only its 1.x shape (a
// function or a list of them) is refused: a macro the app named `resolve`
// may be defined after its first use, and takes its option as a value
const assertNoResolve = (
	hook: Record<string, unknown>,
	where: string,
	macro?: object
) => {
	const resolve = hook.resolve

	if (
		(typeof resolve === 'function' || Array.isArray(resolve)) &&
		!(macro && 'resolve' in macro)
	)
		throw new Error(
			`[Elysia] ${where}: "resolve" was removed in 2.0, use "derive" instead`
		)
}

function assertSchemaShape(hook: Record<string, unknown>, where: string) {
	for (const key in hook) {
		if (!schemaProperties.has(key)) continue

		const value = hook[key] as Record<string, unknown>
		if (isSchemaValue(value)) continue

		if (key === 'response' && isPlainObject(value)) {
			let isStatusMap = true

			for (const status in value)
				if (
					(status !== 'default' && isNaN(+status)) ||
					!isSchemaValue(value[status])
				) {
					isStatusMap = false
					break
				}

			if (isStatusMap) continue
		}

		throw new Error(
			`[Elysia] ${where}: "${key}" is not a schema — use t.Object({ ... })`
		)
	}
}

/**
 * Every key a single route must answer to, in registration order.
 *
 * `registerLoose` is the caller's call, not this helper's: HTTP gates it on
 * `canRegisterLoose` because its lookup retries the trailing slash, while WS
 * has no such retry and must own both directions outright
 */
function expandPaths(
	path: string,
	needsEncode: boolean,
	registerLoose: boolean,
	explicit: { has(path: string): boolean } | undefined
) {
	// Bun always percent-encodes the request target, so a path that
	// needs encoding is only ever reachable by its encoded twin
	const variants = [path]
	if (needsEncode) {
		const encoded = encodeURI(path)
		if (encoded !== path) variants.push(encoded)
	}

	if (!registerLoose) return variants

	const paths: string[] = []
	for (let v = 0; v < variants.length; v++) {
		const p = variants[v]
		paths.push(p)

		const loose = getLoosePath(p)
		if (loose !== p && !explicit?.has(loose)) paths.push(loose)
	}

	return paths
}

export class Elysia<
	const in out BasePath extends string = '',
	const in out Scope extends EventScope = 'local',
	const in out Singleton extends SingletonBase = DefaultSingleton,
	const in out Definitions extends DefinitionBase = {
		typebox: {}
		error: []
	},
	const in out Metadata extends MetadataBase = DefaultMetadata,
	const in out Routes extends RouteBase = {},
	const in out Ephemeral extends EphemeralType = DefaultEphemeral,
	const in out Volatile extends EphemeralType = DefaultEphemeral
> {
	declare '~config'?: ElysiaConfig<BasePath, Scope>

	'~Prefix': BasePath
	declare '~Singleton': Singleton
	declare '~Definitions': Definitions
	declare '~Metadata': Metadata
	declare '~Ephemeral': Ephemeral
	declare '~Volatile': Volatile
	declare '~Routes': Routes

	// ! Don't tune
	// #property always declare as inline slot, so the ctor can assign it
	// to the inline slot and not spill into the butterfly
	// only use # for private fields that are not accessed by any subclass, so the subclass can be monomorphic
	// @see constructor comment for more details and test/memory/instance-footprint.test.ts
	private ready?: Promise<void>
	#pending = 0
	private _error?: { error: unknown }

	private hash?: number
	private childrenHash?: Map<number, boolean>

	private scopeParent?: AnyElysia
	private pluginMacros?: Map<string, unknown>
	private macroBaseline?: Set<string>
	private macroSnapshots?: Set<Map<string, unknown>>

	declare '~ext'?: {
		decorator?: Singleton['decorator']
		store?: Singleton['store']
		headers?: Record<string, string>
		macro?: Macro
		models?: Record<keyof any, AnySchema>
		parser?: Record<string, BodyHandler<any, any>>
		hoc?: WrapFn<any>[]
		// plugin each `hoc` entry belongs to, by index
		hocOrigin?: HocOrigin[]
		setup?: GracefulHandler<any>[]
		cleanup?: GracefulHandler<any>[]
		cleanupEpoch?: (
			handler: GracefulHandler<any> | GracefulHandler<any>[]
		) => boolean
		stop?: (
			closeActiveConnections?: boolean,
			failure?: { error: unknown }
		) => Promise<void>
		capability?: {
			trace?: { provider: TraceCapability }
			ws?: { provider: WSCapability; options?: WSOptionsEntry[] }
		}
	}

	declare '~hookChain'?: ChainNode
	declare '~wsConfig'?: WSOptions

	private declaredRoutes?: InternalRoute[]
	private routeSources?: (string | undefined)[]
	declare server?: Server

	// Only exists in root
	declare private cachedGeneration?: Generation
	declare private cachedEpoch?: number
	declare private cachedRoutes?: PublicRoute[]
	declare private cachedHistory?: readonly HistoryEntry[]

	get history(): readonly HistoryEntry[] {
		const generation = this['~generation']

		if (
			this.#isCacheable &&
			this.cachedGeneration === generation &&
			this.cachedEpoch === mutationEpoch &&
			this.cachedHistory !== undefined
		)
			return this.cachedHistory

		if (this.declaredRoutes === undefined && this['~routeTable']?.length)
			this.#materializeDeclaredRoutes()

		if (!this.declaredRoutes?.length) return emptyHistory

		const history = new Array<HistoryEntry>(this.declaredRoutes.length)
		for (
			let sequence = 0;
			sequence < this.declaredRoutes.length;
			sequence++
		) {
			const route = this.declaredRoutes[sequence]
			const source = this.routeSources?.[sequence]

			history[sequence] = Object.freeze({
				sequence,
				method: route[0],
				path: route[1],
				...(source === undefined ? {} : { source })
			})
		}

		Object.freeze(history)

		if (this.#isCacheable) {
			this.#cacheRoutes(generation!)
			this.cachedHistory = history
		}

		return history
	}

	get ['~routes'](): readonly InternalRoute[] {
		if (this.declaredRoutes === undefined && this['~routeTable']?.length)
			this.#materializeDeclaredRoutes()
		if (!this.declaredRoutes?.length) return []

		const routes = this.declaredRoutes
		if (!this['~ext']?.macro && !this['~scopeChildren']) return routes

		return routes.map((r) => {
			const localHook = r[4]
			if (!localHook) return r

			const localRoot = localMacroRoot(
				(r[7] as AnyElysia) ?? (r[3] as AnyElysia) ?? this,
				this as unknown as AnyElysia
			)
			const resolved = resolveLocalHook(
				localRoot,
				localHook,
				this as unknown as AnyElysia
			)
			if (resolved === localHook) return r

			return [
				r[0],
				r[1],
				r[2],
				r[3],
				resolved,
				r[5],
				r[6],
				r[7]
			] as unknown as InternalRoute
		})
	}

	['~addRoute'](route: InternalRoute, sourceIndex?: number) {
		this.#registerRoute(
			route,
			undefined,
			sourceIndex === undefined
				? undefined
				: routeCookieConfigs.get(this)?.[sourceIndex]
		)

		return this
	}

	private compiled?: CompiledHandler[]

	private jitColdRemaining?: number
	private jitTable?: RouteTable
	private jitRoute?: (InternalRoute | undefined)[]

	// a number is a lazy route's index, see `~dispatch`
	declare '~router'?: Memoirist<CompiledHandler | number>
	// a number is a lazy route's encoded index `~index`, see `~dispatch`;
	// WS handlers are built eagerly
	declare '~map'?: {
		[method: string]:
			| { [path: string]: CompiledHandler | number }
			| undefined
		WS?: { [path: string]: CompiledHandler }
	}

	declare '~routeTable'?: RouteTable

	declare '~hasWS'?: boolean
	declare '~hasDynamicWS'?: boolean
	declare '~hasTrace'?: boolean
	declare '~finalizeError'?: (
		context: Context,
		error: Error,
		sign?: (set: Context['set']) => unknown,
		// every app-level hook, as for a 404: a route that failed to compile
		// has no hooks of its own to answer
		wholeChain?: boolean,
		route?: RouteErrorHooks,
		// the route ran its hooks inline, see `createErrorHandler`
		result?: unknown,
		step?: 1 | 2
	) => MaybePromise<Response>
	get ['~programId'](): ProgramId {
		return this
	}
	declare '~aotFingerprint'?: AotFingerprint
	declare '~compilerSession'?: CompilerSession

	declare '~generation'?: Generation

	declare '~scopeChild'?: boolean
	declare '~scopeChildren'?: AnyElysia[]

	// `group()` marks its child here: the adapter's setup runs in the constructor
	// eslint-disable-next-line sonarjs/public-static-readonly -- private, written per group child
	static #nextScopeChild: true | undefined

	constructor(config?: ElysiaConfig<BasePath, Scope>) {
		/**
		 * ! Don't tune
		 *
		 * Interesting JSC internal: These `= undefined` shouldn't be removed
		 *
		 * Inline slots live inside the object cell, so JSC must pick their
		 * count at allocation before any initializer runs
		 *
		 * Its only signal is counting `this.x =` in the ctor body;
		 * class-field initializers compile into a separate hidden function
		 * the guess never sees
		 *
		 * The cell can't grow afterwards, so once inline slots run out every
		 * later property spills into the butterfly, and capacity is by n^2
		 *
		 * Fields run first before ctor (here), so they take the inline slots
		 * these assignments reserve
		 *
		 * Don't omitted field either for monomorphic access
		 *
		 * @see test/memory/instance-footprint.test.ts
		 * Est. overflow 37 -> 21 = butterfly 64 -> 32 slots = 738B -> 450B;
		 * reusing the app as its program identity brings the current cell to ~386B.
		 **/
		// read before any store: a throwing prototype setter can't leak it to the next instance
		const scopeChild = Elysia.#nextScopeChild
		Elysia.#nextScopeChild = undefined
		this['~config'] = config
		this['~ext'] = undefined
		this['~hookChain'] = undefined
		this['~wsConfig'] = undefined
		this.server = undefined
		this['~router'] = undefined
		this['~map'] = undefined
		this['~routeTable'] = undefined
		this['~hasWS'] = undefined
		this['~hasDynamicWS'] = undefined
		this['~hasTrace'] = undefined
		this['~finalizeError'] = undefined
		this['~aotFingerprint'] = undefined
		this['~compilerSession'] = undefined
		this['~generation'] = undefined
		this['~scopeChild'] = scopeChild
		this['~scopeChildren'] = undefined

		if (config) {
			const { prefix, name, seed, adapter } = config

			this['~Prefix'] = (
				prefix
					? prefix.charCodeAt(0) === 47
						? prefix
						: `/${prefix}`
					: undefined
			) as BasePath

			// name and seed as one unambiguous key ('a_1' is not 'a' + 1, a
			// falsy seed is a seed, as in Elysia 1)
			if (name)
				this.hash = pluginHash(
					JSON.stringify(
						seed === undefined ? [name] : [name, seed],
						serializeMacroSeed
					)
				)

			if (adapter?.setup) this.#useFn(adapter.setup)
		} else this['~Prefix'] = undefined as any
	}

	/**
	 * Every registered route with its merged hooks.
	 * Development shares a frozen cache.
	 * Production rebuilds the list on every read
	 * so its metadata can be released after startup.
	 */
	get routes() {
		const generation = this['~generation']

		if (
			this.#isCacheable &&
			this.cachedGeneration === generation &&
			this.cachedEpoch === mutationEpoch &&
			this.cachedRoutes !== undefined
		)
			return this.cachedRoutes

		const declared = this['~routes']
		if (!declared.length) return []

		const routes = declared.map(
			(
				[
					method,
					path,
					handler,
					instance,
					hook,
					appHook,
					inheritedChain,
					macroScope
				],
				index
			) => {
				const merged: any = composeRouteHook(
					instance as any,
					hook as any,
					appHook as any,
					inheritedChain as any,
					this as any,
					macroScope as any
				)
				runIntrospect(merged)
				if (merged)
					attachSource(
						merged,
						this as any,
						declared[index]!,
						this.declaredRoutes?.[index]?.[4]
					)

				if (merged?.schemas?.length)
					for (const entry of merged.schemas as any[]) {
						if (!entry?.response) continue
						merged.response = mergeResponse(
							merged.response,
							entry.response
						)
					}

				// a status map may be shared with other routes
				if (merged?.response)
					merged.response = isRecordNumber(merged.response)
						? { ...merged.response }
						: { 200: merged.response }

				return {
					method,
					path,
					handler,
					hooks: merged
				} as PublicRoute
			}
		)

		if (this.#isCacheable && !isProduction()) {
			// Later readers share this array.
			Object.freeze(routes)
			this.#cacheRoutes(generation!)
			this.cachedRoutes = routes
		}

		return routes
	}

	/**
	 * ### decorate
	 * Define custom property to `Context` accessible for all handler.
	 *
	 * ---
	 * @example
	 * ```typescript
	 * new Elysia()
	 *     .decorate('getDate', () => Date.now())
	 *     .get('/', ({ getDate }) => getDate())
	 * ```
	 */
	decorate<const Name extends string, Value>(
		name: Name,
		value: Value
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Prettify<Singleton['decorator'] & { [k in Name]: Value }>
			store: Singleton['store']
			derive: Singleton['derive']
		},
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	decorate<NewDecorators extends Record<string, unknown>>(
		decorators: NewDecorators
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Prettify<Singleton['decorator'] & NewDecorators>
			store: Singleton['store']
			derive: Singleton['derive']
		},
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	decorate<NewDecorators extends Record<string, unknown>>(
		mapper: (decorators: Singleton['decorator']) => NewDecorators
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: NewDecorators
			store: Singleton['store']
			derive: Singleton['derive']
		},
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	decorate<const Name extends string, Value>(
		type: 'append',
		name: Name,
		value: Value
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Prettify<Singleton['decorator'] & { [k in Name]: Value }>
			store: Singleton['store']
			derive: Singleton['derive']
		},
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	decorate<const Name extends string, Value>(
		type: 'override',
		name: Name,
		value: Value
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Prettify<
				Omit<Singleton['decorator'], Name> & { [k in Name]: Value }
			>
			store: Singleton['store']
			derive: Singleton['derive']
		},
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	decorate<NewDecorators extends Record<string, unknown>>(
		type: 'append',
		decorators: NewDecorators
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Prettify<Singleton['decorator'] & NewDecorators>
			store: Singleton['store']
			derive: Singleton['derive']
		},
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	decorate<NewDecorators extends Record<string, unknown>>(
		type: 'override',
		decorators: NewDecorators
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Prettify<
				Omit<Singleton['decorator'], keyof NewDecorators> &
					NewDecorators
			>
			store: Singleton['store']
			derive: Singleton['derive']
		},
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	decorate(
		typeOrNameOrDecorators:
			| ContextAppendType
			| string
			| Record<string, unknown>
			| Function,
		nameOrDecorators?: unknown,
		value?: unknown
	): AnyElysia {
		return this.#setField(
			'decorator',
			arguments.length,
			typeOrNameOrDecorators,
			nameOrDecorators,
			value
		)
	}

	#setField(
		field: 'decorator' | 'store',
		argCount: number,
		typeOrName: unknown,
		nameOrValue: unknown,
		value: unknown
	): this {
		let as: ContextAppendType = 'append'
		let name = ''

		switch (argCount) {
			case 1:
				value = typeOrName
				break

			case 2:
				if (typeOrName === 'append' || typeOrName === 'override')
					as = typeOrName
				else name = typeOrName as string

				value = nameOrValue
				break

			case 3:
				as = typeOrName as ContextAppendType
				name = nameOrValue as string
				break

			default:
				return this
		}

		this.#assertTableMutable(field === 'store' ? 'state' : 'decorate')
		// the keys `mergeDeep` skips: an own `__proto__` in either table turns
		// a spread or assign copy of it, or the context prototype, into a swap
		if (dangerousKeys.has(name)) return this

		const ext = this.#ext
		// whether #table starts the table, rather than share a parent's
		let fresh = true
		for (
			let app: AnyElysia | undefined = this as AnyElysia;
			fresh && app;
			app = app.scopeParent
		)
			fresh = !app['~ext']?.[field]

		const target = this.#table(field)

		switch (typeof value) {
			case 'object':
				if (!value) return this

				if (name) {
					const existing = target[name]

					// `mergeDeep` returns the target unchanged when either side
					// is not a plain object (primitive/null/array/class-like),
					// so a cross-kind `override` would silently no-op. When the
					// kinds are incompatible, replace instead of merge.
					if (
						existing &&
						typeof existing === 'object' &&
						!Array.isArray(existing) &&
						!Array.isArray(value)
					)
						target[name] = mergeDeep(
							target[name] as any,
							value!,
							undefined,
							as === 'override'
						)
					else target[name] = value

					markSingletons(target[name])

					return this
				}

				if (fresh) {
					Object.assign(target, value)
					// the keys `mergeDeep` skips on a later call: an own
					// `__proto__` here would reach the context prototype
					for (const key of dangerousKeys) delete target[key]
				} else
					ext[field] = mergeDeep(
						target,
						value as any,
						undefined,
						as === 'override'
					)

				markStoredSingletons(ext[field], value)

				return this

			case 'function':
				if (name) {
					if (as === 'override' || !(name in target)) {
						target[name] = value

						markSingletons(value)
					}
				} else {
					const table = (value as Function)(target)
					// the result becomes the table, held to the same rule
					if (table && typeof table === 'object')
						for (const key of dangerousKeys) delete table[key]

					ext[field] = table

					markStoredSingletons(ext[field], ext[field] as object)
				}

				return this

			default:
				if (as === 'override' || !(name in target)) target[name] = value

				return this
		}
	}

	/**
	 * ### state
	 * Assign global mutable state accessible for all handler.
	 *
	 * ---
	 * @example
	 * ```typescript
	 * new Elysia()
	 *     .state('counter', 0)
	 *     .get('/', ({ store: { counter } }) => ++counter)
	 * ```
	 */
	state<const Name extends string | number | symbol, Value>(
		name: Name,
		value: Value
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Singleton['decorator']
			store: Prettify<Singleton['store'] & { [k in Name]: Value }>
			derive: Singleton['derive']
		},
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	state<NewStore extends Record<string, unknown>>(
		store: NewStore
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Singleton['decorator']
			store: Prettify<Singleton['store'] & NewStore>
			derive: Singleton['derive']
		},
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	state<NewStore extends Record<string, unknown>>(
		mapper: (store: Singleton['store']) => NewStore
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Singleton['decorator']
			store: NewStore
			derive: Singleton['derive']
		},
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	state<const Name extends string | number | symbol, Value>(
		type: 'append',
		name: Name,
		value: Value
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Singleton['decorator']
			store: Prettify<Singleton['store'] & { [k in Name]: Value }>
			derive: Singleton['derive']
		},
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	state<const Name extends string | number | symbol, Value>(
		type: 'override',
		name: Name,
		value: Value
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Singleton['decorator']
			store: Prettify<
				Omit<Singleton['store'], Name> & { [k in Name]: Value }
			>
			derive: Singleton['derive']
		},
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	state<NewStore extends Record<string, unknown>>(
		type: 'append',
		store: NewStore
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Singleton['decorator']
			store: Prettify<Singleton['store'] & NewStore>
			derive: Singleton['derive']
		},
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	state<NewStore extends Record<string, unknown>>(
		type: 'override',
		store: NewStore
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Singleton['decorator']
			store: Prettify<Omit<Singleton['store'], keyof NewStore> & NewStore>
			derive: Singleton['derive']
		},
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	state(
		typeOrNameOrStore:
			| ContextAppendType
			| string
			| Record<string, unknown>
			| Function,
		nameOrStore?: unknown,
		value?: unknown
	): AnyElysia {
		return this.#setField(
			'store',
			arguments.length,
			typeOrNameOrStore,
			nameOrStore,
			value
		)
	}

	headers(headers: Record<string, string>) {
		this.#assertTableMutable('headers')
		Object.assign(this.#table('headers'), headers)

		return this
	}

	#on<Event extends keyof AppHook>(
		type: Event,
		fn: UnwrapArray<AppHook[Event]>,
		scope: EventScope = this['~config']?.as as EventScope
	): this {
		this.#assertMutable(type)

		// `{}` falls back to the instance default, like an omitted scope
		if (scope && typeof scope === 'object')
			scope = (legacyScope(scope) ?? this['~config']?.as) as EventScope

		assertScope(scope)

		const added: Partial<AppHook> = nullObject()
		;(added as any)[type] = fn
		hookOrigin.set(added, true)

		if (type === 'trace') this['~hasTrace'] = true

		this.#pushChainNode(added, scope)

		return this
	}

	#pushChainNode(
		added: Partial<AppHook>,
		scope: EventScope | undefined,
		// set for a propagated copy of `registration`, from `owner`'s chain
		registration?: ChainNode,
		origin?: number,
		owner?: object,
		key?: string,
		// a copy whose key is on this chain already, see `#propagateHooks`
		dup?: true
	) {
		const parent = this['~hookChain']
		const refs =
			(parent !== undefined && parent.refs) ||
			Elysia.#hookHasString(added as Record<string, unknown>)

		// an own exported registration is named here; a `local` one once
		// `.as()` exports it, a copy by `#propagateHooks`
		if (
			!registration &&
			(scope === 'plugin' || scope === 'global') &&
			!hollow(added)
		)
			key = this.#nameRegistration()
		// set on the shadowing node and every later one, like `refs`
		if ((parent as { dup?: true } | undefined)?.dup) dup = true

		const node: ChainNode = registration
			? {
					added,
					parent,
					refs,
					scope,
					propagated: true,
					owner,
					origin,
					registration,
					key
				}
			: {
					added,
					parent,
					refs,
					scope,
					owner: this['~scopeChild'] ? this : undefined,
					origin: this.hash,
					key
				}

		// on this chain already: the earlier occurrence is shadowed (see
		// `flattenChain`), and the compact lane can't tell, so it opts out.
		// Set only then: most nodes never carry the slot
		if (
			dup ||
			(!registration && key !== undefined && this.#holdKey(key, node))
		)
			(node as { dup?: true }).dup = true

		this['~hookChain'] = node
	}

	/** Record `key` on this chain; true if it already was */
	#holdKey(key: string, registration: ChainNode): true | undefined {
		let keys = chainKeys.get(this)
		if (!keys) chainKeys.set(this, (keys = new Map()))
		if (keys.has(key)) return true
		keys.set(key, registration)
	}

	/**
	 * Key of the next registration this named instance exports first: its
	 * n-th one, so same-name instances built alike agree, whoever consumes
	 * them and when (see `ChainNode.key`)
	 */
	#nameRegistration() {
		if (this.hash === undefined) return

		let counter = keyCounters.get(this)
		if (!counter)
			keyCounters.set(
				this,
				(counter = { p: this.hash.toString(36) + ':', n: 0 })
			)

		// joined, not `+`: a flat string, not a rope resolved on first lookup
		return [counter.p, counter.n++].join('')
	}

	#onBranch(
		type: AppEvent,
		scopeOrFn: EventScope | EventFn<AppEvent>,
		fn?: EventFn<AppEvent>
	): this {
		return fn
			? this.#on(type, fn, scopeOrFn as EventScope)
			: this.#on(type, scopeOrFn as EventFn<'beforeHandle'>)
	}

	onRequest(fn: MaybeArray<PreHandler<{}, Singleton>>): this
	onRequest(fn?: any): this {
		return this.#on('request', fn, 'global')
	}

	onParse(
		fn: MaybeArray<
			BodyHandler<
				MergeSchema<{}, {}, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>
			>
		>
	): this
	onParse(name: string): this
	/** @deprecated 1.x syntax, use `.onParse('plugin', fn)`, `'scoped'` is now `'plugin'` */
	onParse<const As extends 'local' | 'scoped' | 'global'>(
		options: { as: As },
		fn: MaybeArray<
			BodyHandler<
				MergeSchema<{}, {}, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				LegacyScope<As>
			>
		>
	): this
	onParse<const HookScope extends EventScope>(
		scope: HookScope,
		fn: MaybeArray<
			BodyHandler<
				MergeSchema<{}, {}, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				HookScope
			>
		>
	): this
	onParse(scopeOrFnOrName: any, fn?: any): this {
		// bind a name this instance already knows now, before absorption merges
		// it into the root table where the last plugin wins; unknown names stay
		// strings and resolve at compile time (parser may be registered later)
		if (fn === undefined && typeof scopeOrFnOrName === 'string') {
			const named = this['~ext']?.parser?.[scopeOrFnOrName]
			if (named) return this.#onBranch('parse', named as any)
		}

		return this.#onBranch('parse', scopeOrFnOrName as any, fn as any)
	}

	parser<const Name extends string>(
		name: Name,
		fn: BodyHandler<
			MergeSchema<
				Volatile['schema'],
				MergeSchema<Ephemeral['schema'], Metadata['schema']>,
				BasePath
			> &
				Metadata['schemas'] &
				Ephemeral['schemas'] &
				Volatile['schemas'],
			Singleton & {
				derive: Ephemeral['derive'] & Volatile['derive']
			}
		>
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		{
			schema: Metadata['schema']
			schemas: Metadata['schemas']
			macro: Metadata['macro']
			macroFn: Metadata['macroFn']
			// register the name so route-level `parse: '<name>'` typechecks
			parser: Metadata['parser'] & {
				[name in Name]: BodyHandler<any, any>
			}
			response: Metadata['response']
		},
		Routes,
		Ephemeral,
		Volatile
	> {
		this.#assertTableMutable('parser')
		const parsers = this.#table('parser')
		parsers[name] = fn

		return this as any
	}

	/**
	 * ### onStart | Life cycle event
	 * Called after server is ready for serving
	 *
	 * ---
	 * @example
	 * ```typescript
	 * new Elysia()
	 *     .onStart(({ server }) => {
	 *         console.log(`Running at ${server?.url}`)
	 *     })
	 *     .listen(3000)
	 * ```
	 */
	onStart(handler: MaybeArray<GracefulHandler<this>>): this {
		this.#assertMutable('onStart')
		const arr = (this.#ext.setup ??= [])
		arr.push(...([] as GracefulHandler<any>[]).concat(handler))

		return this
	}

	onTransform(
		fn: MaybeArray<
			PreValidationTransform<
				MergeSchema<{}, {}, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>
			>
		>
	): this
	/** @deprecated 1.x syntax, use `.onTransform('plugin', fn)`, `'scoped'` is now `'plugin'` */
	onTransform<const As extends 'local' | 'scoped' | 'global'>(
		options: { as: As },
		fn: MaybeArray<
			PreValidationTransform<
				MergeSchema<{}, {}, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				LegacyScope<As>
			>
		>
	): this
	onTransform<const HookScope extends EventScope>(
		scope: HookScope,
		fn: MaybeArray<
			PreValidationTransform<
				MergeSchema<{}, {}, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				HookScope
			>
		>
	): this
	onTransform(scopeOrFn: any, fn?: any): this {
		return this.#onBranch('transform', scopeOrFn, fn)
	}

	onBeforeHandle<
		const Handler extends MaybeArray<
			OptionalHandler<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				Scope
			>
		>
	>(
		fn: Handler
	): InstanceHookReturn<
		Scope,
		BasePath,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		ElysiaHandlerToResponseSchemaAmbiguous<Handler>
	>

	onBeforeHandle<
		const Handler extends MaybeArray<
			OptionalHandler<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>
			>
		>
	>(
		scope: 'local',
		fn: Handler
	): LocalHookReturn<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		ElysiaHandlerToResponseSchemaAmbiguous<Handler>
	>

	onBeforeHandle<
		const Handler extends MaybeArray<
			OptionalHandler<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				'plugin'
			>
		>
	>(
		scope: 'plugin',
		fn: Handler
	): PluginHookReturn<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		ElysiaHandlerToResponseSchemaAmbiguous<Handler>
	>

	onBeforeHandle<
		const Handler extends MaybeArray<
			OptionalHandler<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				'global'
			>
		>
	>(
		scope: 'global',
		fn: Handler
	): GlobalHookReturn<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		ElysiaHandlerToResponseSchemaAmbiguous<Handler>
	>

	/** @deprecated 1.x syntax, use `.onBeforeHandle('plugin', fn)`, `'scoped'` is now `'plugin'` */
	onBeforeHandle<
		const As extends 'local' | 'scoped' | 'global',
		const Handler extends MaybeArray<
			OptionalHandler<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				LegacyScope<As>
			>
		>
	>(
		options: { as: As },
		fn: Handler
	): ScopedHookReturn<
		LegacyScope<As>,
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		ElysiaHandlerToResponseSchemaAmbiguous<Handler>
	>

	onBeforeHandle<
		const HookScope extends EventScope,
		const Handler extends MaybeArray<
			OptionalHandler<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				HookScope
			>
		>
	>(
		scope: HookScope,
		fn: Handler
	): ScopedHookReturn<
		HookScope,
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		ElysiaHandlerToResponseSchemaAmbiguous<Handler>
	>

	onBeforeHandle(scopeOrFn: any, fn?: any): any {
		return this.#onBranch('beforeHandle', scopeOrFn, fn)
	}

	derive<
		const Derivative extends
			| Record<string, unknown>
			| ElysiaStatus<any, any, any>
			| Error
			| void
	>(
		transform: (
			context: [Scope] extends ['local']
				? Context<
						HookContextSchema<
							Metadata,
							Ephemeral,
							Volatile,
							BasePath
						>,
						HookContextSingleton<Singleton, Ephemeral, Volatile>
					>
				: LifecycleContext<
						HookContextSchema<
							Metadata,
							Ephemeral,
							Volatile,
							BasePath
						>,
						HookContextSingleton<Singleton, Ephemeral, Volatile>,
						undefined,
						Scope
					>
		) => MaybePromise<Derivative>
	): InstanceHookReturn<
		Scope,
		BasePath,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		DeriveResponse<Derivative>,
		ExcludeElysiaResponse<Derivative>
	>

	derive<
		const Derivative extends
			| Record<string, unknown>
			| ElysiaStatus<any, any, any>
			| Error
			| void
	>(
		scope: 'local',
		transform: (
			context: Context<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>
			>
		) => MaybePromise<Derivative>
	): LocalHookReturn<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		DeriveResponse<Derivative>,
		ExcludeElysiaResponse<Derivative>
	>

	// Scoped (`'plugin'`): accumulate into the Ephemeral derive channel.
	derive<
		const Derivative extends
			| Record<string, unknown>
			| ElysiaStatus<any, any, any>
			| Error
			| void
	>(
		scope: 'plugin',
		transform: (
			context: LifecycleContext<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				'plugin'
			>
		) => MaybePromise<Derivative>
	): PluginHookReturn<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		DeriveResponse<Derivative>,
		ExcludeElysiaResponse<Derivative>
	>

	derive<
		const Derivative extends
			| Record<string, unknown>
			| ElysiaStatus<any, any, any>
			| Error
			| void
	>(
		scope: 'global',
		transform: (
			context: LifecycleContext<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				'global'
			>
		) => MaybePromise<Derivative>
	): GlobalHookReturn<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		DeriveResponse<Derivative>,
		ExcludeElysiaResponse<Derivative>
	>

	/** @deprecated 1.x syntax, use `.derive('plugin', fn)`, `'scoped'` is now `'plugin'` */
	derive<
		const As extends 'local' | 'scoped' | 'global',
		const Derivative extends
			| Record<string, unknown>
			| ElysiaStatus<any, any, any>
			| Error
			| void
	>(
		options: { as: As },
		transform: (
			context: LifecycleContext<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				LegacyScope<As>
			>
		) => MaybePromise<Derivative>
	): ScopedHookReturn<
		LegacyScope<As>,
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		DeriveResponse<Derivative>,
		ExcludeElysiaResponse<Derivative>
	>

	derive<
		const HookScope extends EventScope,
		const Derivative extends
			| Record<string, unknown>
			| ElysiaStatus<any, any, any>
			| Error
			| void
	>(
		scope: HookScope,
		transform: (
			context: LifecycleContext<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				HookScope
			>
		) => MaybePromise<Derivative>
	): ScopedHookReturn<
		HookScope,
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		DeriveResponse<Derivative>,
		ExcludeElysiaResponse<Derivative>
	>

	derive(
		scopeOrFn: EventScope | Function | { as: string },
		fn?: Function
	): any {
		return this.#derive(scopeOrFn, fn)
	}

	#derive(
		scopeOrFn: EventScope | Function | { as: string },
		fn: Function | undefined,
		map?: (fn: Function) => unknown
	): this {
		this.#onBranch('beforeHandle', scopeOrFn as any, fn as any)

		const d = fn ?? scopeOrFn
		const entries = ((this['~hookChain'] as { added: any }).added[
			'~deriveEntries'
		] ??= [])

		if (Array.isArray(d)) for (const f of d) entries.push(map ? map(f) : f)
		else entries.push(map ? map(d as Function) : d)

		return this
	}

	mapDerive<
		const Derivative extends
			| Record<string, unknown>
			| ElysiaStatus<any, any, any>
			| Error
			| void
	>(
		transform: (
			context: Context<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>
			>
		) => MaybePromise<Derivative>
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		{
			derive: ExcludeElysiaResponse<Derivative>
			schema: Volatile['schema']
			schemas: Volatile['schemas']
			response: UnionResponseStatus<
				Volatile['response'],
				DeriveResponse<Derivative>
			>
			error: Volatile['error']
		}
	>

	mapDerive<
		const Derivative extends
			| Record<string, unknown>
			| ElysiaStatus<any, any, any>
			| Error
			| void
	>(
		scope: 'local',
		transform: (
			context: Context<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>
			>
		) => MaybePromise<Derivative>
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		{
			derive: ExcludeElysiaResponse<Derivative>
			schema: Volatile['schema']
			schemas: Volatile['schemas']
			response: UnionResponseStatus<
				Volatile['response'],
				DeriveResponse<Derivative>
			>
			error: Volatile['error']
		}
	>

	mapDerive<
		const Derivative extends
			| Record<string, unknown>
			| ElysiaStatus<any, any, any>
			| Error
			| void
	>(
		scope: 'plugin',
		transform: (
			context: LifecycleContext<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				'plugin'
			>
		) => MaybePromise<Derivative>
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		{
			derive: ExcludeElysiaResponse<Derivative>
			schema: Ephemeral['schema']
			schemas: Ephemeral['schemas']
			response: UnionResponseStatus<
				Ephemeral['response'],
				DeriveResponse<Derivative>
			>
			error: Ephemeral['error']
		},
		Volatile
	>

	mapDerive<
		const Derivative extends
			| Record<string, unknown>
			| ElysiaStatus<any, any, any>
			| Error
			| void
	>(
		scope: 'global',
		transform: (
			context: LifecycleContext<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				'global'
			>
		) => MaybePromise<Derivative>
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Singleton['decorator']
			store: Singleton['store']
			derive: ExcludeElysiaResponse<Derivative>
		},
		Definitions,
		{
			schema: Metadata['schema']
			schemas: Metadata['schemas']
			macro: Metadata['macro']
			macroFn: Metadata['macroFn']
			parser: Metadata['parser']
			response: UnionResponseStatus<
				Metadata['response'],
				DeriveResponse<Derivative>
			>
		},
		Routes,
		Ephemeral,
		Volatile
	>

	/** @deprecated 1.x syntax, use `.mapDerive('plugin', fn)`, `'scoped'` is now `'plugin'` */
	mapDerive<
		const As extends 'local' | 'scoped' | 'global',
		const Derivative extends
			| Record<string, unknown>
			| ElysiaStatus<any, any, any>
			| Error
			| void
	>(
		options: { as: As },
		transform: (
			context: LifecycleContext<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				LegacyScope<As>
			>
		) => MaybePromise<Derivative>
	): ScopedMapDeriveReturn<
		LegacyScope<As>,
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		DeriveResponse<Derivative>,
		ExcludeElysiaResponse<Derivative>
	>

	mapDerive<
		const HookScope extends EventScope,
		const Derivative extends
			| Record<string, unknown>
			| ElysiaStatus<any, any, any>
			| Error
			| void
	>(
		scope: HookScope,
		transform: (
			context: LifecycleContext<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				HookScope
			>
		) => MaybePromise<Derivative>
	): ScopedMapDeriveReturn<
		HookScope,
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		DeriveResponse<Derivative>,
		ExcludeElysiaResponse<Derivative>
	>

	mapDerive(
		scopeOrFn: EventScope | Function | { as: string },
		fn?: Function
	): any {
		return this.#derive(scopeOrFn, fn, mapDeriveEntry)
	}

	onAfterHandle<
		const Handler extends MaybeArray<
			AfterHandler<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				Scope
			>
		>
	>(
		fn: Handler
	): InstanceHookReturn<
		Scope,
		BasePath,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		ElysiaHandlerToResponseSchemaAmbiguous<Handler>
	>

	onAfterHandle<
		const Handler extends MaybeArray<
			AfterHandler<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>
			>
		>
	>(
		scope: 'local',
		fn: Handler
	): LocalHookReturn<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		ElysiaHandlerToResponseSchemaAmbiguous<Handler>
	>

	onAfterHandle<
		const Handler extends MaybeArray<
			AfterHandler<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				'plugin'
			>
		>
	>(
		scope: 'plugin',
		fn: Handler
	): PluginHookReturn<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		ElysiaHandlerToResponseSchemaAmbiguous<Handler>
	>

	onAfterHandle<
		const Handler extends MaybeArray<
			AfterHandler<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				'global'
			>
		>
	>(
		scope: 'global',
		fn: Handler
	): GlobalHookReturn<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		ElysiaHandlerToResponseSchemaAmbiguous<Handler>
	>

	/** @deprecated 1.x syntax, use `.onAfterHandle('plugin', fn)`, `'scoped'` is now `'plugin'` */
	onAfterHandle<
		const As extends 'local' | 'scoped' | 'global',
		const Handler extends MaybeArray<
			AfterHandler<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				LegacyScope<As>
			>
		>
	>(
		options: { as: As },
		fn: Handler
	): ScopedHookReturn<
		LegacyScope<As>,
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		ElysiaHandlerToResponseSchemaAmbiguous<Handler>
	>

	onAfterHandle<
		const HookScope extends EventScope,
		const Handler extends MaybeArray<
			AfterHandler<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				HookScope
			>
		>
	>(
		scope: HookScope,
		fn: Handler
	): ScopedHookReturn<
		HookScope,
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		ElysiaHandlerToResponseSchemaAmbiguous<Handler>
	>

	onAfterHandle(scopeOrFn: any, fn?: any): any {
		return this.#onBranch('afterHandle', scopeOrFn, fn)
	}

	mapResponse(
		fn: MaybeArray<
			MapResponse<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>
			>
		>
	): this
	/** @deprecated 1.x syntax, use `.mapResponse('plugin', fn)`, `'scoped'` is now `'plugin'` */
	mapResponse<const As extends 'local' | 'scoped' | 'global'>(
		options: { as: As },
		fn: MaybeArray<
			MapResponse<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				LegacyScope<As>
			>
		>
	): this
	mapResponse<const HookScope extends EventScope>(
		scope: HookScope,
		fn: MaybeArray<
			MapResponse<
				HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
				HookContextSingleton<Singleton, Ephemeral, Volatile>,
				undefined,
				HookScope
			>
		>
	): this
	mapResponse(scopeOrFn: any, fn?: any): this {
		return this.#onBranch('mapResponse', scopeOrFn, fn)
	}

	onAfterResponse(
		fn: AfterResponseHandler<
			HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
			HookContextSingleton<Singleton, Ephemeral, Volatile>
		>
	): this
	/** @deprecated 1.x syntax, use `.onAfterResponse('plugin', fn)`, `'scoped'` is now `'plugin'` */
	onAfterResponse<const As extends 'local' | 'scoped' | 'global'>(
		options: { as: As },
		fn: AfterResponseHandler<
			HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
			HookContextSingleton<Singleton, Ephemeral, Volatile>,
			undefined,
			LegacyScope<As>
		>
	): this
	onAfterResponse<const HookScope extends EventScope>(
		scope: HookScope,
		fn: AfterResponseHandler<
			HookContextSchema<Metadata, Ephemeral, Volatile, BasePath>,
			HookContextSingleton<Singleton, Ephemeral, Volatile>,
			undefined,
			HookScope
		>
	): this
	onAfterResponse(scopeOrFn: any, fn?: any): this {
		return this.#onBranch('afterResponse', scopeOrFn, fn)
	}

	onError<
		const Handler extends MaybeArray<
			ErrorHandler<
				[
					...Definitions['error'],
					...Ephemeral['error'],
					...Volatile['error']
				],
				{},
				Singleton
			>
		>
	>(
		fn: Handler
	): CatchAllHookReturn<
		// the instance's default scope, as the runtime registers it
		Scope,
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		Handler
	>
	onError<
		const E extends AnyErrorConstructor &
			(abstract new (...args: any) => Error),
		const Fn extends (
			context: ErrorContext<
				{},
				Singleton & {
					derive: Scope extends 'local'
						? Partial<Ephemeral['derive'] & Volatile['derive']>
						: Scope extends 'plugin'
							? Ephemeral['derive'] & Partial<Volatile['derive']>
							: Ephemeral['derive'] & Volatile['derive']
				}
			> & {
				error: InstanceType<E>
			}
		) => unknown
	>(
		error: E,
		fn: Fn
	): Scope extends 'local'
		? Elysia<
				BasePath,
				Scope,
				Singleton,
				Definitions,
				Metadata,
				Routes,
				Ephemeral,
				{
					derive: Volatile['derive']
					schema: Volatile['schema']
					schemas: Volatile['schemas']
					response: Volatile['response']
					error: [
						...Volatile['error'],
						ErrorDefinitionEntry<E, ReturnType<Fn>>
					]
				}
			>
		: Scope extends 'plugin'
			? Elysia<
					BasePath,
					Scope,
					Singleton,
					Definitions,
					Metadata,
					Routes,
					{
						derive: Ephemeral['derive']
						schema: Ephemeral['schema']
						schemas: Ephemeral['schemas']
						response: Ephemeral['response']
						error: [
							...Ephemeral['error'],
							ErrorDefinitionEntry<E, ReturnType<Fn>>
						]
					},
					Volatile
				>
			: Elysia<
					BasePath,
					Scope,
					Singleton,
					{
						typebox: Definitions['typebox']
						error: [
							...Definitions['error'],
							ErrorDefinitionEntry<E, ReturnType<Fn>>
						]
					},
					Metadata,
					Routes,
					Ephemeral,
					Volatile
				>
	onError<
		const E extends AnyErrorConstructor &
			(abstract new (...args: any) => Error),
		const Value
	>(
		error: E,
		value: Value
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		{
			derive: Volatile['derive']
			schema: Volatile['schema']
			schemas: Volatile['schemas']
			response: Volatile['response']
			error: [...Volatile['error'], ErrorDefinitionEntry<E, Value>]
		}
	>
	onError<
		const Handler extends MaybeArray<
			ErrorHandler<
				[
					...Definitions['error'],
					...Ephemeral['error'],
					...Volatile['error']
				],
				{},
				Singleton & {
					derive: Partial<Ephemeral['derive'] & Volatile['derive']>
				}
			>
		>
	>(
		scope: 'local',
		fn: Handler
	): CatchAllHookReturn<
		'local',
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		Handler
	>
	onError<
		const Handler extends MaybeArray<
			ErrorHandler<
				[
					...Definitions['error'],
					...Ephemeral['error'],
					...Volatile['error']
				],
				{},
				Singleton & {
					derive: Ephemeral['derive'] & Partial<Volatile['derive']>
				}
			>
		>
	>(
		scope: 'plugin',
		fn: Handler
	): CatchAllHookReturn<
		'plugin',
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		Handler
	>
	onError<
		const Handler extends MaybeArray<
			ErrorHandler<
				[
					...Definitions['error'],
					...Ephemeral['error'],
					...Volatile['error']
				],
				{},
				Singleton & {
					derive: Ephemeral['derive'] & Volatile['derive']
				}
			>
		>
	>(
		scope: 'global',
		fn: Handler
	): CatchAllHookReturn<
		'global',
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		Handler
	>
	/** @deprecated 1.x syntax, use `.onError('plugin', fn)`, `'scoped'` is now `'plugin'` */
	onError<
		const As extends 'local' | 'scoped' | 'global',
		const Handler extends MaybeArray<
			ErrorHandler<
				[
					...Definitions['error'],
					...Ephemeral['error'],
					...Volatile['error']
				],
				{},
				Singleton & {
					derive: Partial<Ephemeral['derive'] & Volatile['derive']>
				}
			>
		>
	>(
		options: { as: As },
		fn: Handler
	): CatchAllHookReturn<
		LegacyScope<As>,
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		Handler
	>
	onError<
		const HookScope extends EventScope,
		const Handler extends MaybeArray<
			ErrorHandler<
				[
					...Definitions['error'],
					...Ephemeral['error'],
					...Volatile['error']
				],
				{},
				Singleton & {
					derive: Partial<Ephemeral['derive'] & Volatile['derive']>
				}
			>
		>
	>(
		scope: HookScope,
		fn: Handler
	): CatchAllHookReturn<
		HookScope,
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		Handler
	>

	onError<
		const S extends EventScope,
		const E extends AnyErrorConstructor &
			(abstract new (...args: any) => Error),
		const Fn extends (
			context: ErrorContext<
				{},
				{
					store: Singleton['store']
					decorator: Singleton['decorator']
					derive: {}
				}
			> & {
				error: InstanceType<E>
			}
		) => unknown
	>(
		scope: S,
		error: E,
		fn: Fn
	): S extends 'global'
		? Elysia<
				BasePath,
				Scope,
				Singleton,
				{
					typebox: Definitions['typebox']
					error: [
						...Definitions['error'],
						ErrorDefinitionEntry<E, ReturnType<Fn>>
					]
				},
				Metadata,
				Routes,
				Ephemeral,
				Volatile
			>
		: S extends 'plugin'
			? Elysia<
					BasePath,
					Scope,
					Singleton,
					Definitions,
					Metadata,
					Routes,
					{
						derive: Ephemeral['derive']
						schema: Ephemeral['schema']
						schemas: Ephemeral['schemas']
						response: Ephemeral['response']
						error: [
							...Ephemeral['error'],
							ErrorDefinitionEntry<E, ReturnType<Fn>>
						]
					},
					Volatile
				>
			: Elysia<
					BasePath,
					Scope,
					Singleton,
					Definitions,
					Metadata,
					Routes,
					Ephemeral,
					{
						derive: Volatile['derive']
						schema: Volatile['schema']
						schemas: Volatile['schemas']
						response: Volatile['response']
						error: [
							...Volatile['error'],
							ErrorDefinitionEntry<E, ReturnType<Fn>>
						]
					}
				>

	onError<
		const S extends EventScope,
		const E extends AnyErrorConstructor &
			(abstract new (...args: any) => Error),
		const Value
	>(
		scope: S,
		error: E,
		value: Value
	): S extends 'global'
		? Elysia<
				BasePath,
				Scope,
				Singleton,
				{
					typebox: Definitions['typebox']
					error: [
						...Definitions['error'],
						ErrorDefinitionEntry<E, Value>
					]
				},
				Metadata,
				Routes,
				Ephemeral,
				Volatile
			>
		: S extends 'plugin'
			? Elysia<
					BasePath,
					Scope,
					Singleton,
					Definitions,
					Metadata,
					Routes,
					{
						derive: Ephemeral['derive']
						schema: Ephemeral['schema']
						schemas: Ephemeral['schemas']
						response: Ephemeral['response']
						error: [
							...Ephemeral['error'],
							ErrorDefinitionEntry<E, Value>
						]
					},
					Volatile
				>
			: Elysia<
					BasePath,
					Scope,
					Singleton,
					Definitions,
					Metadata,
					Routes,
					Ephemeral,
					{
						derive: Volatile['derive']
						schema: Volatile['schema']
						schemas: Volatile['schemas']
						response: Volatile['response']
						error: [
							...Volatile['error'],
							ErrorDefinitionEntry<E, Value>
						]
					}
				>
	onError(
		scopeOrFnOrError:
			| EventScope
			| { as: string }
			| EventFn<'error'>
			| AnyErrorConstructor,
		fnOrError?: AnyErrorConstructor | EventFn<'error'> | unknown,
		fn?: EventFn<'error'> | unknown
	): AnyElysia {
		this.#assertMutable('onError')
		switch (arguments.length) {
			case 1:
				if (
					scopeOrFnOrError &&
					typeof scopeOrFnOrError === 'object' &&
					!Array.isArray(scopeOrFnOrError)
				)
					throw new Error(
						'[Elysia] .onError({ CODE: Class }) was removed in 2.0 — use .onError(Class, handler)'
					)

				return this.#onBranch(
					'error',
					scopeOrFnOrError as EventFn<'error'>
				)

			case 2:
				// Any class counts, Error or not (zod v4 `ZodError`). An arrow has no
				// prototype, so it fails as a scope here instead of in `instanceof`
				if (
					typeof scopeOrFnOrError === 'function' &&
					scopeOrFnOrError.prototype instanceof Object
				)
					// scopeOrFnOrError: Error
					// fnOrError: EventFn<'error'>
					return this.#onErrorClass(scopeOrFnOrError, fnOrError)

				return this.#onBranch(
					'error',
					scopeOrFnOrError as EventScope,
					fnOrError as EventFn<'error'>
				)

			case 3:
				return this.#onErrorClass(
					fnOrError,
					fn,
					scopeOrFnOrError as EventScope
				)
		}

		return this
	}

	#onErrorClass(ErrorClass: unknown, fn: unknown, scope?: EventScope): this {
		const run = (
			typeof fn === 'function' ? fn : () => fn
		) as EventFn<'error'>

		return this.#on(
			'error',
			createErrorEventHandler(run, ErrorClass as Error) as any,
			scope
		)
	}

	trace(fn: TraceHandler<any, any>): this
	/** @deprecated 1.x syntax, use `.trace('plugin', fn)`, `'scoped'` is now `'plugin'` */
	trace<const As extends 'local' | 'scoped' | 'global'>(
		options: { as: As },
		fn: TraceHandler<any, any>
	): this
	trace<const HookScope extends EventScope>(
		scope: HookScope,
		fn: TraceHandler<any, any>
	): this
	trace(
		scopeOrFn: EventScope | { as: string } | TraceHandler<any, any>,
		fn?: TraceHandler<any, any>
	): this {
		return this.#onBranch('trace', scopeOrFn as any, fn as any)
	}

	as(type: 'plugin'): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		{
			derive: Ephemeral['derive'] & Volatile['derive']
			schema: MergeSchema<Volatile['schema'], Ephemeral['schema']>
			schemas: Ephemeral['schemas'] & Volatile['schemas']
			response: UnionResponseStatus<
				Ephemeral['response'],
				Volatile['response']
			>
			error: [...Ephemeral['error'], ...Volatile['error']]
		},
		DefaultEphemeral
	>

	as(type: 'global'): Elysia<
		BasePath,
		Scope,
		{
			decorator: Singleton['decorator']
			store: Singleton['store']
			derive: Singleton['derive'] &
				Ephemeral['derive'] &
				Volatile['derive']
		},
		{
			typebox: Definitions['typebox']
			error: [
				...Definitions['error'],
				...Ephemeral['error'],
				...Volatile['error']
			]
		},
		{
			schema: MergeSchema<
				MergeSchema<Volatile['schema'], Ephemeral['schema']>,
				Metadata['schema']
			>
			schemas: Metadata['schemas'] &
				Ephemeral['schemas'] &
				Volatile['schemas']
			macro: Metadata['macro']
			macroFn: Metadata['macroFn']
			parser: Metadata['parser']
			response: UnionResponseStatus<
				Metadata['response'],
				UnionResponseStatus<Ephemeral['response'], Volatile['response']>
			>
		},
		Routes,
		DefaultEphemeral,
		DefaultEphemeral
	>

	as(target: 'plugin' | 'global'): any {
		this.#assertMutable('as')

		// 'local' or a typo would otherwise lift every hook into the parent
		if (target !== 'plugin' && target !== 'global')
			throw new Error(
				`[Elysia] Invalid .as() scope ${JSON.stringify(target)}, expected 'plugin' or 'global' (1.x 'scoped' is 'plugin')`
			)

		this.#as(this['~hookChain'], target)

		return this
	}

	#as(node: ChainNode | undefined, scope: EventScope) {
		const tail = node
		// a promoted key a D1 twin already put on this chain
		let collided = false

		while (node) {
			node = node as Extract<ChainNode, { added: unknown }>

			if (
				node.scope !== 'global' &&
				(node.scope !== scope || node.propagated)
			) {
				node.scope = scope
				node.propagated = false
				if (node.key === undefined && !hollow(node.added)) {
					node.key = this.#nameRegistration()
					if (
						node.key !== undefined &&
						this.#holdKey(node.key, node.registration ?? node)
					)
						collided = true
				}
				// scope decides which hooks count as a plugin's installation,
				// see `flattenChain`; drop every memo built on the old one
				invalidateMacroEpoch()
			}

			node = node.parent
		}

		// rare: the whole chain shadows (exact either way, see `shadowed`;
		// its compact lane stays off)
		if (collided)
			for (let n = tail; n; n = (n as { parent?: ChainNode }).parent)
				(n as { dup?: true }).dup = true
	}

	/**
	 * ### guard
	 * Apply a hook and schema to every route defined after it on this instance.
	 *
	 * ---
	 * @example
	 * ```typescript
	 * new Elysia()
	 *     .guard({ body: t.Object({ name: t.String() }) })
	 *     .post('/', ({ body }) => body)
	 * ```
	 */
	guard<
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string>,
		const Schema extends MergeSchema<
			UnwrapRoute<Input, Definitions['typebox'], BasePath>,
			MergeSchema<
				Volatile['schema'],
				MergeSchema<Ephemeral['schema'], Metadata['schema']>
			>
		> &
			Metadata['schemas'] &
			Ephemeral['schemas'] &
			Volatile['schemas'],
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const BeforeHandle extends MaybeArray<
			OptionalHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const AfterHandle extends MaybeArray<
			AfterHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const ErrorHandle extends MaybeArray<
			ErrorHandler<
				Definitions['error'],
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const Derive extends MaybeArray<
			ResolveHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>
	>(
		hook: GuardLocalHook<
			Input,
			Schema & MacroContext,
			GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>,
			keyof Metadata['parser'],
			BeforeHandle,
			AfterHandle,
			ErrorHandle,
			'merge',
			Derive
		> & { schema: 'merge' } & MacroOptionContext<
				Metadata['macroFn'],
				Schema,
				GuardHookSingleton<
					Singleton,
					Ephemeral,
					Volatile,
					{ derive: {} }
				>
			>
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		{
			derive: Volatile['derive'] &
				// @ts-ignore
				MacroContext['derive'] &
				GuardDerive<Derive>
			schema: Volatile['schema']
			schemas: Volatile['schemas'] &
				UnwrapRoute<Input, Definitions['typebox']> &
				MacroContext
			response: UnionResponseStatus<
				UnionResponseStatus<
					UnionResponseStatus<
						Volatile['response'],
						GuardDeriveResponse<Derive>
					>,
					ElysiaHandlerToResponseSchemaAmbiguous<BeforeHandle>
				>,
				UnionResponseStatus<
					ElysiaHandlerToResponseSchemaAmbiguous<AfterHandle>,
					UnionResponseStatus<
						ErrorHookStatus<ErrorHandle>,
						WithoutMacroCatch<
							MacroContext['return' & keyof MacroContext]
						> & {}
					>
				>
			>
			error: [
				...Volatile['error'],
				...CatchAllEntries<ErrorHandle>,
				...MacroCatchAll<MacroContext['return' & keyof MacroContext]>
			]
		}
	>

	guard<
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string>,
		const Schema extends MergeSchema<
			UnwrapRoute<Input, Definitions['typebox'], BasePath>,
			MergeSchema<
				Volatile['schema'],
				MergeSchema<Ephemeral['schema'], Metadata['schema']>
			>
		> &
			Metadata['schemas'] &
			Ephemeral['schemas'] &
			Volatile['schemas'],
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const BeforeHandle extends MaybeArray<
			OptionalHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const AfterHandle extends MaybeArray<
			AfterHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const ErrorHandle extends MaybeArray<
			ErrorHandler<
				Definitions['error'],
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const Derive extends MaybeArray<
			ResolveHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>
	>(
		hook: GuardLocalHook<
			Input,
			Schema & MacroContext,
			GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>,
			keyof Metadata['parser'],
			BeforeHandle,
			AfterHandle,
			ErrorHandle,
			'override',
			Derive
		> &
			MacroOptionContext<
				Metadata['macroFn'],
				Schema,
				GuardHookSingleton<
					Singleton,
					Ephemeral,
					Volatile,
					{ derive: {} }
				>
			>
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		{
			derive: Volatile['derive'] &
				// @ts-ignore
				MacroContext['derive'] &
				GuardDerive<Derive>
			schema: {} extends Pick<Input, Extract<keyof Input, InputSchemaKey>>
				? Volatile['schema']
				: MergeSchema<
						UnwrapRoute<Input, Definitions['typebox']>,
						Volatile['schema']
					>
			schemas: Volatile['schemas'] & MacroContext
			response: UnionResponseStatus<
				UnionResponseStatus<
					UnionResponseStatus<
						Volatile['response'],
						GuardDeriveResponse<Derive>
					>,
					ElysiaHandlerToResponseSchemaAmbiguous<BeforeHandle>
				>,
				UnionResponseStatus<
					ElysiaHandlerToResponseSchemaAmbiguous<AfterHandle>,
					UnionResponseStatus<
						ErrorHookStatus<ErrorHandle>,
						WithoutMacroCatch<
							MacroContext['return' & keyof MacroContext]
						> & {}
					>
				>
			>
			error: [
				...Volatile['error'],
				...CatchAllEntries<ErrorHandle>,
				...MacroCatchAll<MacroContext['return' & keyof MacroContext]>
			]
		}
	>

	// `guard(hook, run)` is `group('', hook, run)`: a scope-bound hook plus a
	// sandboxed builder whose routes merge back into this instance.
	guard<
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string>,
		const Schema extends MergeSchema<
			UnwrapRoute<Input, Definitions['typebox'], BasePath>,
			MergeSchema<
				Volatile['schema'],
				MergeSchema<Ephemeral['schema'], Metadata['schema']>
			>
		> &
			Metadata['schemas'] &
			Ephemeral['schemas'] &
			Volatile['schemas'],
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const BeforeHandle extends MaybeArray<
			OptionalHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const AfterHandle extends MaybeArray<
			AfterHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const ErrorHandle extends MaybeArray<
			ErrorHandler<
				Definitions['error'],
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const NewElysia extends AnyElysia,
		const Derive extends MaybeArray<
			ResolveHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>
	>(
		hook: GuardLocalHook<
			Input,
			Schema & MacroContext,
			GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>,
			keyof Metadata['parser'],
			BeforeHandle,
			AfterHandle,
			ErrorHandle,
			'merge',
			Derive
		> & { schema: 'merge' } & MacroOptionContext<
				Metadata['macroFn'],
				Schema,
				GuardHookSingleton<
					Singleton,
					Ephemeral,
					Volatile,
					{ derive: {} }
				>
			>,
		run: (
			group: Elysia<
				BasePath,
				Scope,
				{
					decorator: Singleton['decorator']
					store: Singleton['store']
					derive: Singleton['derive'] &
						// @ts-ignore
						MacroContext['derive'] &
						GuardDerive<Derive>
				},
				WithErrorEntries<
					Definitions,
					[
						...CatchAllEntries<ErrorHandle>,
						...MacroCatchAll<
							MacroContext['return' & keyof MacroContext]
						>
					]
				>,
				{
					schema: Metadata['schema']
					schemas: Metadata['schemas'] &
						UnwrapRoute<Input, Definitions['typebox']> &
						MacroContext
					macro: Metadata['macro']
					macroFn: Metadata['macroFn']
					parser: Metadata['parser']
					response: UnionResponseStatus<
						UnionResponseStatus<
							UnionResponseStatus<
								Metadata['response'],
								GuardDeriveResponse<Derive>
							>,
							ElysiaHandlerToResponseSchemaAmbiguous<BeforeHandle>
						>,
						UnionResponseStatus<
							ElysiaHandlerToResponseSchemaAmbiguous<AfterHandle>,
							UnionResponseStatus<
								ErrorHookStatus<ErrorHandle>,
								WithoutMacroCatch<
									MacroContext['return' & keyof MacroContext]
								> & {}
							>
						>
					>
				},
				{},
				Ephemeral,
				Volatile
			>
		) => NewElysia
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes & NewElysia['~Routes'],
		Ephemeral,
		Volatile
	>

	guard<
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string>,
		const Schema extends MergeSchema<
			UnwrapRoute<Input, Definitions['typebox'], BasePath>,
			MergeSchema<
				Volatile['schema'],
				MergeSchema<Ephemeral['schema'], Metadata['schema']>
			>
		> &
			Metadata['schemas'] &
			Ephemeral['schemas'] &
			Volatile['schemas'],
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const BeforeHandle extends MaybeArray<
			OptionalHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const AfterHandle extends MaybeArray<
			AfterHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const ErrorHandle extends MaybeArray<
			ErrorHandler<
				Definitions['error'],
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const NewElysia extends AnyElysia,
		const Derive extends MaybeArray<
			ResolveHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>
	>(
		hook: GuardLocalHook<
			Input,
			Schema & MacroContext,
			GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>,
			keyof Metadata['parser'],
			BeforeHandle,
			AfterHandle,
			ErrorHandle,
			'override',
			Derive
		> &
			MacroOptionContext<
				Metadata['macroFn'],
				Schema,
				GuardHookSingleton<
					Singleton,
					Ephemeral,
					Volatile,
					{ derive: {} }
				>
			>,
		run: (
			group: Elysia<
				BasePath,
				Scope,
				{
					decorator: Singleton['decorator']
					store: Singleton['store']
					derive: Singleton['derive'] &
						// @ts-ignore
						MacroContext['derive'] &
						GuardDerive<Derive>
				},
				WithErrorEntries<
					Definitions,
					[
						...CatchAllEntries<ErrorHandle>,
						...MacroCatchAll<
							MacroContext['return' & keyof MacroContext]
						>
					]
				>,
				{
					schema: MergeSchema<
						UnwrapRoute<Input, Definitions['typebox']>,
						MergeSchema<
							Volatile['schema'],
							MergeSchema<Ephemeral['schema'], Metadata['schema']>
						>
					>
					schemas: Metadata['schemas'] & MacroContext
					macro: Metadata['macro']
					macroFn: Metadata['macroFn']
					parser: Metadata['parser']
					response: UnionResponseStatus<
						UnionResponseStatus<
							UnionResponseStatus<
								Metadata['response'],
								GuardDeriveResponse<Derive>
							>,
							ElysiaHandlerToResponseSchemaAmbiguous<BeforeHandle>
						>,
						UnionResponseStatus<
							ElysiaHandlerToResponseSchemaAmbiguous<AfterHandle>,
							UnionResponseStatus<
								ErrorHookStatus<ErrorHandle>,
								WithoutMacroCatch<
									MacroContext['return' & keyof MacroContext]
								> & {}
							>
						>
					>
				},
				{},
				{
					derive: Ephemeral['derive']
					schema: {}
					schemas: Ephemeral['schemas']
					response: Ephemeral['response']
					error: Ephemeral['error']
				},
				{
					derive: Volatile['derive']
					schema: {}
					schemas: Volatile['schemas']
					response: Volatile['response']
					error: Volatile['error']
				}
			>
		) => NewElysia
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes & NewElysia['~Routes'],
		Ephemeral,
		Volatile
	>

	guard<
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string>,
		const Schema extends MergeSchema<
			UnwrapRoute<Input, Definitions['typebox'], BasePath>,
			MergeSchema<
				Volatile['schema'],
				MergeSchema<Ephemeral['schema'], Metadata['schema']>
			>
		> &
			Metadata['schemas'] &
			Ephemeral['schemas'] &
			Volatile['schemas'],
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const BeforeHandle extends MaybeArray<
			OptionalHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const AfterHandle extends MaybeArray<
			AfterHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const ErrorHandle extends MaybeArray<
			ErrorHandler<
				Definitions['error'],
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const Derive extends MaybeArray<
			ResolveHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>
	>(
		scope: 'local',
		hook: GuardLocalHook<
			Input,
			Schema & MacroContext,
			GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>,
			keyof Metadata['parser'],
			BeforeHandle,
			AfterHandle,
			ErrorHandle,
			'merge',
			Derive
		> & { schema: 'merge' } & MacroOptionContext<
				Metadata['macroFn'],
				Schema,
				GuardHookSingleton<
					Singleton,
					Ephemeral,
					Volatile,
					{ derive: {} }
				>
			>
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		{
			derive: Volatile['derive'] &
				// @ts-ignore
				MacroContext['derive'] &
				GuardDerive<Derive>
			schema: Volatile['schema']
			schemas: Volatile['schemas'] &
				UnwrapRoute<Input, Definitions['typebox']> &
				MacroContext
			response: UnionResponseStatus<
				UnionResponseStatus<
					UnionResponseStatus<
						Volatile['response'],
						GuardDeriveResponse<Derive>
					>,
					ElysiaHandlerToResponseSchemaAmbiguous<BeforeHandle>
				>,
				UnionResponseStatus<
					ElysiaHandlerToResponseSchemaAmbiguous<AfterHandle>,
					UnionResponseStatus<
						ErrorHookStatus<ErrorHandle>,
						WithoutMacroCatch<
							MacroContext['return' & keyof MacroContext]
						> & {}
					>
				>
			>
			error: [
				...Volatile['error'],
				...CatchAllEntries<ErrorHandle>,
				...MacroCatchAll<MacroContext['return' & keyof MacroContext]>
			]
		}
	>

	guard<
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string>,
		const Schema extends MergeSchema<
			UnwrapRoute<Input, Definitions['typebox'], BasePath>,
			MergeSchema<
				Volatile['schema'],
				MergeSchema<Ephemeral['schema'], Metadata['schema']>
			>
		> &
			Metadata['schemas'] &
			Ephemeral['schemas'] &
			Volatile['schemas'],
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const BeforeHandle extends MaybeArray<
			OptionalHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const AfterHandle extends MaybeArray<
			AfterHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const ErrorHandle extends MaybeArray<
			ErrorHandler<
				Definitions['error'],
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const Derive extends MaybeArray<
			ResolveHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>
	>(
		scope: 'local',
		hook: GuardLocalHook<
			Input,
			Schema & MacroContext,
			GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>,
			keyof Metadata['parser'],
			BeforeHandle,
			AfterHandle,
			ErrorHandle,
			'override',
			Derive
		> &
			MacroOptionContext<
				Metadata['macroFn'],
				Schema,
				GuardHookSingleton<
					Singleton,
					Ephemeral,
					Volatile,
					{ derive: {} }
				>
			>
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		{
			derive: Volatile['derive'] &
				// @ts-ignore
				MacroContext['derive'] &
				GuardDerive<Derive>
			schema: {} extends Pick<Input, Extract<keyof Input, InputSchemaKey>>
				? Volatile['schema']
				: MergeSchema<
						UnwrapRoute<Input, Definitions['typebox']>,
						Volatile['schema']
					>
			schemas: Volatile['schemas'] & MacroContext
			response: UnionResponseStatus<
				UnionResponseStatus<
					UnionResponseStatus<
						Volatile['response'],
						GuardDeriveResponse<Derive>
					>,
					ElysiaHandlerToResponseSchemaAmbiguous<BeforeHandle>
				>,
				UnionResponseStatus<
					ElysiaHandlerToResponseSchemaAmbiguous<AfterHandle>,
					UnionResponseStatus<
						ErrorHookStatus<ErrorHandle>,
						WithoutMacroCatch<
							MacroContext['return' & keyof MacroContext]
						> & {}
					>
				>
			>
			error: [
				...Volatile['error'],
				...CatchAllEntries<ErrorHandle>,
				...MacroCatchAll<MacroContext['return' & keyof MacroContext]>
			]
		}
	>

	guard<
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string>,
		const Schema extends MergeSchema<
			UnwrapRoute<Input, Definitions['typebox'], BasePath>,
			MergeSchema<
				Volatile['schema'],
				MergeSchema<Ephemeral['schema'], Metadata['schema']>
			>
		> &
			Metadata['schemas'] &
			Ephemeral['schemas'] &
			Volatile['schemas'],
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const BeforeHandle extends MaybeArray<
			OptionalHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const AfterHandle extends MaybeArray<
			AfterHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const ErrorHandle extends MaybeArray<
			ErrorHandler<
				Definitions['error'],
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const Derive extends MaybeArray<
			ResolveHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>
	>(
		scope: 'plugin',
		hook: GuardLocalHook<
			Input,
			Schema & MacroContext,
			GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>,
			keyof Metadata['parser'],
			BeforeHandle,
			AfterHandle,
			ErrorHandle,
			'merge',
			Derive
		> & { schema: 'merge' } & MacroOptionContext<
				Metadata['macroFn'],
				Schema,
				GuardHookSingleton<
					Singleton,
					Ephemeral,
					Volatile,
					{ derive: {} }
				>
			>
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		{
			derive: Ephemeral['derive'] &
				// @ts-ignore
				MacroContext['derive'] &
				GuardDerive<Derive>
			schema: Ephemeral['schema']
			schemas: Ephemeral['schemas'] &
				UnwrapRoute<Input, Definitions['typebox']> &
				MacroContext
			response: UnionResponseStatus<
				UnionResponseStatus<
					UnionResponseStatus<
						Ephemeral['response'],
						GuardDeriveResponse<Derive>
					>,
					ElysiaHandlerToResponseSchemaAmbiguous<BeforeHandle>
				>,
				UnionResponseStatus<
					ElysiaHandlerToResponseSchemaAmbiguous<AfterHandle>,
					UnionResponseStatus<
						ErrorHookStatus<ErrorHandle>,
						WithoutMacroCatch<
							MacroContext['return' & keyof MacroContext]
						> & {}
					>
				>
			>
			error: [
				...Ephemeral['error'],
				...CatchAllEntries<ErrorHandle>,
				...MacroCatchAll<MacroContext['return' & keyof MacroContext]>
			]
		},
		Volatile
	>

	guard<
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string>,
		const Schema extends MergeSchema<
			UnwrapRoute<Input, Definitions['typebox'], BasePath>,
			MergeSchema<
				Volatile['schema'],
				MergeSchema<Ephemeral['schema'], Metadata['schema']>
			>
		> &
			Metadata['schemas'] &
			Ephemeral['schemas'] &
			Volatile['schemas'],
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const BeforeHandle extends MaybeArray<
			OptionalHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const AfterHandle extends MaybeArray<
			AfterHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const ErrorHandle extends MaybeArray<
			ErrorHandler<
				Definitions['error'],
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const Derive extends MaybeArray<
			ResolveHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>
	>(
		scope: 'plugin',
		hook: GuardLocalHook<
			Input,
			Schema & MacroContext,
			GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>,
			keyof Metadata['parser'],
			BeforeHandle,
			AfterHandle,
			ErrorHandle,
			'override',
			Derive
		> &
			MacroOptionContext<
				Metadata['macroFn'],
				Schema,
				GuardHookSingleton<
					Singleton,
					Ephemeral,
					Volatile,
					{ derive: {} }
				>
			>
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		{
			derive: Ephemeral['derive'] &
				// @ts-ignore
				MacroContext['derive'] &
				GuardDerive<Derive>
			schema: {} extends Pick<Input, Extract<keyof Input, InputSchemaKey>>
				? Ephemeral['schema']
				: MergeSchema<
						UnwrapRoute<Input, Definitions['typebox']>,
						Ephemeral['schema']
					>
			schemas: Ephemeral['schemas'] & MacroContext
			response: UnionResponseStatus<
				UnionResponseStatus<
					UnionResponseStatus<
						Ephemeral['response'],
						GuardDeriveResponse<Derive>
					>,
					ElysiaHandlerToResponseSchemaAmbiguous<BeforeHandle>
				>,
				UnionResponseStatus<
					ElysiaHandlerToResponseSchemaAmbiguous<AfterHandle>,
					UnionResponseStatus<
						ErrorHookStatus<ErrorHandle>,
						WithoutMacroCatch<
							MacroContext['return' & keyof MacroContext]
						> & {}
					>
				>
			>
			error: [
				...Ephemeral['error'],
				...CatchAllEntries<ErrorHandle>,
				...MacroCatchAll<MacroContext['return' & keyof MacroContext]>
			]
		},
		Volatile
	>

	guard<
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string>,
		const Schema extends MergeSchema<
			UnwrapRoute<Input, Definitions['typebox'], BasePath>,
			MergeSchema<
				Volatile['schema'],
				MergeSchema<Ephemeral['schema'], Metadata['schema']>
			>
		> &
			Metadata['schemas'] &
			Ephemeral['schemas'] &
			Volatile['schemas'],
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const BeforeHandle extends MaybeArray<
			OptionalHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const AfterHandle extends MaybeArray<
			AfterHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const ErrorHandle extends MaybeArray<
			ErrorHandler<
				Definitions['error'],
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const Derive extends MaybeArray<
			ResolveHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>
	>(
		scope: 'global',
		hook: GuardLocalHook<
			Input,
			Schema & MacroContext,
			GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>,
			keyof Metadata['parser'],
			BeforeHandle,
			AfterHandle,
			ErrorHandle,
			'merge',
			Derive
		> & { schema: 'merge' } & MacroOptionContext<
				Metadata['macroFn'],
				Schema,
				GuardHookSingleton<
					Singleton,
					Ephemeral,
					Volatile,
					{ derive: {} }
				>
			>
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Singleton['decorator']
			store: Singleton['store']
			derive: Singleton['derive'] &
				// @ts-ignore
				MacroContext['derive'] &
				GuardDerive<Derive>
		},
		WithErrorEntries<
			Definitions,
			[
				...CatchAllEntries<ErrorHandle>,
				...MacroCatchAll<MacroContext['return' & keyof MacroContext]>
			]
		>,
		{
			schema: Metadata['schema']
			schemas: Metadata['schemas'] &
				UnwrapRoute<Input, Definitions['typebox']> &
				MacroContext
			macro: Metadata['macro']
			macroFn: Metadata['macroFn']
			parser: Metadata['parser']
			response: UnionResponseStatus<
				UnionResponseStatus<
					UnionResponseStatus<
						Metadata['response'],
						GuardDeriveResponse<Derive>
					>,
					ElysiaHandlerToResponseSchemaAmbiguous<BeforeHandle>
				>,
				UnionResponseStatus<
					ElysiaHandlerToResponseSchemaAmbiguous<AfterHandle>,
					UnionResponseStatus<
						ErrorHookStatus<ErrorHandle>,
						WithoutMacroCatch<
							MacroContext['return' & keyof MacroContext]
						> & {}
					>
				>
			>
		},
		Routes,
		Ephemeral,
		Volatile
	>

	guard<
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string>,
		const Schema extends MergeSchema<
			UnwrapRoute<Input, Definitions['typebox'], BasePath>,
			MergeSchema<
				Volatile['schema'],
				MergeSchema<Ephemeral['schema'], Metadata['schema']>
			>
		> &
			Metadata['schemas'] &
			Ephemeral['schemas'] &
			Volatile['schemas'],
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const BeforeHandle extends MaybeArray<
			OptionalHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const AfterHandle extends MaybeArray<
			AfterHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const ErrorHandle extends MaybeArray<
			ErrorHandler<
				Definitions['error'],
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const Derive extends MaybeArray<
			ResolveHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>
	>(
		scope: 'global',
		hook: GuardLocalHook<
			Input,
			Schema & MacroContext,
			GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>,
			keyof Metadata['parser'],
			BeforeHandle,
			AfterHandle,
			ErrorHandle,
			'override',
			Derive
		> &
			MacroOptionContext<
				Metadata['macroFn'],
				Schema,
				GuardHookSingleton<
					Singleton,
					Ephemeral,
					Volatile,
					{ derive: {} }
				>
			>
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Singleton['decorator']
			store: Singleton['store']
			derive: Singleton['derive'] &
				// @ts-ignore
				MacroContext['derive'] &
				GuardDerive<Derive>
		},
		WithErrorEntries<
			Definitions,
			[
				...CatchAllEntries<ErrorHandle>,
				...MacroCatchAll<MacroContext['return' & keyof MacroContext]>
			]
		>,
		{
			schema: {} extends Pick<Input, Extract<keyof Input, InputSchemaKey>>
				? Metadata['schema']
				: MergeSchema<
						UnwrapRoute<Input, Definitions['typebox']>,
						Metadata['schema']
					>
			schemas: Metadata['schemas'] & MacroContext
			macro: Metadata['macro']
			macroFn: Metadata['macroFn']
			parser: Metadata['parser']
			response: UnionResponseStatus<
				UnionResponseStatus<
					UnionResponseStatus<
						Metadata['response'],
						GuardDeriveResponse<Derive>
					>,
					ElysiaHandlerToResponseSchemaAmbiguous<BeforeHandle>
				>,
				UnionResponseStatus<
					ElysiaHandlerToResponseSchemaAmbiguous<AfterHandle>,
					UnionResponseStatus<
						ErrorHookStatus<ErrorHandle>,
						WithoutMacroCatch<
							MacroContext['return' & keyof MacroContext]
						> & {}
					>
				>
			>
		},
		Routes,
		Ephemeral,
		Volatile
	>

	guard() {
		// 1.x accepted the scope INSIDE the hook (`guard({ as: 'scoped' })`).
		// 2.0 takes it as the first argument; silently treating the 1.x form
		// as `'local'` would drop the guard from every parent route
		const maybeHook =
			typeof arguments[0] === 'string' ? arguments[1] : arguments[0]
		if (
			maybeHook &&
			typeof maybeHook === 'object' &&
			'as' in maybeHook &&
			maybeHook.as !== undefined
		)
			throw new Error(
				`[elysia] guard({ as: '${maybeHook.as}' }) was removed in 2.0, use guard('${maybeHook.as === 'scoped' ? 'plugin' : maybeHook.as}', { ... })`
			)

		if (arguments.length === 1)
			return this.#guard('local', arguments[0] as Partial<AnyWSLocalHook>)

		if (arguments.length === 2) {
			// `guard(hook, callback)` is `group('', hook, callback)`
			if (typeof arguments[1] === 'function')
				return (this as any).group('', arguments[0], arguments[1])

			return this.#guard(
				arguments[0] as EventScope,
				arguments[1] as Partial<Macro>
			)
		}

		throw new Error(
			'[Elysia] use guard(hook), guard(hook, callback) or guard(scope, hook)'
		)
	}

	#guard(scope: EventScope, hook: Partial<AnyLocalHook>): this {
		assertScope(scope)

		// Invalid guard schemas would disable every nested route.
		if (hook) {
			assertSchemaShape(hook as Record<string, unknown>, '.guard()')
			assertNoResolve(
				hook as Record<string, unknown>,
				'.guard()',
				this['~ext']?.macro
			)
		}

		hook = snapshotHookSchemas(hook, this.models)
		hookToGuard(hook as any)

		this.#pushHook(hook as Partial<AppHook>, scope)

		return this
	}

	group<const Prefix extends string, const NewElysia extends AnyElysia>(
		prefix: Prefix,
		run: (
			group: Elysia<
				Prefix extends '' ? BasePath : JoinPath<BasePath, Prefix>,
				Scope,
				Singleton,
				Definitions,
				{
					schema: MergeSchema<
						UnwrapRoute<{}, Definitions['typebox']>,
						Metadata['schema']
					>
					schemas: UnwrapRoute<{}, Definitions['typebox']> &
						Metadata['schemas']
					macro: Metadata['macro']
					macroFn: Metadata['macroFn']
					parser: Metadata['parser']
					response: Metadata['response']
				},
				{},
				Ephemeral,
				Volatile
			>
		) => NewElysia
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes & NewElysia['~Routes'],
		Ephemeral,
		Volatile
	>

	group<
		const Prefix extends string,
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string>,
		const Schema extends MergeSchema<
			UnwrapRoute<
				Input,
				Definitions['typebox'],
				JoinPath<BasePath, Prefix>
			>,
			MergeSchema<
				Volatile['schema'],
				MergeSchema<Ephemeral['schema'], Metadata['schema']>
			>
		> &
			Metadata['schemas'] &
			Ephemeral['schemas'] &
			Volatile['schemas'],
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const BeforeHandle extends MaybeArray<
			OptionalHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const AfterHandle extends MaybeArray<
			AfterHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const ErrorHandle extends MaybeArray<
			ErrorHandler<
				Definitions['error'],
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const NewElysia extends AnyElysia,
		const Derive extends MaybeArray<
			ResolveHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>
	>(
		prefix: Prefix,
		schema: GuardLocalHook<
			Input,
			Schema & MacroContext,
			GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>,
			keyof Metadata['parser'],
			BeforeHandle,
			AfterHandle,
			ErrorHandle,
			'merge',
			Derive
		> & { schema: 'merge' } & MacroOptionContext<
				Metadata['macroFn'],
				Schema,
				GuardHookSingleton<
					Singleton,
					Ephemeral,
					Volatile,
					{ derive: {} }
				>
			>,
		run: (
			group: Elysia<
				JoinPath<BasePath, Prefix>,
				Scope,
				{
					decorator: Singleton['decorator']
					store: Singleton['store']
					derive: Singleton['derive'] &
						// @ts-ignore
						MacroContext['derive'] &
						GuardDerive<Derive>
				},
				WithErrorEntries<
					Definitions,
					[
						...CatchAllEntries<ErrorHandle>,
						...MacroCatchAll<
							MacroContext['return' & keyof MacroContext]
						>
					]
				>,
				{
					schema: Metadata['schema']
					schemas: Metadata['schemas'] &
						UnwrapRoute<Input, Definitions['typebox']> &
						MacroContext
					macro: Metadata['macro']
					macroFn: Metadata['macroFn']
					parser: Metadata['parser']
					response: UnionResponseStatus<
						UnionResponseStatus<
							UnionResponseStatus<
								Metadata['response'],
								GuardDeriveResponse<Derive>
							>,
							ElysiaHandlerToResponseSchemaAmbiguous<BeforeHandle>
						>,
						UnionResponseStatus<
							ElysiaHandlerToResponseSchemaAmbiguous<AfterHandle>,
							UnionResponseStatus<
								ErrorHookStatus<ErrorHandle>,
								WithoutMacroCatch<
									MacroContext['return' & keyof MacroContext]
								> & {}
							>
						>
					>
				},
				{},
				Ephemeral,
				Volatile
			>
		) => NewElysia
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes & NewElysia['~Routes'],
		Ephemeral,
		Volatile
	>

	group<
		const Prefix extends string,
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string>,
		const Schema extends MergeSchema<
			UnwrapRoute<
				Input,
				Definitions['typebox'],
				JoinPath<BasePath, Prefix>
			>,
			MergeSchema<
				Volatile['schema'],
				MergeSchema<Ephemeral['schema'], Metadata['schema']>
			>
		> &
			Metadata['schemas'] &
			Ephemeral['schemas'] &
			Volatile['schemas'],
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const BeforeHandle extends MaybeArray<
			OptionalHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const AfterHandle extends MaybeArray<
			AfterHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const ErrorHandle extends MaybeArray<
			ErrorHandler<
				Definitions['error'],
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>,
		const NewElysia extends AnyElysia,
		const Derive extends MaybeArray<
			ResolveHandler<
				Schema,
				GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>
			>
		>
	>(
		prefix: Prefix,
		schema: GuardLocalHook<
			Input,
			Schema & MacroContext,
			GuardHookSingleton<Singleton, Ephemeral, Volatile, MacroContext>,
			keyof Metadata['parser'],
			BeforeHandle,
			AfterHandle,
			ErrorHandle,
			'override',
			Derive
		> &
			MacroOptionContext<
				Metadata['macroFn'],
				Schema,
				GuardHookSingleton<
					Singleton,
					Ephemeral,
					Volatile,
					{ derive: {} }
				>
			>,
		run: (
			group: Elysia<
				JoinPath<BasePath, Prefix>,
				Scope,
				{
					decorator: Singleton['decorator']
					store: Singleton['store']
					derive: Singleton['derive'] &
						// @ts-ignore
						MacroContext['derive'] &
						GuardDerive<Derive>
				},
				WithErrorEntries<
					Definitions,
					[
						...CatchAllEntries<ErrorHandle>,
						...MacroCatchAll<
							MacroContext['return' & keyof MacroContext]
						>
					]
				>,
				{
					schema: MergeSchema<
						UnwrapRoute<Input, Definitions['typebox']>,
						MergeSchema<
							Volatile['schema'],
							MergeSchema<Ephemeral['schema'], Metadata['schema']>
						>
					>
					schemas: Metadata['schemas'] & MacroContext
					macro: Metadata['macro']
					macroFn: Metadata['macroFn']
					parser: Metadata['parser']
					response: UnionResponseStatus<
						UnionResponseStatus<
							UnionResponseStatus<
								Metadata['response'],
								GuardDeriveResponse<Derive>
							>,
							ElysiaHandlerToResponseSchemaAmbiguous<BeforeHandle>
						>,
						UnionResponseStatus<
							ElysiaHandlerToResponseSchemaAmbiguous<AfterHandle>,
							UnionResponseStatus<
								ErrorHookStatus<ErrorHandle>,
								WithoutMacroCatch<
									MacroContext['return' & keyof MacroContext]
								> & {}
							>
						>
					>
				},
				{},
				{
					derive: Ephemeral['derive']
					schema: {}
					schemas: Ephemeral['schemas']
					response: Ephemeral['response']
					error: Ephemeral['error']
				},
				{
					derive: Volatile['derive']
					schema: {}
					schemas: Volatile['schemas']
					response: Volatile['response']
					error: Volatile['error']
				}
			>
		) => NewElysia
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes & NewElysia['~Routes'],
		Ephemeral,
		Volatile
	>

	group() {
		this.#assertTableMutable('group')
		const prefix = arguments[0] as string
		const schemaOrRun = arguments[1] as
			| Partial<AnyLocalHook>
			| ((group: AnyElysia) => AnyElysia)
		const run = arguments[2] as
			| ((group: AnyElysia) => AnyElysia)
			| undefined

		const isSchema = typeof schemaOrRun === 'object'
		const callback = (isSchema ? run! : schemaOrRun) as (
			group: AnyElysia
		) => AnyElysia

		const config =
			this['~config'] || prefix
				? {
						...this['~config'],
						name: undefined,
						seed: undefined,
						as: undefined,
						prefix
					}
				: undefined

		// nothing may run between the flag and the constructor reading it
		Elysia.#nextScopeChild = true
		const child = new Elysia(config) as AnyElysia

		child.scopeParent = this as unknown as AnyElysia
		;(this['~scopeChildren'] ??= []).push(child)

		const src = this['~ext']
		if (src) {
			const ext = (child['~ext'] ??= nullObject())
			// Shared, as in 1.x: the child writes straight into these
			for (const field of sharedTables)
				if (src[field])
					(ext as Record<string, unknown>)[field] = src[field]

			if (src.macro) ext.macro = Object.create(src.macro)
		}

		if (isSchema) child.guard({ ...schemaOrRun } as Partial<AnyLocalHook>)

		callback(child)

		if (child.pending)
			return this.#useAsync(child.modules.then(() => child))

		this.#use(child)

		return this
	}

	get #ext(): NonNullable<this['~ext']> {
		return (this['~ext'] ??= nullObject())
	}

	/** A group child starts or takes up its parent's table, see `group()` */
	#table(field: (typeof sharedTables)[number]): Record<string, any> {
		return (this.#ext[field] ??= this.scopeParent
			? this.scopeParent.#table(field)
			: nullObject())
	}

	['~resolvedCapability'](kind: 'trace'): TraceCapability | undefined
	['~resolvedCapability'](
		kind: 'ws'
	): { provider: WSCapability; options: WSOptions | undefined } | undefined
	['~resolvedCapability'](
		kind: 'trace' | 'ws'
	):
		| TraceCapability
		| { provider: WSCapability; options: WSOptions | undefined }
		| undefined {
		if (kind === 'ws') {
			const ws = this['~ext']?.capability?.ws
			const provider = ws?.provider

			if (this['~hasWS'] && !provider)
				throw new Error(wsCapabilityRequired)

			if (!provider) return

			const options =
				this['~hasWS'] && ws!.options?.length
					? provider.resolveOptions(ws!.options)
					: undefined

			return { provider, options }
		}

		const provider = this['~ext']?.capability?.trace?.provider

		if (this['~hasTrace'] && !provider)
			throw new Error(traceCapabilityRequired)

		return provider
	}

	#ensureMacroTable(): NonNullable<NonNullable<this['~ext']>['macro']> {
		const ext = this.#ext
		if (ext.macro) return ext.macro

		const parent = this['~scopeChild'] ? this.scopeParent : undefined
		ext.macro = parent
			? Object.create(parent.#ensureMacroTable())
			: nullObject()

		return ext.macro!
	}

	#pushHook(_hook: Partial<AppHook>, scope?: EventScope): this {
		this.#assertMutable('guard')
		// fold derive into beforeHandle
		let hook = _hook as any

		if (hook.derive) {
			const { derive, ...rest } = hook
			const extras: Function[] = [].concat(derive)
			hook = Object.assign(nullObject(), rest)

			if (extras.length) {
				hook.beforeHandle = extras.concat(hook.beforeHandle || [])
				;(hook['~deriveEntries'] ??= []).push(...extras)
			}
		}

		// what was written, before `derive` folded into `beforeHandle`
		hookOrigin.set(hook, _hook)

		if (hook.trace) this['~hasTrace'] = true

		this.#pushChainNode(hook, scope)

		return this
	}

	/**
	 * ### macro
	 * Declare a custom route property: applying it on a route or guard folds
	 * the definition's schema, lifecycle hooks, and `derive` result into that
	 * route
	 *
	 * ```ts
	 * new Elysia()
	 *     .macro({
	 *         auth: {
	 *             headers: t.Object({ authorization: t.String() }),
	 *             derive: ({ headers }) => ({ user: headers.authorization })
	 *         },
	 *         role: (role: 'admin' | 'user') => ({
	 *             beforeHandle() { ... }
	 *         })
	 *     })
	 *     .get('/', { auth: true, role: 'admin' }, ({ user }) => user)
	 * ```
	 */
	macro<const NewMacro, const Refs = {}>(
		macro: ObjectMacroDefs<
			NewMacro,
			MergeSchema<
				Volatile['schema'],
				MergeSchema<Ephemeral['schema'], Metadata['schema']>
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>,
			Singleton & {
				derive: Partial<Ephemeral['derive'] & Volatile['derive']>
			},
			Definitions,
			Metadata['macro'],
			Metadata['macroFn'],
			Refs
		>
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		{
			schema: Metadata['schema']
			schemas: Metadata['schemas']
			macro: Metadata['macro'] & Partial<MacroToProperty<NewMacro>>
			macroFn: Metadata['macroFn'] & NewMacro
			parser: Metadata['parser']
			response: Metadata['response']
		},
		Routes,
		Ephemeral,
		Volatile
	>

	macro(macro: Macro, definition?: unknown) {
		this.#assertMutable('macro')
		if (
			definition != null ||
			typeof macro === 'function' ||
			typeof macro === 'string'
		)
			throw new Error('[Elysia] use .macro({ name: definition })')

		const m = this.#ensureMacroTable() as any

		const baseline = this.macroBaseline

		for (const key in macro) {
			if (typeof macro[key] === 'object') {
				// Function macros produce schemas later, so check only objects here.
				if (macro[key]) {
					assertSchemaShape(
						macro[key] as Record<string, unknown>,
						`.macro(${key})`
					)
					assertNoResolve(
						macro[key] as Record<string, unknown>,
						`.macro(${key})`,
						'resolve' in macro ? macro : m
					)
				}

				macro[key] = hookToGuard(macro[key] as any) as any
			}

			if (this.hash !== undefined && !macroOrigin.has(macro[key] as any))
				macroOrigin.set(macro[key] as any, this.hash)

			if (
				baseline?.has(key) &&
				key in m &&
				(m as any)[key] !== macro[key]
			)
				throw new Error(
					`[Elysia] Macro "${key}" can be only define once`
				)
		}

		Object.assign(m, macro)

		invalidateMacroEpoch()

		return this as any
	}

	'~applyMacro'(
		input: Partial<AnyLocalHook>,
		toApply: Partial<AnyLocalHook> = input,
		iteration = 0,
		// seed: [fn, role, path below the seed, ...] its expansion installed
		seen = new Map<string | Partial<AnyLocalHook>, unknown[]>(),
		insertions = new Map<string, number>(),
		path: readonly string[] = topPath,
		// the seeds being expanded, with the length of their key path
		installs: [unknown[], number][] = []
	): Partial<AnyLocalHook> {
		if (iteration >= 16) return input
		const macro = this['~ext']?.macro

		if (!macro) return input

		const record = (
			fn: unknown,
			role: string,
			keys: readonly string[],
			seeds: [unknown[], number][]
		) => {
			if (typeof fn !== 'function') return

			let source = macroSource.get(input)
			if (!source) macroSource.set(input, (source = []))

			source.push(fn, role, keys)
			for (const [installed, depth] of seeds)
				installed.push(fn, role, keys.slice(depth))
		}

		for (const [key, value] of Object.entries(toApply)) {
			if (key in macro === false) continue

			const keys = pathOf(path, key)

			const isFunction: boolean = typeof macro[key] === 'function'
			const hook: Partial<AppHook & Macro> = isFunction
				? (macro[key] as (v: unknown) => Partial<AppHook & Macro>)(
						value
					)
				: (macro[key] as Partial<AppHook & Macro>)

			if (!hook || (!isFunction && value === false)) {
				delete (input as any)[key]
				continue
			}

			let seed: string | Partial<AnyLocalHook>
			if (isFunction) {
				const seedSource = hook.seed ?? value
				const seedType = typeof seedSource
				let seedKey: string
				if (seedSource === null || seedType !== 'object')
					seedKey = `${key}\0${seedType}\0${serializeMacroSeed('', seedSource)}`
				else
					seedKey =
						key +
						'\0object\0' +
						JSON.stringify(seedSource, serializeMacroSeed)

				seed = seedKey
			} else seed = hook

			const installed = seen.get(seed)
			if (installed) {
				// a copy: a macro that nests itself is among `installs`
				const repeated = installed.slice()
				for (let i = 0; i < repeated.length; i += 3) {
					let full = keys
					for (const below of repeated[i + 2] as string[])
						full = pathOf(full, below)
					record(
						repeated[i],
						repeated[i + 1] as string,
						full,
						installs
					)
				}

				continue
			}

			if (isFunction) {
				assertNoResolve(
					hook as Record<string, unknown>,
					`.macro(${key})`,
					macro
				)
				hookToGuard(hook)
			}
			const own: unknown[] = []
			seen.set(seed, own)
			const nested: [unknown[], number][] = [
				...installs,
				[own, keys.length]
			]

			for (const k in hook) {
				const v = (hook as any)[k]

				if (k === 'seed' || k === 'meta' || k === '$type') continue
				if (k === 'introspect') {
					if (v) (input['~introspect'] ??= []).push(v)

					delete input[key]
					continue
				}

				if (k === 'detail') {
					const base =
						clonePlainDeep(input.detail) ?? (nullObject() as any)

					guardNonPlainLeaves(base, v)

					input.detail = mergeDeep(
						base,
						v,
						undefined,
						undefined,
						true
					)

					delete input[key]
					continue
				}

				if (k in macro) {
					this['~applyMacro'](
						input,
						{ [k]: v },
						iteration + 1,
						seen,
						insertions,
						keys,
						nested
					)

					delete input[key]
					continue
				}

				if (k === 'schema' || schemaProperties.has(k)) {
					if (k === 'schema' || v != null)
						coalesceSchemas(
							((input as any).schemas ||= []),
							k === 'schema'
								? Array.isArray(v)
									? v
									: [v]
								: [{ [k]: v }]
						)

					delete input[key]
					continue
				}

				if (eventProperties.has(k) || k === 'derive') {
					const incoming = Array.isArray(v) ? v : [v]
					const existing =
						k in input
							? Array.isArray(input[k])
								? input[k]
								: [input[k]]
							: []
					// every occurrence runs (Elysia 1): two macros, or a macro and
					// the route, may share one function
					const at = insertions.get(k) ?? 0
					input[k] = existing.toSpliced(at, 0, ...incoming)
					insertions.set(k, at + incoming.length)
				} else if (k in input) {
					if (Array.isArray(input[k])) {
						for (const item of Array.isArray(v) ? v : [v])
							if (!input[k].includes(item)) input[k].unshift(item)
					} else if (input[k] !== v) input[k] = [v, input[k]]
				} else input[k] = Array.isArray(v) ? v.slice() : v

				for (const fn of [v].flat()) record(fn, k, keys, nested)
				delete input[key]
			}
		}

		return input
	}

	/**
	 * Merge a plugin instance
	 */
	use<const NewElysia extends AnyElysia>(
		instance: NewElysia
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Singleton['decorator'] &
				NewElysia['~Singleton']['decorator']
			store: Prettify<
				Singleton['store'] & NewElysia['~Singleton']['store']
			>
			derive: Singleton['derive'] & NewElysia['~Singleton']['derive']
		},
		{
			typebox: Definitions['typebox'] &
				NewElysia['~Definitions']['typebox']
			error: [
				...Definitions['error'],
				...NewElysia['~Definitions']['error']
			]
		},
		MergeMetadata<Metadata, NewElysia['~Metadata']>,
		BasePath extends ``
			? Routes &
					ResolveUsedRouteErrors<
						NewElysia['~Routes'],
						[
							...Definitions['error'],
							...Ephemeral['error'],
							...Volatile['error']
						],
						ParentResponse<Metadata, Ephemeral, Volatile>,
						ParentInput<Metadata, Ephemeral, Volatile>
					>
			: Routes &
					UsedRoutesUnder<
						BasePath,
						ResolveUsedRouteErrors<
							NewElysia['~Routes'],
							[
								...Definitions['error'],
								...Ephemeral['error'],
								...Volatile['error']
							],
							ParentResponse<Metadata, Ephemeral, Volatile>,
							ParentInput<Metadata, Ephemeral, Volatile>
						>
					>,
		Ephemeral,
		{
			derive: Volatile['derive'] & NewElysia['~Ephemeral']['derive']
			schema: Volatile['schema'] & NewElysia['~Ephemeral']['schema']
			schemas: Volatile['schemas'] & NewElysia['~Ephemeral']['schemas']
			response: UnionResponseStatus<
				Volatile['response'],
				NewElysia['~Ephemeral']['response']
			>
			error: [...Volatile['error'], ...NewElysia['~Ephemeral']['error']]
		}
	>

	/**
	 * Merge multiple plugin instances, or a factory returning them
	 *
	 * A factory taking no `app` has its array inferred by the instance
	 * overload above, as an array rather than a tuple, so its plugins are
	 * lost: return it `as const`
	 */
	use<
		const Instances extends AnyElysia[],
		const Param extends AnyElysia = this
	>(
		instances: Instances | ((app: Param) => readonly [...Instances])
	): MergeElysiaInstances<
		Instances,
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Ephemeral,
		Volatile,
		Routes
	>

	/**
	 * Inline functional plugin
	 *
	 * A factory that ignores `app` is assumed to return a new instance, used
	 * as a plugin the same way as `.use(instance)`. One returning the parent
	 * it captured is mistyped, types can't see instance identity. A factory
	 * declaring a parameter, even an optional one, is typed as returning `app`
	 */
	use<
		const NewElysia extends AnyElysia,
		const Param extends AnyElysia = this,
		// The factory itself, to tell whether it takes `app`
		const Factory = unknown
	>(
		plugin: Factory & ((app: Param) => NewElysia)
	): IgnoresApp<Factory> extends true
		? Elysia<
				BasePath,
				Scope,
				{
					decorator: Singleton['decorator'] &
						NewElysia['~Singleton']['decorator']
					store: Prettify<
						Singleton['store'] & NewElysia['~Singleton']['store']
					>
					derive: Singleton['derive'] &
						NewElysia['~Singleton']['derive']
				},
				{
					typebox: Definitions['typebox'] &
						NewElysia['~Definitions']['typebox']
					error: [
						...Definitions['error'],
						...NewElysia['~Definitions']['error']
					]
				},
				MergeMetadata<Metadata, NewElysia['~Metadata']>,
				BasePath extends ``
					? Routes &
							ResolveUsedRouteErrors<
								NewElysia['~Routes'],
								[
									...Definitions['error'],
									...Ephemeral['error'],
									...Volatile['error']
								],
								ParentResponse<Metadata, Ephemeral, Volatile>,
								ParentInput<Metadata, Ephemeral, Volatile>
							>
					: Routes &
							UsedRoutesUnder<
								BasePath,
								ResolveUsedRouteErrors<
									NewElysia['~Routes'],
									[
										...Definitions['error'],
										...Ephemeral['error'],
										...Volatile['error']
									],
									ParentResponse<
										Metadata,
										Ephemeral,
										Volatile
									>,
									ParentInput<Metadata, Ephemeral, Volatile>
								>
							>,
				Ephemeral,
				{
					derive: Volatile['derive'] &
						NewElysia['~Ephemeral']['derive']
					schema: Volatile['schema'] &
						NewElysia['~Ephemeral']['schema']
					schemas: Volatile['schemas'] &
						NewElysia['~Ephemeral']['schemas']
					response: UnionResponseStatus<
						Volatile['response'],
						NewElysia['~Ephemeral']['response']
					>
					error: [
						...Volatile['error'],
						...NewElysia['~Ephemeral']['error']
					]
				}
			>
		: Elysia<
				BasePath,
				Scope,
				{
					decorator: Singleton['decorator'] &
						NewElysia['~Singleton']['decorator']
					store: Prettify<
						Singleton['store'] & NewElysia['~Singleton']['store']
					>
					derive: Singleton['derive'] &
						NewElysia['~Singleton']['derive']
				},
				{
					typebox: Definitions['typebox'] &
						NewElysia['~Definitions']['typebox']
					error: [
						...Definitions['error'],
						...NewElysia['~Definitions']['error']
					]
				},
				MergeMetadata<Metadata, NewElysia['~Metadata']>,
				BasePath extends ``
					? Routes & NewElysia['~Routes']
					: Routes & CreateEden<BasePath, NewElysia['~Routes']>,
				{
					derive: Ephemeral['derive'] &
						NewElysia['~Ephemeral']['derive']
					schema: Ephemeral['schema'] &
						NewElysia['~Ephemeral']['schema']
					schemas: Ephemeral['schemas'] &
						NewElysia['~Ephemeral']['schemas']
					response: UnionResponseStatus<
						Ephemeral['response'],
						NewElysia['~Ephemeral']['response']
					>
					error: NewElysia['~Ephemeral']['error']
				},
				{
					derive: Volatile['derive'] &
						NewElysia['~Volatile']['derive']
					schema: Volatile['schema'] &
						NewElysia['~Volatile']['schema']
					schemas: Volatile['schemas'] &
						NewElysia['~Volatile']['schemas']
					response: UnionResponseStatus<
						Volatile['response'],
						NewElysia['~Volatile']['response']
					>
					error: NewElysia['~Volatile']['error']
				}
			>

	/**
	 * async plugin instance
	 *
	 * A factory that ignores `app` is assumed to resolve to a new instance,
	 * used as a plugin the same way. One resolving to the parent it captured
	 * is mistyped, types can't see instance identity. A factory declaring a
	 * parameter, even an optional one, is typed as returning `app`, see the
	 * async functional plugin below
	 */
	use<const NewElysia extends AnyElysia>(
		instance:
			| Promise<NewElysia | { default: NewElysia }>
			| ((
					app?: NotTheParent
			  ) => MaybePromise<NewElysia | { default: NewElysia }>)
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Singleton['decorator'] &
				NewElysia['~Singleton']['decorator']
			store: Prettify<
				Singleton['store'] & NewElysia['~Singleton']['store']
			>
			derive: Singleton['derive'] &
				Partial<NewElysia['~Singleton']['derive']>
		},
		{
			typebox: Definitions['typebox'] &
				NewElysia['~Definitions']['typebox']
			error: [
				...Definitions['error'],
				...NewElysia['~Definitions']['error']
			]
		},
		MergeMetadata<Metadata, NewElysia['~Metadata']>,
		BasePath extends ``
			? Routes &
					ResolveUsedRouteErrors<
						NewElysia['~Routes'],
						[
							...Definitions['error'],
							...Ephemeral['error'],
							...Volatile['error']
						],
						ParentResponse<Metadata, Ephemeral, Volatile>,
						ParentInput<Metadata, Ephemeral, Volatile>
					>
			: Routes &
					UsedRoutesUnder<
						BasePath,
						ResolveUsedRouteErrors<
							NewElysia['~Routes'],
							[
								...Definitions['error'],
								...Ephemeral['error'],
								...Volatile['error']
							],
							ParentResponse<Metadata, Ephemeral, Volatile>,
							ParentInput<Metadata, Ephemeral, Volatile>
						>
					>,
		Ephemeral,
		{
			derive: Volatile['derive'] &
				Partial<NewElysia['~Ephemeral']['derive']>
			schema: Volatile['schema'] & NewElysia['~Ephemeral']['schema']
			schemas: Volatile['schemas'] & NewElysia['~Ephemeral']['schemas']
			response: UnionResponseStatus<
				Volatile['response'],
				NewElysia['~Ephemeral']['response']
			>
			error: [...Volatile['error'], ...NewElysia['~Ephemeral']['error']]
		}
	>

	/**
	 * Async functional plugin
	 */
	use<
		const NewElysia extends AnyElysia,
		const Param extends AnyElysia = this
	>(
		plugin:
			| ((app: Param) => Promise<NewElysia>)
			| Promise<(app: Param) => MaybePromise<NewElysia>>
			| Promise<{ default: (app: Param) => MaybePromise<NewElysia> }>
	): Elysia<
		BasePath,
		Scope,
		{
			decorator: Singleton['decorator'] &
				NewElysia['~Singleton']['decorator']
			store: Prettify<
				Singleton['store'] & NewElysia['~Singleton']['store']
			>
			derive: Singleton['derive'] &
				Partial<NewElysia['~Singleton']['derive']>
		},
		{
			typebox: Definitions['typebox'] &
				NewElysia['~Definitions']['typebox']
			error: [
				...Definitions['error'],
				...NewElysia['~Definitions']['error']
			]
		},
		MergeMetadata<Metadata, NewElysia['~Metadata']>,
		BasePath extends ``
			? Routes & NewElysia['~Routes']
			: Routes & CreateEden<BasePath, NewElysia['~Routes']>,
		{
			derive: Ephemeral['derive'] &
				Partial<NewElysia['~Ephemeral']['derive']>
			schema: Ephemeral['schema'] & NewElysia['~Ephemeral']['schema']
			schemas: Ephemeral['schemas'] & NewElysia['~Ephemeral']['schemas']
			response: UnionResponseStatus<
				Ephemeral['response'],
				NewElysia['~Ephemeral']['response']
			>
			error: NewElysia['~Ephemeral']['error']
		},
		{
			derive: Volatile['derive'] &
				Partial<NewElysia['~Volatile']['derive']>
			schema: Volatile['schema'] & NewElysia['~Volatile']['schema']
			schemas: Volatile['schemas'] & NewElysia['~Volatile']['schemas']
			response: UnionResponseStatus<
				Volatile['response'],
				NewElysia['~Volatile']['response']
			>
			error: NewElysia['~Volatile']['error']
		}
	>

	/**
	 * Fallback for values the typed overloads cannot model
	 */
	use(
		app:
			| MaybePromise<
					| AnyElysia
					| AnyElysia[]
					| { default: unknown }
					| ((app: any) => unknown)
			  >
			| null
			| undefined
	): this

	use(app: any): any {
		if (!app) return this
		this.#assertTableMutable('use')

		if (typeof app === 'function') return this.#useFn(app)

		if (typeof app.then === 'function') return this.#useAsync(app)

		if (Array.isArray(app)) {
			for (const plugin of app) this.use(plugin)
			return this
		}

		if (typeof app === 'object' && app.default && !('~config' in app))
			return this.use(app.default)

		if (app === this) return this
		if (app.pending) return this.#useAsync(app.modules.then(() => app))

		this.#use(app)

		return this
	}

	// only a named plugin has an identity to look up
	has(plugin: AnyElysia) {
		return this.childrenHash?.has(plugin.hash!) ?? false
	}

	#macroEntries() {
		return new Map<string, unknown>(
			Object.entries(this['~ext']?.macro ?? nullObject())
		)
	}

	#useFn(app: (app: any) => unknown) {
		const prevBaseline = this.macroBaseline
		const baseline = new Set<string>()
		const existingMacro = this['~ext']?.macro

		if (existingMacro) for (const k in existingMacro) baseline.add(k)
		this.macroBaseline = baseline

		let wantSnapshot = false
		let settled = false
		let beforeMacro: Map<string, unknown> | undefined

		queueMicrotask(() => {
			if (wantSnapshot && !settled) {
				beforeMacro = this.#macroEntries()
				;(this.macroSnapshots ??= new Set()).add(beforeMacro)
			}
		})

		const result = app(this)
		this.macroBaseline = prevBaseline

		if (result && typeof (result as any).then === 'function') {
			wantSnapshot = true

			return this.#useAsync(
				Promise.resolve(result).then(
					(value) => {
						settled = true

						if (!beforeMacro) return value

						this.macroSnapshots?.delete(beforeMacro)

						const after = this['~ext']?.macro
						if (after)
							for (const [k, def] of Object.entries(after))
								if (beforeMacro.get(k) !== def)
									throw new Error(
										`Macro ${k} can only run in sync plugin`
									)

						return value
					},
					(err) => {
						settled = true
						if (beforeMacro)
							this.macroSnapshots?.delete(beforeMacro)
						throw err
					}
				)
			)
		}

		if (!result || result === this) return this

		return this.use(result as any)
	}

	#use(app: AnyElysia) {
		let addedByThisCall: Set<number> | undefined
		let below = false

		const config = app['~config']

		const name = config?.name
		if (name) {
			const hash = app.hash!
			const installed = this.childrenHash?.get(hash)
			if (installed) return

			if (installed === false) below = true
			else {
				// set before `#assertMacroUnique`, which rolls back what it added
				;(this.childrenHash ??= new Map()).set(hash, true)
				;(addedByThisCall ??= new Set()).add(hash)
			}
		}

		if (app.childrenHash && !app['~scopeChild']) {
			const childrenHash = (this.childrenHash ??= new Map())

			for (const h of app.childrenHash.keys()) {
				if (childrenHash.has(h)) continue

				childrenHash.set(h, false)
				;(addedByThisCall ??= new Set()).add(h)
			}
		}

		if (app['~ext']) this.#assertMacroUnique(app, addedByThisCall)
		if (below) this.childrenHash!.set(app.hash!, true)
		if (app['~hasTrace']) this['~hasTrace'] = true

		if (!below) {
			if (app.declaredRoutes === undefined && app['~routeTable']?.length)
				app.#materializeDeclaredRoutes()

			if (app.declaredRoutes?.length) {
				if (app['~hasWS']) this['~hasWS'] = true

				this.#emitChildRoutes(app, this['~hookChain'], name)
			}

			if (app['~scopeChildren']) {
				const children = (this['~scopeChildren'] ??= [])
				for (const child of app['~scopeChildren']) children.push(child)
			}
		}

		const hookChain = app['~hookChain']
		if (app['~ext']) this.#absorbExt(app, addedByThisCall, below)
		if (hookChain) this.#propagateHooks(app, hookChain)
	}

	/**
	 * Reject a second, unrelated definition of an already-registered macro.
	 * Split out of `#use` for the same reason as `#absorbExt`.
	 */
	#assertMacroUnique(
		app: AnyElysia,
		addedByThisCall: Set<number> | undefined
	) {
		const incomingMacro = app['~ext']?.macro as
			| Record<string, unknown>
			| undefined
		const existingMacro = this['~ext']?.macro as
			| Record<string, unknown>
			| undefined

		if (incomingMacro && existingMacro && !app['~scopeChild'])
			for (const macroName in incomingMacro) {
				if (!(macroName in existingMacro)) continue

				const existing = existingMacro[macroName]
				const incoming = incomingMacro[macroName]
				if (existing === incoming) continue

				const origin = macroOrigin.get(existing as any)
				if (
					origin !== undefined &&
					origin === macroOrigin.get(incoming as any)
				)
					continue

				if (addedByThisCall)
					for (const h of addedByThisCall)
						this.childrenHash!.delete(h)

				throw new Error(
					`[Elysia] Macro "${macroName}" can be only define once`
				)
			}
	}

	/**
	 * Merge the absorbed app's `~ext` container into this one.
	 *
	 * `#use` needed a frame wide enough for every local in this block + `#propagateHooks`
	 * JSC pays that width on *entry*, before a single field is read
	 *
	 * Keep the cold blocks in their own frames.
	 */
	#absorbExt(
		app: AnyElysia,
		addedByThisCall: Set<number> | undefined,
		// what this instance has already wins: only missing entries are added
		append?: boolean
	) {
		const source = app['~ext']!
		const { decorator, store, macro, hoc, setup, cleanup, capability } =
			source

		const ext: NonNullable<(typeof this)['~ext']> = (this['~ext'] ??=
			nullObject())

		if (app.scopeParent === this)
			for (const field of sharedTables)
				if (source[field])
					(ext as Record<string, unknown>)[field] ??= source[field]

		if (decorator && decorator !== ext.decorator) {
			if (ext.decorator)
				mergeDeep(
					ext.decorator,
					decorator,
					undefined,
					!append,
					false,
					undefined,
					{ map: undefined }
				)
			else ext.decorator = clonePlainDecorators(decorator)

			markStoredSingletons(ext.decorator, decorator)
		}

		if (store && store !== ext.store) {
			if (ext.store) mergeDeep(ext.store, store, undefined, !append)
			else ext.store = Object.assign(nullObject(), store)
		}
		// an older copy's table, or a group mapper writing the shared table in
		// place, can hand over an own `__proto__`
		if (ext.store) for (const key of dangerousKeys) delete ext.store[key]

		for (const field of ['headers', 'models', 'parser'] as const) {
			const table: any = source[field]
			const target: any = ext[field]

			if (table && table !== target)
				if (target && append) {
					for (const key in table)
						if (!(key in target)) target[key] = table[key]
				} else ext[field] = Object.assign(target ?? nullObject(), table)
		}

		if (macro) {
			// a plugin seen below adds only what this instance lacks, as a
			// scope child's plugin macros do
			const fill = app['~scopeChild'] || append
			const incoming =
				fill && !append
					? app.pluginMacros
					: new Map(Object.entries(macro))
			let changed = !fill

			if (changed || incoming?.size) {
				const target = this.#ensureMacroTable() as any

				for (const [name, def] of incoming!)
					if (!fill || !(name in target)) {
						target[name] = def
						changed = true

						if (this['~scopeChild'])
							(this.pluginMacros ??= new Map()).set(name, def)
					}
			}

			if (changed) invalidateMacroEpoch()
		}

		if (hoc) {
			const childrenHash = this.childrenHash
			const target = (ext.hoc ??= [])
			const origins = (ext.hocOrigin ??= [])

			let index = extCallbackIndexes.get(target) as HocIndex | undefined
			if (!index)
				extCallbackIndexes.set(target, (index = { i: 0, m: new Map() }))
			const m = index.m
			for (; index.i < target.length; index.i++)
				addHoc(m, target[index.i], origins[index.i], true)

			for (let i = 0; i < hoc.length; i++) {
				const fn = hoc[i]

				const registration = source.hocOrigin?.[i] ?? app.hash
				const origin =
					typeof registration === 'object'
						? (registration.origin ??= app.hash)
						: registration

				// that plugin is installed here already
				if (
					origin !== undefined &&
					childrenHash?.has(origin) &&
					!addedByThisCall?.has(origin)
				)
					continue

				// one plugin's wrap is installed once, two plugins' each
				if (!addHoc(m, fn, registration)) continue

				origins.push(registration)
				index.i = target.push(fn)
			}
		}
		if (setup) ext.setup = mergeExtCallbacks(ext.setup, setup)
		if (cleanup) ext.cleanup = mergeExtCallbacks(ext.cleanup, cleanup)

		if (capability) {
			const target = (ext.capability ??= nullObject())

			if (capability.trace)
				target.trace ??= { provider: capability.trace.provider }

			if (capability.ws) {
				const incomingOptions = capability.ws.options
				const existing = (target.ws ??= {
					provider: capability.ws.provider,
					options: undefined
				})

				if (incomingOptions?.length) {
					const options: WSOptionsEntry[] = (existing.options ??= [])
					const seen = new Set(options.map((e) => e.origin))

					for (const entry of incomingOptions)
						if (!seen.has(entry.origin)) {
							seen.add(entry.origin)
							options.push({
								depth: entry.depth + 1,
								value: entry.value,
								origin: entry.origin
							})
						}
				}
			}
		}
	}

	/**
	 * Republish the absorbed app's plugin/global hooks onto this instance's chain.
	 * Split out from #use, see #absorbExt
	 */
	#propagateHooks(app: AnyElysia, hookChain: ChainNode | undefined) {
		const nodes = useNodesBuffer
		nodes.length = 0
		let current: ChainNode | undefined = hookChain

		while (current) {
			nodes.push(current)
			current = (current as Extract<ChainNode, { added: unknown }>).parent
		}

		const scopeChild = app['~scopeChild']
		const requests = requestOrigins.get(this)
		let installing: Set<number> | undefined
		let keys = chainKeys.get(this)
		let admitted: number | undefined
		let admittedMore: Set<number> | undefined

		// one node per registration, in order, each keeping its plugin
		for (let i = nodes.length - 1; i >= 0; i--) {
			const node = nodes[i] as Extract<ChainNode, { added: unknown }>
			const scope = node.scope
			if (scope === 'plugin' ? node.propagated : scope !== 'global')
				continue

			// a callback's hooks cover only the routes it produced (Elysia 1
			// sandbox); `request` runs before routing, on the full chain
			let source = node.added
			if (scopeChild) {
				const request = (source as Partial<AppHook>).request
				if (!request) continue

				source = nullObject()
				;(source as Partial<AppHook>).request = request
			}

			// a key is only given to a registration with hooks
			if ((node.key === undefined || scopeChild) && hollow(source))
				continue

			// a registration without a named plugin takes the first one it
			// passes through (Elysia 1 `injectChecksum`)
			const origin = node.origin ?? app.hash
			let added = source
			const registration = node.registration ?? node
			let key = node.key
			let dup: true | undefined

			const held = key === undefined ? undefined : keys?.get(key)
			if (held) {
				// on this chain already: only its standalone schemas validate
				// again, unless it follows a new one of its plugin (a keyed
				// copy's `origin` is the plugin that named it): then it is
				// copied again, see above. Only the same registration is: a
				// same-name twin's order is not the plugin's (D1 variants), and
				// re-copying them is what made repeated variant uses quadratic.
				// Ceiling: per receiver and plugin instance, one copy per
				// registration per admitting `.use()`; a call admits only when
				// `.as()` exported a registration older than one already here
				if (
					scopeChild ||
					held !== registration ||
					(origin !== admitted && !admittedMore?.has(origin!))
				) {
					const schemas = (source as { schemas?: unknown }).schemas
					if (!schemas) continue

					added = nullObject()
					;(added as { schemas?: unknown }).schemas = schemas
					key = undefined
				} else dup = true
			} else if (key !== undefined && origin !== admitted)
				if (admitted === undefined) admitted = origin
				else (admittedMore ??= new Set()).add(origin!)

			// a named plugin's `request` hooks are installed once per app, by
			// the first `.use()` that brings any (a later one adds none)
			let dropRequest = false
			if (
				origin !== undefined &&
				hasHook((added as Partial<AppHook>).request)
			)
				if (requests?.has(origin) && !installing?.has(origin))
					dropRequest = true
				else (installing ??= new Set()).add(origin)

			if ('schema' in added || dropRequest) {
				if (added === source)
					added = Object.assign(nullObject(), source)
				delete (added as any).schema
				if (dropRequest) delete (added as any).request
			}

			if (added !== source && hollow(added)) continue

			// an unnamed plugin's registration is named by the first named
			// instance it reaches
			if (key === undefined && !held) key = this.#nameRegistration()

			// a lifted `request` is not the whole registration: a later
			// `.use()` still installs the rest
			if (key !== undefined && !dup && !scopeChild) {
				if (!keys) chainKeys.set(this, (keys = new Map()))
				keys.set(key, registration)
			}

			this.#pushChainNode(
				added,
				scope,
				registration,
				origin,
				scopeChild ? app : undefined,
				key,
				dup
			)
		}

		if (installing)
			if (requests) for (const origin of installing) requests.add(origin)
			else requestOrigins.set(this, installing)

		nodes.length = 0
	}

	#emitChildRoutes(
		app: AnyElysia,
		preChain: ChainNode | undefined,
		name: string | undefined
	) {
		const declared = app.declaredRoutes!
		const limit = declared.length

		const callback = app['~scopeChild'] ? app['~hookChain'] : undefined
		let lastChildChain: ChainNode | undefined
		let lastCombined: ChainNode | undefined
		let lastInner: ChainNode | undefined | null = null
		let lastCovered: ChainNode | undefined

		for (let i = 0; i < limit; i++) {
			const route = declared[i]
			const childChain = route[6]
			const cookieConfig = mergeCookieConfig(
				app['~config']?.cookie,
				routeCookieConfigs.get(app)?.[i]
			)
			let inheritedChain: ChainNode | undefined

			if (childChain === undefined) inheritedChain = preChain
			else if (preChain === undefined) inheritedChain = childChain
			else if (childChain === lastChildChain)
				inheritedChain = lastCombined
			else {
				lastChildChain = childChain
				inheritedChain = lastCombined = {
					combine: childChain,
					over: preChain,
					refs: childChain.refs || preChain.refs
				}
			}

			if (callback) {
				if (inheritedChain !== lastInner) {
					lastInner = inheritedChain
					lastCovered = {
						combine: inheritedChain,
						over: undefined,
						callback,
						inner: childChain,
						refs: !!(inheritedChain?.refs || callback.refs)
					}
				}

				inheritedChain = lastCovered
			}

			const prefix = this['~Prefix']
			const macroScope =
				route[7] ??
				(this['~scopeChild'] &&
				(route[3] as AnyElysia | undefined)?.['~scopeChild'] !== true
					? this
					: undefined)

			this.#registerRoute(
				inheritedChain === route[6] &&
					!prefix &&
					macroScope === route[7]
					? route
					: ([
							route[0],
							prefix ? joinPath(prefix, route[1]) : route[1],
							route[2],
							route[3],
							route[4],
							route[5],
							inheritedChain,
							macroScope
						] as unknown as InternalRoute),
				name,
				cookieConfig
			)
		}
	}

	get modules(): Promise<void> {
		const ready = this.ready

		if (!ready) {
			if (this._error !== undefined)
				return Promise.reject(this._error.error)
			return Promise.resolve()
		}

		return ready.then(() => {
			if (this._error !== undefined) throw this._error.error

			// module may register another async plugin (nested async) and extends the chain
			if (this.ready && this.ready !== ready) return this.modules
		})
	}

	get pending() {
		return this.#pending > 0
	}

	#useAsync(promise: Promise<any>): this {
		// `_error` is never cleared here: a plugin that failed earlier may have
		// been the auth gate, a later one must not reopen the app
		this.#pending++

		const base = this.ready ?? Promise.resolve()

		const resolved = base
			.then(() => promise)
			.then((value) => {
				const plugin = value

				const snapshots = this.macroSnapshots
				let before: Map<string, unknown> | undefined
				if (snapshots?.size) before = this.#macroEntries()

				if (plugin)
					try {
						this.use(plugin)
					} catch (err) {
						this._error ??= { error: err }
						console.error(err)
					}

				if (before) {
					const after = this['~ext']?.macro
					if (after)
						for (const [k, def] of Object.entries(after))
							if (before.get(k) !== def)
								for (const snap of snapshots!)
									if (
										snap.has(k) === before.has(k) &&
										snap.get(k) === before.get(k)
									)
										snap.set(k, def)
				}
			})
			.finally(() => {
				this.#pending--
			})

		const next: Promise<void> = resolved
			.then(
				() => {},
				(err) => {
					this._error ??= { error: err }
					console.error(err)
				}
			)
			.finally(() => {
				if (this.#pending > 0) return
				if (this.ready !== next) return

				this.ready = undefined
				this.compiled = undefined
				this.fetchFn = undefined
				this.#routerBuilt = false
				clearContextCache(this)

				// only an instance that served rebuilds: a plugin is merged by its
				// parent, built alone it lacks the parent's models and AOT manifest
				if (this['~map'])
					try {
						this.#buildRouter(false)
					} catch (error) {
						this._error ??= { error }
					}
			})

		this.ready = next

		return this
	}

	#add(
		method: string,
		path: string,
		hookOrFn: unknown,
		fn?: unknown,
		hasHook = fn !== undefined
	) {
		if (this['~Prefix']) path = joinPath(this['~Prefix'], path)
		else if (path && path.charCodeAt(0) !== 47) path = '/' + path

		if (
			typeof hookOrFn === 'function' &&
			isPlainObject(fn) &&
			!hasHookKeys(hookOrFn)
		) {
			let isHook = hasHookKeys(fn)
			const macro = this['~ext']?.macro
			if (!isHook && macro)
				for (const key in fn)
					if (key in macro) {
						isHook = true
						break
					}

			if (isHook)
				throw new Error(
					`[Elysia] .${method === '*' ? 'all' : method.toLowerCase()}('${path}', handler, hook) is a legacy order, use (path, hook, handler) instead`
				)
		}

		if (hasHook && hookOrFn) {
			assertSchemaShape(
				hookOrFn as Record<string, unknown>,
				`${method} ${path}`
			)
			assertNoResolve(
				hookOrFn as Record<string, unknown>,
				`${method} ${path}`,
				this['~ext']?.macro
			)
		}

		const handler = hasHook ? fn : hookOrFn
		const hook = hasHook
			? snapshotHookSchemas(
					hookOrFn as Partial<AnyLocalHook>,
					this.models
				)
			: undefined

		const appHook = this['~hookChain']

		const verb =
			this['~generation'] === undefined
				? 'route'
				: method === '*'
					? 'all'
					: method.toLowerCase()

		this.#assertMutable(verb in this ? verb : 'route')
		;(this.declaredRoutes ?? this.#materializeDeclaredRoutes()).push(
			(appHook
				? [method, path, handler, this, hook, appHook]
				: hook
					? [method, path, handler, this, hook]
					: [method, path, handler, this]) as unknown as InternalRoute
		)

		if (this.#routerBuilt || this.compiled !== undefined)
			this.#invalidateRouter()

		return this
	}

	#assertMutable(api: string) {
		mutationEpoch++

		if (this['~generation'] === undefined) return

		// `#on` passes the event key, name its public `on*` method if it has one
		const on = 'on' + api[0].toUpperCase() + api.slice(1)

		throw new Error(
			`[Elysia] .${on in this ? on : api}() called after the app was sealed by its first request, listen or compile`
		)
	}

	/**
	 * `#assertMutable` for the tables a group child shares with its parents:
	 * a child kept past its callback must not write into a sealed one
	 */
	#assertTableMutable(api: string) {
		for (
			let app: AnyElysia | undefined = this as AnyElysia;
			app;
			app = app.scopeParent
		)
			app.#assertMutable(api)
	}

	get #isCacheable() {
		return (
			this['~generation'] !== undefined &&
			this.#routerBuilt &&
			!inAotBuild()
		)
	}

	#cacheRoutes(generation: Generation) {
		if (
			this.cachedGeneration === generation &&
			this.cachedEpoch === mutationEpoch
		)
			return

		this.cachedGeneration = generation
		this.cachedEpoch = mutationEpoch
		this.cachedRoutes = undefined
		this.cachedHistory = undefined
	}

	#materializeDeclaredRoutes() {
		if (this.declaredRoutes !== undefined) return this.declaredRoutes

		const table = this['~routeTable']
		if (!table) return (this.declaredRoutes = [])

		const routes = new Array<InternalRoute>(table.length)
		for (let i = 0; i < table.length; i++) routes[i] = routeRow(table, i)

		return (this.declaredRoutes = routes)
	}

	#registerRoute(
		route: InternalRoute,
		source?: string,
		cookieConfig?: CookieConfig
	) {
		this.#assertMutable('route')

		const routes = this.declaredRoutes ?? this.#materializeDeclaredRoutes()
		const sequence = routes.length
		routes.push(route)

		if (source) (this.routeSources ??= [])[sequence] = source
		if (cookieConfig) {
			let configs = routeCookieConfigs.get(this)
			if (!configs) routeCookieConfigs.set(this, (configs = []))
			configs[sequence] = cookieConfig
		}

		if (this.#routerBuilt || this.compiled !== undefined)
			this.#invalidateRouter()
	}

	#invalidateRouter() {
		this.compiled = undefined
		this.jitColdRemaining = undefined
		this.jitTable = undefined
		this.jitRoute = undefined
		this.fetchFn = undefined
		this.#routerBuilt = false
	}

	model<const Name extends string, const Model extends AnySchema>(
		name: Name,
		model: Model
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		{
			typebox: Definitions['typebox'] & {
				[name in Name]: Model
			}
			error: Definitions['error']
		},
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	model<const Recorder extends Record<string, AnySchema>>(
		record: Recorder
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		{
			typebox: Definitions['typebox'] & Recorder
			error: Definitions['error']
		},
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	model<const NewType extends Record<string, AnySchema>>(
		mapper: (
			decorators: Definitions['typebox'] extends infer Models
				? {
						[Name in keyof Models]: Models[Name] extends TSchema
							? TRef<Name & string>
							: Models[Name]
					}
				: {}
		) => NewType
	): Elysia<
		BasePath,
		Scope,
		Singleton,
		{
			typebox: {
				[Name in keyof NewType]: NewType[Name] extends TRef<
					Name & string
				>
					? // @ts-ignore
						Definitions['typebox'][Name]
					: NewType[Name]
			}
			error: Definitions['error']
		},
		Metadata,
		Routes,
		Ephemeral,
		Volatile
	>

	model(
		name: string | Record<string, AnySchema> | Function,
		model?: AnySchema
	): AnyElysia {
		this.#assertTableMutable('model')
		const models = this.#table('models')

		switch (typeof name) {
			case 'object':
				for (const [key, value] of Object.entries(name))
					if (!(key in models)) models[key] = toModel(key, value)

				return this

			case 'function': {
				// a mapper may edit the table in place
				const before = Object.assign(nullObject(), models)
				const remapped = name(models) as Record<string, AnySchema>
				// The same table back stays the table a group child shares
				const next =
					remapped === models
						? models
						: (nullObject() as Record<string, AnySchema>)
				// an entry kept under its own name stays the table's clone
				for (const key in remapped)
					next[key] =
						remapped[key] === before[key]
							? before[key]
							: toModel(key, remapped[key])

				this.#ext.models = next

				return this
			}

			case 'string':
				models[name] = toModel(name, model!)

				return this
		}
	}

	/**
	 * Registered reusable models (via `.model()`), keyed by name.
	 */
	get models(): Definitions['typebox'] {
		return (this['~ext']?.models ??
			this.scopeParent?.models ??
			nullObject()) as Definitions['typebox']
	}

	Ref<const Key extends keyof Definitions['typebox'] & string>(key: Key) {
		return tRef(key)
	}

	/**
	 * ### get
	 * Register handler for path with method [GET]
	 *
	 * ---
	 * @example
	 * ```typescript
	 * import { Elysia, t } from 'elysia'
	 *
	 * new Elysia()
	 *     .get('/', () => 'hi')
	 *     .get('/hook', { query: t.Object({ name: t.String() }) }, () => 'hi')
	 * ```
	 */
	get<
		const Path extends string,
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string> &
			RouteHookCapture,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					Input,
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				undefined extends Input['params'] ? true : false
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const Handle extends {} extends MacroContext
			? InlineHandlerNonMacro<NoInfer<Schema>, NoInfer<Decorator>>
			: InlineHandler<
					NoInfer<Schema>,
					NoInfer<Decorator>,
					// @ts-ignore
					MacroContext
				>,
		UnknownKey extends PropertyKey = Exclude<
			keyof Input,
			HookObjectKey | keyof Metadata['macro']
		>
	>(
		path: Path,
		hook: LocalHook<
			Input,
			// @ts-ignore
			Schema & MacroContext,
			Decorator,
			Definitions['error'],
			keyof Metadata['parser']
		> &
			MacroOptionContext<Metadata['macroFn'], Schema, Decorator> &
			UnknownHookKey<UnknownKey> &
			// the headers schema's static, as the route computes it (cached)
			NoInfer<
				HeadersKeyCheck<
					Input,
					UnwrapSchema<Input['headers'], Definitions['typebox']>
				>
			>,
		fn: Handle
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		'get',
		Path,
		Schema,
		MacroContext,
		Handle,
		Input
	>
	get<
		const Path extends string,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					{},
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				true
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const Handle extends InlineHandlerNonMacro<
			NoInfer<Schema>,
			NoInfer<Decorator>
		>
	>(
		path: Path,
		fn: Handle & Metadata['macro']
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		'get',
		Path,
		Schema,
		{},
		Handle
	>
	get(path: string, hookOrFn: unknown, fn?: unknown): any {
		return this.#add('GET', path, hookOrFn, fn)
	}

	/**
	 * ### post
	 * Register handler for path with method [POST]
	 *
	 * ---
	 * @example
	 * ```typescript
	 * import { Elysia, t } from 'elysia'
	 *
	 * new Elysia()
	 *     .post('/', () => 'hi')
	 *     .post('/hook', { query: t.Object({ name: t.String() }) }, () => 'hi')
	 * ```
	 */
	post<
		const Path extends string,
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string> &
			RouteHookCapture,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					Input,
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				undefined extends Input['params'] ? true : false
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const Handle extends {} extends MacroContext
			? InlineHandlerNonMacro<NoInfer<Schema>, NoInfer<Decorator>>
			: InlineHandler<
					NoInfer<Schema>,
					NoInfer<Decorator>,
					// @ts-ignore
					MacroContext
				>,
		UnknownKey extends PropertyKey = Exclude<
			keyof Input,
			HookObjectKey | keyof Metadata['macro']
		>
	>(
		path: Path,
		hook: LocalHook<
			Input,
			// @ts-ignore
			Schema & MacroContext,
			Decorator,
			Definitions['error'],
			keyof Metadata['parser']
		> &
			MacroOptionContext<Metadata['macroFn'], Schema, Decorator> &
			UnknownHookKey<UnknownKey> &
			// the headers schema's static, as the route computes it (cached)
			NoInfer<
				HeadersKeyCheck<
					Input,
					UnwrapSchema<Input['headers'], Definitions['typebox']>
				>
			>,
		fn: Handle
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		'post',
		Path,
		Schema,
		MacroContext,
		Handle,
		Input
	>
	post<
		const Path extends string,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					{},
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				true
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const Handle extends InlineHandlerNonMacro<
			NoInfer<Schema>,
			NoInfer<Decorator>
		>
	>(
		path: Path,
		fn: Handle & Metadata['macro']
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		'post',
		Path,
		Schema,
		{},
		Handle
	>
	post(path: string, hookOrFn: unknown, fn?: unknown): any {
		return this.#add('POST', path, hookOrFn, fn)
	}

	/**
	 * ### put
	 * Register handler for path with method [PUT]
	 *
	 * ---
	 * @example
	 * ```typescript
	 * import { Elysia, t } from 'elysia'
	 *
	 * new Elysia()
	 *     .put('/', () => 'hi')
	 *     .put('/hook', { query: t.Object({ name: t.String() }) }, () => 'hi')
	 * ```
	 */
	put<
		const Path extends string,
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string> &
			RouteHookCapture,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					Input,
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				undefined extends Input['params'] ? true : false
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const Handle extends {} extends MacroContext
			? InlineHandlerNonMacro<NoInfer<Schema>, NoInfer<Decorator>>
			: InlineHandler<
					NoInfer<Schema>,
					NoInfer<Decorator>,
					// @ts-ignore
					MacroContext
				>,
		UnknownKey extends PropertyKey = Exclude<
			keyof Input,
			HookObjectKey | keyof Metadata['macro']
		>
	>(
		path: Path,
		hook: LocalHook<
			Input,
			// @ts-ignore
			Schema & MacroContext,
			Decorator,
			Definitions['error'],
			keyof Metadata['parser']
		> &
			MacroOptionContext<Metadata['macroFn'], Schema, Decorator> &
			UnknownHookKey<UnknownKey> &
			// the headers schema's static, as the route computes it (cached)
			NoInfer<
				HeadersKeyCheck<
					Input,
					UnwrapSchema<Input['headers'], Definitions['typebox']>
				>
			>,
		fn: Handle
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		'put',
		Path,
		Schema,
		MacroContext,
		Handle,
		Input
	>
	put<
		const Path extends string,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					{},
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				true
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const Handle extends InlineHandlerNonMacro<
			NoInfer<Schema>,
			NoInfer<Decorator>
		>
	>(
		path: Path,
		fn: Handle & Metadata['macro']
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		'put',
		Path,
		Schema,
		{},
		Handle
	>
	put(path: string, hookOrFn: unknown, fn?: unknown): any {
		return this.#add('PUT', path, hookOrFn, fn)
	}

	/**
	 * ### patch
	 * Register handler for path with method [PATCH]
	 *
	 * ---
	 * @example
	 * ```typescript
	 * import { Elysia, t } from 'elysia'
	 *
	 * new Elysia()
	 *     .patch('/', () => 'hi')
	 *     .patch('/hook', { query: t.Object({ name: t.String() }) }, () => 'hi')
	 * ```
	 */
	patch<
		const Path extends string,
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string> &
			RouteHookCapture,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					Input,
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				undefined extends Input['params'] ? true : false
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const Handle extends {} extends MacroContext
			? InlineHandlerNonMacro<NoInfer<Schema>, NoInfer<Decorator>>
			: InlineHandler<
					NoInfer<Schema>,
					NoInfer<Decorator>,
					// @ts-ignore
					MacroContext
				>,
		UnknownKey extends PropertyKey = Exclude<
			keyof Input,
			HookObjectKey | keyof Metadata['macro']
		>
	>(
		path: Path,
		hook: LocalHook<
			Input,
			// @ts-ignore
			Schema & MacroContext,
			Decorator,
			Definitions['error'],
			keyof Metadata['parser']
		> &
			MacroOptionContext<Metadata['macroFn'], Schema, Decorator> &
			UnknownHookKey<UnknownKey> &
			// the headers schema's static, as the route computes it (cached)
			NoInfer<
				HeadersKeyCheck<
					Input,
					UnwrapSchema<Input['headers'], Definitions['typebox']>
				>
			>,
		fn: Handle
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		'patch',
		Path,
		Schema,
		MacroContext,
		Handle,
		Input
	>
	patch<
		const Path extends string,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					{},
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				true
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const Handle extends InlineHandlerNonMacro<
			NoInfer<Schema>,
			NoInfer<Decorator>
		>
	>(
		path: Path,
		fn: Handle & Metadata['macro']
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		'patch',
		Path,
		Schema,
		{},
		Handle
	>
	patch(path: string, hookOrFn: unknown, fn?: unknown): any {
		return this.#add('PATCH', path, hookOrFn, fn)
	}

	/**
	 * ### delete
	 * Register handler for path with method [DELETE]
	 *
	 * ---
	 * @example
	 * ```typescript
	 * import { Elysia, t } from 'elysia'
	 *
	 * new Elysia()
	 *     .delete('/', () => 'hi')
	 *     .delete('/hook', { query: t.Object({ name: t.String() }) }, () => 'hi')
	 * ```
	 */
	delete<
		const Path extends string,
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string> &
			RouteHookCapture,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					Input,
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				undefined extends Input['params'] ? true : false
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const Handle extends {} extends MacroContext
			? InlineHandlerNonMacro<NoInfer<Schema>, NoInfer<Decorator>>
			: InlineHandler<
					NoInfer<Schema>,
					NoInfer<Decorator>,
					// @ts-ignore
					MacroContext
				>,
		UnknownKey extends PropertyKey = Exclude<
			keyof Input,
			HookObjectKey | keyof Metadata['macro']
		>
	>(
		path: Path,
		hook: LocalHook<
			Input,
			// @ts-ignore
			Schema & MacroContext,
			Decorator,
			Definitions['error'],
			keyof Metadata['parser']
		> &
			MacroOptionContext<Metadata['macroFn'], Schema, Decorator> &
			UnknownHookKey<UnknownKey> &
			// the headers schema's static, as the route computes it (cached)
			NoInfer<
				HeadersKeyCheck<
					Input,
					UnwrapSchema<Input['headers'], Definitions['typebox']>
				>
			>,
		fn: Handle
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		'delete',
		Path,
		Schema,
		MacroContext,
		Handle,
		Input
	>
	delete<
		const Path extends string,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					{},
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				true
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const Handle extends InlineHandlerNonMacro<
			NoInfer<Schema>,
			NoInfer<Decorator>
		>
	>(
		path: Path,
		fn: Handle & Metadata['macro']
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		'delete',
		Path,
		Schema,
		{},
		Handle
	>
	delete(path: string, hookOrFn: unknown, fn?: unknown): any {
		return this.#add('DELETE', path, hookOrFn, fn)
	}

	/**
	 * ### options
	 * Register handler for path with method [OPTIONS]
	 *
	 * ---
	 * @example
	 * ```typescript
	 * import { Elysia, t } from 'elysia'
	 *
	 * new Elysia()
	 *     .options('/', () => 'hi')
	 *     .options('/hook', { query: t.Object({ name: t.String() }) }, () => 'hi')
	 * ```
	 */
	options<
		const Path extends string,
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string> &
			RouteHookCapture,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					Input,
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				undefined extends Input['params'] ? true : false
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const Handle extends {} extends MacroContext
			? InlineHandlerNonMacro<NoInfer<Schema>, NoInfer<Decorator>>
			: InlineHandler<
					NoInfer<Schema>,
					NoInfer<Decorator>,
					// @ts-ignore
					MacroContext
				>,
		UnknownKey extends PropertyKey = Exclude<
			keyof Input,
			HookObjectKey | keyof Metadata['macro']
		>
	>(
		path: Path,
		hook: LocalHook<
			Input,
			// @ts-ignore
			Schema & MacroContext,
			Decorator,
			Definitions['error'],
			keyof Metadata['parser']
		> &
			MacroOptionContext<Metadata['macroFn'], Schema, Decorator> &
			UnknownHookKey<UnknownKey> &
			// the headers schema's static, as the route computes it (cached)
			NoInfer<
				HeadersKeyCheck<
					Input,
					UnwrapSchema<Input['headers'], Definitions['typebox']>
				>
			>,
		fn: Handle
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		'options',
		Path,
		Schema,
		MacroContext,
		Handle,
		Input
	>
	options<
		const Path extends string,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					{},
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				true
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const Handle extends InlineHandlerNonMacro<
			NoInfer<Schema>,
			NoInfer<Decorator>
		>
	>(
		path: Path,
		fn: Handle & Metadata['macro']
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		'options',
		Path,
		Schema,
		{},
		Handle
	>
	options(path: string, hookOrFn: unknown, fn?: unknown): any {
		return this.#add('OPTIONS', path, hookOrFn, fn)
	}

	/**
	 * ### query
	 * Register handler for path with method [QUERY]
	 *
	 * ---
	 * @example
	 * ```typescript
	 * import { Elysia, t } from 'elysia'
	 *
	 * new Elysia()
	 *     .query('/', () => 'hi')
	 *     .query('/hook', { query: t.Object({ name: t.String() }) }, () => 'hi')
	 * ```
	 */
	query<
		const Path extends string,
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string> &
			RouteHookCapture,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					Input,
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				undefined extends Input['params'] ? true : false
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const Handle extends {} extends MacroContext
			? InlineHandlerNonMacro<NoInfer<Schema>, NoInfer<Decorator>>
			: InlineHandler<
					NoInfer<Schema>,
					NoInfer<Decorator>,
					// @ts-ignore
					MacroContext
				>,
		UnknownKey extends PropertyKey = Exclude<
			keyof Input,
			HookObjectKey | keyof Metadata['macro']
		>
	>(
		path: Path,
		hook: LocalHook<
			Input,
			// @ts-ignore
			Schema & MacroContext,
			Decorator,
			Definitions['error'],
			keyof Metadata['parser']
		> &
			MacroOptionContext<Metadata['macroFn'], Schema, Decorator> &
			UnknownHookKey<UnknownKey> &
			// the headers schema's static, as the route computes it (cached)
			NoInfer<
				HeadersKeyCheck<
					Input,
					UnwrapSchema<Input['headers'], Definitions['typebox']>
				>
			>,
		fn: Handle
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		'query',
		Path,
		Schema,
		MacroContext,
		Handle,
		Input
	>
	query<
		const Path extends string,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					{},
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				true
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const Handle extends InlineHandlerNonMacro<
			NoInfer<Schema>,
			NoInfer<Decorator>
		>
	>(
		path: Path,
		fn: Handle & Metadata['macro']
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		'query',
		Path,
		Schema,
		{},
		Handle
	>
	query(path: string, hookOrFn: unknown, fn?: unknown): any {
		return this.#add('QUERY', path, hookOrFn, fn)
	}

	/**
	 * ### head
	 * Register handler for path with method [HEAD]
	 *
	 * ---
	 * @example
	 * ```typescript
	 * import { Elysia, t } from 'elysia'
	 *
	 * new Elysia()
	 *     .head('/', () => 'hi')
	 *     .head('/hook', { query: t.Object({ name: t.String() }) }, () => 'hi')
	 * ```
	 */
	head<
		const Path extends string,
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string> &
			RouteHookCapture,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					Input,
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				undefined extends Input['params'] ? true : false
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const Handle extends {} extends MacroContext
			? InlineHandlerNonMacro<NoInfer<Schema>, NoInfer<Decorator>>
			: InlineHandler<
					NoInfer<Schema>,
					NoInfer<Decorator>,
					// @ts-ignore
					MacroContext
				>,
		UnknownKey extends PropertyKey = Exclude<
			keyof Input,
			HookObjectKey | keyof Metadata['macro']
		>
	>(
		path: Path,
		hook: LocalHook<
			Input,
			// @ts-ignore
			Schema & MacroContext,
			Decorator,
			Definitions['error'],
			keyof Metadata['parser']
		> &
			MacroOptionContext<Metadata['macroFn'], Schema, Decorator> &
			UnknownHookKey<UnknownKey> &
			// the headers schema's static, as the route computes it (cached)
			NoInfer<
				HeadersKeyCheck<
					Input,
					UnwrapSchema<Input['headers'], Definitions['typebox']>
				>
			>,
		fn: Handle
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		'head',
		Path,
		Schema,
		MacroContext,
		Handle,
		Input
	>
	head<
		const Path extends string,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					{},
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				true
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const Handle extends InlineHandlerNonMacro<
			NoInfer<Schema>,
			NoInfer<Decorator>
		>
	>(
		path: Path,
		fn: Handle & Metadata['macro']
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		'head',
		Path,
		Schema,
		{},
		Handle
	>
	head(path: string, hookOrFn: unknown, fn?: unknown): any {
		return this.#add('HEAD', path, hookOrFn, fn)
	}

	/**
	 * ### route
	 * Register handler for path with custom method
	 *
	 * ---
	 * @example
	 * ```typescript
	 * import { Elysia, t } from 'elysia'
	 *
	 * new Elysia()
	 *     .route('Elysia', '/', 'hi')
	 * ```
	 */
	route<
		const Method extends HTTPMethod,
		const Path extends string,
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string> &
			RouteHookCapture,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					Input,
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				undefined extends Input['params'] ? true : false
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const Handle extends {} extends MacroContext
			? InlineHandlerNonMacro<NoInfer<Schema>, NoInfer<Decorator>>
			: InlineHandler<
					NoInfer<Schema>,
					NoInfer<Decorator>,
					// @ts-ignore
					MacroContext
				>,
		UnknownKey extends PropertyKey = Exclude<
			keyof Input,
			HookObjectKey | keyof Metadata['macro']
		>
	>(
		method: Method,
		path: Path,
		hook: LocalHook<
			Input,
			// @ts-ignore
			Schema & MacroContext,
			Decorator,
			Definitions['error'],
			keyof Metadata['parser']
		> &
			MacroOptionContext<Metadata['macroFn'], Schema, Decorator> &
			UnknownHookKey<UnknownKey> &
			// the headers schema's static, as the route computes it (cached)
			NoInfer<
				HeadersKeyCheck<
					Input,
					UnwrapSchema<Input['headers'], Definitions['typebox']>
				>
			>,
		fn: Handle
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		// the router uppercases the method: `.route('GET')` is `.get()`
		Lowercase<Method>,
		Path,
		Schema,
		MacroContext,
		Handle,
		Input
	>
	route<
		const Method extends HTTPMethod,
		const Path extends string,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					{},
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				true
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const Handle extends InlineHandlerNonMacro<
			NoInfer<Schema>,
			NoInfer<Decorator>
		>
	>(
		method: Method,
		path: Path,
		fn: Handle & Metadata['macro']
	): AddRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		// the router uppercases the method: `.route('GET')` is `.get()`
		Lowercase<Method>,
		Path,
		Schema,
		{},
		Handle
	>
	route(
		method: HTTPMethod,
		path: string,
		hookOrFn: unknown,
		fn?: unknown
	): any {
		return this.#add(
			typeof method === 'string' ? method.toUpperCase() : method,
			path,
			hookOrFn,
			fn
		)
	}

	all<
		const Path extends string,
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string>,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					Input,
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				undefined extends Input['params'] ? true : false
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const Handle extends {} extends MacroContext
			? InlineHandlerNonMacro<NoInfer<Schema>, NoInfer<Decorator>>
			: InlineHandler<
					NoInfer<Schema>,
					NoInfer<Decorator>,
					// @ts-ignore
					MacroContext
				>,
		UnknownKey extends PropertyKey = Exclude<
			keyof Input,
			HookObjectKey | keyof Metadata['macro']
		>
	>(
		path: Path,
		hook: LocalHook<
			Input,
			// @ts-ignore
			Schema & MacroContext,
			Decorator,
			Definitions['error'],
			keyof Metadata['parser']
		> &
			MacroOptionContext<Metadata['macroFn'], Schema, Decorator> &
			UnknownHookKey<UnknownKey> &
			// the headers schema's static, as the route computes it (cached)
			NoInfer<
				HeadersKeyCheck<
					Input,
					UnwrapSchema<Input['headers'], Definitions['typebox']>
				>
			>,
		fn: Handle
	): this
	all<
		const Path extends string,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					{},
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				true
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const Decorator extends Singleton & {
			derive: Ephemeral['derive'] & Volatile['derive']
		},
		const Handle extends InlineHandlerNonMacro<
			NoInfer<Schema>,
			NoInfer<Decorator>
		>
	>(path: Path, fn: Handle & Metadata['macro']): this
	all(path: string, hookOrFn: unknown, fn?: unknown): this {
		this.#add('*', path, hookOrFn, fn)

		return this
	}

	/**
	 * ### ws
	 * Register a WebSocket route as `(path, options)`, `(path, handler)`, or `(path, options, handler)`.
	 * Requires `.use(websocket())` from `elysia/websocket`.
	 */
	ws<
		const Path extends string,
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string>,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					Input,
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				undefined extends Input['params'] ? true : false
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const Handler extends WSMessageHandler<
			Schema & MacroContext,
			Singleton & {
				derive: Ephemeral['derive'] &
					Volatile['derive'] &
					// @ts-ignore
					MacroContext['derive']
			}
		>
	>(
		path: Path,
		handler: Handler
	): AddWSRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		Path,
		Schema,
		MacroContext,
		WSHandlerResponse<Handler>
	>
	ws<
		const Path extends string,
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string> &
			WSHookCapture,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					Input,
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				undefined extends Input['params'] ? true : false
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<Metadata['macroFn'], Input, Definitions['typebox']>
	>(
		path: Path,
		options: WSLocalHook<
			Input,
			Schema & MacroContext,
			Singleton & {
				derive: Ephemeral['derive'] &
					Volatile['derive'] &
					// @ts-ignore
					MacroContext['derive']
			}
		> &
			MacroOptionContext<
				Metadata['macroFn'],
				Schema,
				GuardHookSingleton<
					Singleton,
					Ephemeral,
					Volatile,
					{ derive: {} }
				>
			>
	): AddWSRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		Path,
		Schema,
		MacroContext,
		void,
		Input['error'],
		Input['beforeHandle']
	>
	ws<
		const Path extends string,
		const Input extends Metadata['macro'] &
			InputSchema<keyof Definitions['typebox'] & string> &
			WSHookCapture,
		const Schema extends IntersectIfObjectSchema<
			MergeSchema<
				UnwrapRoute<
					Input,
					Definitions['typebox'],
					JoinPath<BasePath, Path>
				>,
				MergeSchema<
					Volatile['schema'],
					MergeSchema<Ephemeral['schema'], Metadata['schema']>
				>,
				'',
				// route declares no params → path-derived, ambient may win
				undefined extends Input['params'] ? true : false
			>,
			MergeScopedSchemas<
				Metadata['schemas'],
				Ephemeral['schemas'],
				Volatile['schemas']
			>
		>,
		const MacroContext extends {} extends Metadata['macroFn']
			? {}
			: MacroToContext<
					Metadata['macroFn'],
					Input,
					Definitions['typebox']
				>,
		const Handler extends WSMessageHandler<
			Schema & MacroContext,
			Singleton & {
				derive: Ephemeral['derive'] &
					Volatile['derive'] &
					// @ts-ignore
					MacroContext['derive']
			}
		>
	>(
		path: Path,
		options: WSLocalHook<
			Input,
			Schema & MacroContext,
			Singleton & {
				derive: Ephemeral['derive'] &
					Volatile['derive'] &
					// @ts-ignore
					MacroContext['derive']
			}
		> &
			MacroOptionContext<
				Metadata['macroFn'],
				Schema,
				GuardHookSingleton<
					Singleton,
					Ephemeral,
					Volatile,
					{ derive: {} }
				>
			>,
		handler: Handler
	): AddWSRoute<
		BasePath,
		Scope,
		Singleton,
		Definitions,
		Metadata,
		Routes,
		Ephemeral,
		Volatile,
		Path,
		Schema,
		MacroContext,
		WSHandlerResponse<Handler>,
		Input['error'],
		Input['beforeHandle']
	>
	ws(path: string, optionsOrHandler: unknown, handler?: unknown): any {
		this['~hasWS'] = true

		let opts: any
		if (handler !== undefined) {
			// 3-arg form: (path, options, handler)
			opts = Object.assign(nullObject(), optionsOrHandler)
			if (opts.message != null && opts.message !== handler)
				throw new Error(
					"[Elysia] .ws(): cannot specify 'message' as both positional handler and options.message"
				)

			opts.message = handler
		} else if (typeof optionsOrHandler === 'function') {
			// 2-arg form: (path, handler)
			opts = nullObject()
			opts.message = optionsOrHandler
		} else
			// 2-arg form: (path, options)
			opts = optionsOrHandler

		this.#add('WS', path, opts, undefined, true)

		return this
	}

	mount(handle: (request: Request) => MaybePromise<Response>): this
	mount(
		path: string,
		handle: (request: Request) => MaybePromise<Response>
	): this

	mount(
		path: string | ((request: Request) => MaybePromise<Response>),
		handler?: (request: Request) => MaybePromise<Response>
	) {
		const options = {
			parse: 'none',
			detail: {
				hide: true
			}
		}

		if (typeof path === 'function') {
			handler = path
			path = ''
		}

		if (typeof handler !== 'function') throw new Error('Invalid handler')

		if (path === '' || path === '/') {
			this.all('/*', options as any, Elysia.#mountHandler(handler, 2))

			return this
		}

		const handle = handler

		const endsStar = path.endsWith('*') ? 1 : 0
		const wildcardSuffix = path.endsWith('/') ? '*' : '/*'

		this.all(path, options as any, Elysia.#mountHandler(handle, endsStar))
		this.all(
			path + wildcardSuffix,
			options as any,
			Elysia.#mountHandler(handle, wildcardSuffix.length + endsStar)
		)

		return this
	}

	static #mountHandler(
		handle: (request: Request) => MaybePromise<Response>,
		suffixLen: number
	) {
		const placeholder = (() => {
			throw new Error('[Elysia] unresolved mount handler')
		}) as Handler & { '~mount'?: unknown }

		placeholder['~mount'] = { handle, suffixLen }

		return placeholder as any
	}

	#initMap() {
		// monomorphic access is faster, so we ensure the shape of the map is consistent
		this['~map'] ??= {
			GET: undefined as any,
			POST: undefined as any,
			PUT: undefined as any,
			DELETE: undefined as any,
			PATCH: undefined as any,
			// Cache check, not uncommon
			HEAD: undefined as any,
			// CORS preflight, usual
			OPTIONS: undefined as any
		}
	}

	/**
	 * Force all route handlers to compile immediately (sets `precompile: true`
	 * on the config and triggers a fresh build of the fetch handler).
	 */
	compile() {
		this['~config'] ??= nullObject()
		this['~config']!.precompile = true
		this.#invalidateRouter()

		void this.fetch

		return this
	}

	/** @internal Run a route build under the cookie config of route `index` */
	['~withRouteCookie']<Args extends unknown[], Result>(
		index: number,
		build: (...args: Args) => Result,
		...args: Args
	): Result {
		const routeCookieConfig = routeCookieConfigs.get(this)?.[index]
		if (!routeCookieConfig) return build(...args)

		const config = this['~config']
		const generation = this['~generation']
		const generationConfig = generation?.['~config']
		const effectiveConfig = {
			...config,
			cookie: mergeCookieConfig(config?.cookie, routeCookieConfig)
		} as ElysiaConfig<BasePath, Scope>

		this['~config'] = effectiveConfig
		if (generation) (generation as any)['~config'] = effectiveConfig

		try {
			return build(...args)
		} finally {
			this['~config'] = config
			if (generation) (generation as any)['~config'] = generationConfig
		}
	}

	/** @internal */
	handler(
		index: number,
		immediate?: boolean,
		route?: InternalRoute,
		table?: RouteTable
	): CompiledHandler {
		if (this.compiled?.[index]) return this.compiled![index]

		const indexedTable =
			table ?? (this.#routerBuilt ? this['~routeTable'] : undefined)
		const compiled = (this.compiled ??= new Array(
			indexedTable?.length ?? this['~routes'].length
		))

		if (immediate ?? this['~config']?.precompile) {
			const row =
				route ??
				(indexedTable
					? routeRow(indexedTable, index)
					: this['~routes'][index])
			const routeFlags = indexedTable?.flags[index] ?? 0
			const exactDuplicate = (routeFlags & RouteFlag.ExactDuplicate) !== 0

			let handler: CompiledHandler
			try {
				handler = this['~withRouteCookie'](
					index,
					compileHandler,
					row,
					this,
					exactDuplicate && Compiled.hasProgram(this['~programId'])
				)
			} catch (error) {
				throw new Error(
					`[Elysia] Failed to compile route ${row[0]} ${row[1]}: ${(error as Error)?.message ?? error}`,
					{ cause: error }
				)
			}

			compiled![index] = handler
			if (indexedTable) this.#satisfyJit(indexedTable, index)

			return handler
		}

		const jitRoute =
			route ?? (indexedTable ? undefined : this['~routes'][index])

		if (indexedTable !== undefined) this.jitTable = indexedTable
		if (jitRoute !== undefined) (this.jitRoute ??= [])[index] = jitRoute

		return (context) => this['~dispatch'](index, context)
	}

	#releaseJit() {
		// build-time memos keyed by route functions the table still pins
		releaseAnalysisCaches()
		Compiled.release(this['~programId'])
		this.jitColdRemaining = undefined
		this.jitRoute = undefined
		this.jitTable = undefined
	}

	#satisfyJit(table: RouteTable, index: number) {
		if ((table.flags[index] & RouteFlag.ExactDuplicate) !== 0) return false

		if (this.jitColdRemaining === undefined) return false
		if ((table.flags[index] & RouteFlag.JITCold) === 0) return false

		table.flags[index] &= ~RouteFlag.JITCold
		if (--this.jitColdRemaining > 0) return false

		this.#releaseJit()
		return true
	}

	'~dispatch'(index: number, context: any) {
		if (this.compiled![index]) return this.compiled![index](context)

		const route = this.jitRoute?.[index]
		const table = this.jitTable ?? this['~routeTable']
		const materialized = route ?? routeRow(table!, index)
		const routeFlags = table?.flags[index] ?? 0
		const exactDuplicate = (routeFlags & RouteFlag.ExactDuplicate) !== 0

		let handler: CompiledHandler
		try {
			handler = this['~withRouteCookie'](
				index,
				compileHandler,
				materialized,
				this,
				exactDuplicate && Compiled.hasProgram(this['~programId'])
			)
		} catch (error) {
			const routeError = new Error(
				`[Elysia] Failed to compile route ${materialized[0]} ${materialized[1]}: ${(error as Error)?.message ?? error}`,
				{ cause: error }
			)
			const finalize = this['~finalizeError']
			if (finalize)
				return finalize(context as Context, routeError, undefined, true)

			throw routeError
		}

		this.compiled![index] = handler

		if (!exactDuplicate)
			this.#saveHandler(materialized[0], materialized[1], handler)

		const releasedNow = table ? this.#satisfyJit(table, index) : false

		if (!releasedNow && this.jitRoute) this.jitRoute[index] = undefined

		return handler(context)
	}

	#saveHandler(method: string, path: string, handler: CompiledHandler) {
		if (path.indexOf(':') !== -1 || path.indexOf('*') !== -1) return

		this.#initMap()

		const map = (this['~map']![method] ??= nullObject() as any)
		map[path] = handler
	}

	static #slotHasString(
		h: Record<string, unknown> | undefined,
		onRef?: (ref: string, slot: string) => void
	) {
		if (!h || typeof h !== 'object') return false

		for (const key in h) {
			if (!schemaProperties.has(key)) continue

			const v = h[key]
			if (typeof v === 'string') {
				if (!onRef) return true
				onRef(v, key)
			} else if (
				key === 'response' &&
				v &&
				typeof v === 'object' &&
				!isSingleSchema(v)
			)
				for (const status in v) {
					const r = (v as Record<string, unknown>)[status]
					if (typeof r !== 'string') continue
					if (!onRef) return true
					onRef(r, 'response ' + status)
				}
		}

		return false
	}

	static #hookHasString(
		h: Record<string, unknown> | undefined,
		onRef?: (ref: string, slot: string) => void
	) {
		if (Elysia.#slotHasString(h, onRef)) return true

		const schemas = (h as { schemas?: unknown } | undefined)?.schemas
		if (Array.isArray(schemas))
			for (let s = 0; s < schemas.length; s++)
				if (
					Elysia.#slotHasString(
						schemas[s] as Record<string, unknown> | undefined,
						onRef
					)
				)
					return true

		return false
	}

	// Mirror Validator.create: Standard Schema does not load TypeBox.
	static #slotHasTypeBox(
		value: unknown,
		models: Record<string, unknown> | undefined,
		allowStatusMap?: boolean
	): boolean {
		if (typeof value === 'string') value = models?.[value]
		if (!value || typeof value !== 'object') return false
		if ('~kind' in value || '~elyAcl' in value) return true
		if (!allowStatusMap || '~standard' in value) return false

		for (const status in value)
			if (
				Elysia.#slotHasTypeBox(
					(value as Record<string, unknown>)[status],
					models
				)
			)
				return true

		return false
	}

	static #hookHasTypeBox(
		h: Record<string, unknown> | undefined,
		models: Record<string, unknown> | undefined
	): boolean {
		if (!h || typeof h !== 'object') return false

		for (const key in h) {
			// Merged guards and macros store their schema slots here.
			if (key === 'schemas') {
				const schemas = h[key]
				if (Array.isArray(schemas))
					for (let s = 0; s < schemas.length; s++)
						if (Elysia.#hookHasTypeBox(schemas[s], models))
							return true

				continue
			}

			if (
				schemaProperties.has(key) &&
				Elysia.#slotHasTypeBox(h[key], models, key === 'response')
			)
				return true
		}

		return false
	}

	static #chainHasTypeBox(
		node: ChainNode | undefined,
		models: Record<string, unknown> | undefined,
		seen: Set<ChainNode>,
		// Resolve guard macros the same way as composeRouteHook.
		resolve: ((node: ChainNode) => Partial<AppHook> | undefined) | undefined
	): boolean {
		while (node) {
			if (seen.has(node)) return false
			seen.add(node)

			if ('added' in node) {
				if (
					Elysia.#hookHasTypeBox(
						(resolve ? resolve(node) : node.added) as Record<
							string,
							unknown
						>,
						models
					)
				)
					return true

				node = node.parent
			} else {
				if (
					Elysia.#chainHasTypeBox(node.combine, models, seen, resolve)
				)
					return true

				node = node.over
			}
		}

		return false
	}

	#assertRouteModelRefs(route: InternalRoute, method: string) {
		const models = this['~ext']?.models

		Elysia.#hookHasString(
			composeRouteHook(
				route[3] as AnyElysia,
				route[4] as any,
				route[5] as any,
				route[6] as any,
				this as any,
				route[7] as AnyElysia | undefined
			) as Record<string, unknown> | undefined,
			(ref, slot) => {
				if (!models || !(ref in models))
					throw new Error(
						`[Elysia] Unknown model reference "${ref}" for ${slot} on route ${method} ${route[1]}.`
					)
			}
		)
	}

	#routerBuilt = false
	#buildRouter(seal = false) {
		if (this.#routerBuilt) {
			if (seal && this['~generation'] === undefined)
				this.#publishGeneration()

			return
		}

		const compilerSession = beginCompilerSession(this)

		const previousMap = this['~map']
		const previousRouter = this['~router']
		const previousCompiled = this.compiled
		const previousJitTable = this.jitTable
		const previousJitRoute = this.jitRoute
		const previousHasDynamicWS = this['~hasDynamicWS']

		const previousGeneration = this['~generation']

		this['~map'] = undefined
		this['~router'] = undefined
		this.compiled = previousCompiled?.slice()
		this.jitColdRemaining = undefined
		this.jitTable = undefined
		this.jitRoute = undefined
		this['~hasDynamicWS'] = undefined
		this['~generation'] = undefined
		let buildSucceeded = false

		try {
			this.#buildRouterUnsafe()

			const nextMap = this['~map'] as typeof previousMap
			if (previousMap && nextMap !== previousMap) {
				Object.assign(previousMap, nextMap)
				this['~map'] = previousMap
			}

			const nextRouter = this['~router'] as typeof previousRouter
			if (previousRouter && nextRouter && nextRouter !== previousRouter) {
				Object.assign(previousRouter, nextRouter)
				this['~router'] = previousRouter
			}

			if (seal) this.#publishGeneration()
			this.#routerBuilt = true

			buildSucceeded = true
		} catch (error) {
			this['~map'] = previousMap
			this['~router'] = previousRouter
			this.compiled = previousCompiled
			this.jitColdRemaining = undefined
			this.jitTable = previousJitTable
			this.jitRoute = previousJitRoute
			this['~hasDynamicWS'] = previousHasDynamicWS
			this['~generation'] = previousGeneration

			throw error
		} finally {
			endCompilerSession(this, compilerSession, !buildSucceeded)
		}
	}

	#publishGeneration() {
		const table = this['~routeTable']
		this['~aotFingerprint'] ??= createAotFingerprint()
		this['~generation'] = {
			routeTable: table!,
			'~config': this['~config'],
			'~ext': this['~ext'],
			'~hookChain': this['~hookChain'],
			'~scopeChildren': this['~scopeChildren'],
			'~applyMacro': (this['~ext']?.macro
				? this['~applyMacro'].bind(this)
				: undefined) as AnyElysia['~applyMacro'],
			'~programId': this['~programId'],
			'~wsConfig': this['~wsConfig']
		}

		if (isProduction() && !Capture.isAotBuildEnv()) {
			if (this['~config']?.precompile) this.#releaseJit()
			else {
				const routeCount = table!.length
				const compiled = this.compiled
				let cold = 0

				for (let i = 0; i < routeCount; i++) {
					table!.flags[i] &= ~RouteFlag.JITCold
					const flags = table!.flags[i]
					// Bun serves an HTML bundle natively, it never reaches `~dispatch`
					if (
						(flags & (RouteFlag.WS | RouteFlag.ExactDuplicate)) !==
							0 ||
						compiled?.[i] !== undefined ||
						isHTMLBundle(table!.handler[i])
					)
						continue

					table!.flags[i] |= RouteFlag.JITCold
					cold++
				}

				if (cold === 0) this.#releaseJit()
				else this.jitColdRemaining = cold
			}

			// the resolved hooks stay: a cold route or `.routes` expanding a
			// macro again would get another hook than its compiled siblings
			clearFlattenChainMemo(this)
		}

		// readers rematerialize the rows from the route table; a macro or
		// scope-child app's table holds resolved hooks, not the declared ones
		if (
			!this['~ext']?.macro &&
			!this['~scopeChildren'] &&
			!Capture.isAotBuildEnv()
		) {
			this.declaredRoutes = undefined

			if (table && !this['~scopeChild']) {
				const { owner, inheritedChain, appHook, macroScope, length } =
					table

				for (let i = 0; i < length; i++)
					if (
						!owner[i]['~scopeChild'] &&
						!inheritedChain[i] &&
						!appHook[i] &&
						!macroScope?.has(i)
					)
						owner[i] = this as unknown as AnyElysia
			}
		}

		const ext = this['~ext']
		if (ext) {
			extCallbackIndexes.delete(ext.hoc!)
			extCallbackIndexes.delete(ext.setup!)
			extCallbackIndexes.delete(ext.cleanup!)
		}

		// What decorators and the store hold is shared, not a derive's to
		// dispose: mark the final tables, whatever was put in them since
		if (ext?.decorator) markPropertySingletons(ext.decorator)
		if (ext?.store) markPropertySingletons(ext.store)
	}

	#buildRouterUnsafe() {
		const precompile = this['~config']?.precompile

		this['~resolvedCapability']('trace')
		const wsCap = this['~resolvedCapability']('ws')

		let wsConfig: WSOptions | undefined

		this.#initMap()
		const methods = this['~map']!
		const table = (this['~routeTable'] = buildRouteTable(this['~routes']))
		const method = table.method
		const path = table.path
		const flags = table.flags
		const length = table.length

		const appChain = this['~hookChain']

		if (
			this['~ext']?.macro ||
			this['~scopeChildren'] ||
			(appChain !== undefined && appChain.refs)
		) {
			for (let i = 0; i < length; i++)
				this.#assertRouteModelRefs(routeRow(table, i), method[i])
		} else
			for (let i = 0; i < length; i++) {
				const macroScope = table.macroScope?.get(i) // route[7]
				const owner = table.owner[i] // route[3]

				const candidate = ((macroScope as AnyElysia) ??
					(owner as AnyElysia) ??
					this) as AnyElysia

				const localRoot = (candidate === (this as unknown as AnyElysia)
					? this
					: localMacroRoot(
							candidate,
							this as unknown as AnyElysia
						)) as unknown as { '~ext'?: { macro?: unknown } }

				if (
					localRoot['~ext']?.macro ||
					Elysia.#hookHasString(
						table.localHook[i] as Record<string, unknown>
					) ||
					// `refs` covers a node's whole ancestry, so no walk is needed
					(table.appHook[i] as ChainNode | undefined)?.refs ||
					(table.inheritedChain[i] as ChainNode | undefined)?.refs
				)
					this.#assertRouteModelRefs(routeRow(table, i), method[i])
			}

		let hasTypeBoxSchema = false
		if (length) {
			const models = this['~ext']?.models as
				| Record<string, unknown>
				| undefined

			const resolve = chainResolver(this as unknown as AnyElysia)
			// re-read: a function macro run by the model-ref scan may push hooks
			const rootChain = this['~hookChain']
			const seen = new Set<ChainNode>()

			const { localHook, appHook, inheritedChain, owner } = table

			for (let i = 0; i < table.length; i++)
				if (
					Elysia.#hookHasTypeBox(
						localHook[i] as Record<string, unknown>,
						models
					) ||
					Elysia.#chainHasTypeBox(
						appHook[i],
						models,
						seen,
						resolve
					) ||
					Elysia.#chainHasTypeBox(
						inheritedChain[i],
						models,
						seen,
						resolve
					) ||
					// The root chain applies only to routes owned by another instance.
					(owner[i] !== (this as unknown as AnyElysia) &&
						Elysia.#chainHasTypeBox(
							rootChain,
							models,
							seen,
							resolve
						))
				) {
					hasTypeBoxSchema = true
					break
				}
		}

		let markDuplicates = false
		let eager = false

		if (length) {
			const programId = this['~programId']

			// keyed as the AOT build keys each manifest (`manifestKey`)
			Compiled.claim(
				programId,
				(this['~aotFingerprint'] = createAotFingerprint()),
				this['~config']?.name || ''
			)

			markDuplicates =
				Compiled.hasProgram(programId) ||
				(precompile !== true &&
					isProduction() &&
					!Capture.isAotBuildEnv())

			if (hasTypeBoxSchema)
				try {
					warmTypebox()
				} catch {
					if (!isBridgeLive() && !Compiled.hasProgram(programId))
						eager = markDuplicates = true
				}
		}

		const isLoose = this['~config']?.strictPath !== true
		const collectExplicit = isLoose && table.hasLoose

		let explicitPaths: Map<string, Map<string, number>> | undefined
		if (markDuplicates || collectExplicit) {
			const seen = new Map<string, Map<string, number>>()
			if (collectExplicit) explicitPaths = seen

			for (let i = 0; i < length; i++) {
				const m = method[i]
				const p = path[i]

				let paths = seen.get(m)
				if (!paths) seen.set(m, (paths = new Map()))

				if (markDuplicates && (flags[i] & RouteFlag.WS) === 0) {
					const displaced = paths.get(p)
					if (displaced !== undefined && displaced >= 0)
						flags[displaced] |= RouteFlag.ExactDuplicate

					paths.set(p, i)
				} else paths.set(p, -1)

				if (collectExplicit && (flags[i] & RouteFlag.Encode) !== 0) {
					const encoded = encodeURI(p)
					if (encoded !== p && !paths.has(encoded))
						paths.set(encoded, -1)
				}
			}
		}

		for (let i = 0; i < length; i++) {
			const routeMethod = method[i]
			const routePath = path[i]
			const routeFlags = flags[i]

			if ((routeFlags & RouteFlag.WS) !== 0) {
				const ws = this['~withRouteCookie'](i, () =>
					wsCap!.provider.buildWSRoute(routeRow(table, i), this)
				)
				const handler = ws[0] as unknown as CompiledHandler
				const options = ws[1]

				if (wsConfig === undefined && wsCap!.options)
					wsConfig = wsCap!.options

				const wsNeedsEncode = (routeFlags & RouteFlag.Encode) !== 0

				if ((routeFlags & RouteFlag.Dynamic) !== 0) {
					const wsRouter = (this['~router'] ??= new Memoirist({
						loosePath: isLoose
					}))

					// Memoirist owns the loose lane for dynamic paths
					const wsPaths = expandPaths(
						routePath,
						wsNeedsEncode,
						false,
						undefined
					)

					for (let v = 0; v < wsPaths.length; v++)
						wsRouter.add('WS', wsPaths[v], handler)

					this['~hasDynamicWS'] = true
				} else {
					const wsMap = (this['~map']!['WS'] ??= nullObject() as any)
					const wsPaths = expandPaths(
						routePath,
						wsNeedsEncode,
						isLoose,
						isLoose ? explicitPaths?.get('WS') : undefined
					)

					for (let v = 0; v < wsPaths.length; v++)
						wsMap[wsPaths[v]] = handler
				}

				if (options && isNotEmpty(options)) {
					wsConfig ??= nullObject() as WSOptions
					wsCap!.provider.accumulateOptions(
						wsConfig,
						options as WSOptions
					)
				}

				continue
			}

			// `~dispatch` compiles lazy route on first hit so
			// displaced duplicate is never hit
			const lazy =
				(eager
					? (routeFlags & RouteFlag.ExactDuplicate) !== 0
					: !precompile) && !this.compiled?.[i]
			if (lazy) {
				this.compiled ??= new Array(length)
				this.jitTable = table
			}

			const isDynamic = (routeFlags & RouteFlag.Dynamic) !== 0
			const needsEncode = (routeFlags & RouteFlag.Encode) !== 0
			const registerLoose =
				isLoose && canRegisterLoose(routePath, isDynamic)

			if (!isDynamic && !needsEncode && !registerLoose) {
				const map = (methods[routeMethod] ??= nullObject() as any)

				map[routePath] = lazy
					? ~i
					: this.handler(i, true, undefined, table)

				continue
			}

			const paths = expandPaths(
				routePath,
				needsEncode,
				registerLoose,
				registerLoose ? explicitPaths?.get(routeMethod) : undefined
			)

			if (isDynamic) {
				if (isHTMLBundle(table.handler[i])) continue

				const router = (this['~router'] ??= new Memoirist({
					loosePath: isLoose
				}))

				const store = lazy ? i : this.handler(i, true, undefined, table)

				for (let p = 0; p < paths.length; p++)
					router.add(routeMethod, paths[p], store)
			} else {
				const map = (methods[routeMethod] ??= nullObject() as any)

				const handler = lazy
					? ~i
					: this.handler(i, true, undefined, table)

				for (let p = 0; p < paths.length; p++) map[paths[p]] = handler
			}
		}

		this['~wsConfig'] = wsConfig
	}

	private fetchFn?: (request: Request) => MaybePromise<Response>
	get fetch(): (request: Request) => MaybePromise<Response> {
		// a rejected async plugin may have been the auth gate: fail closed
		// like listen(), before the cache a later handle() may have filled
		if (this._error !== undefined && !this.ready) {
			const { error } = this._error

			return () => internalServerErrorResponse(error)
		}

		if (this.fetchFn) return this.fetchFn

		if (this.ready)
			return (request: Request, ...rest: any[]) => {
				const run = () =>
					(this.fetch as ReturnType<typeof applyHoc>)(
						request,
						...rest
					)

				return this.ready ? this.modules.then(run, run) : run()
			}

		return this.#buildFetch()
	}

	#buildFetch() {
		this.#buildRouter(!this.#pending)

		if (this.ready) return applyHoc(this, createFetchHandler(this))

		return (this.fetchFn ??= applyHoc(this, createFetchHandler(this)))
	}

	private _handle?: (
		url: string | Request,
		options?: RequestInit
	) => Promise<Response>

	get handle(): (
		url: string | Request,
		options?: RequestInit
	) => Promise<Response> {
		return (this._handle ??= async (
			requestOrUrl: Request | string,
			options?: RequestInit
		) =>
			(this.fetchFn ?? this.#buildFetch())(
				typeof requestOrUrl === 'string'
					? new Request(
							requestOrUrl.charCodeAt(0) === 47
								? `http://e.ly${requestOrUrl}`
								: requestOrUrl,
							options
						)
					: (requestOrUrl as Request)
			))
	}

	listen(
		options: string | number | Partial<Serve>,
		callback?: ListenCallback
	) {
		const listen = (
			this['~config']?.adapter ?? (isBun ? BunAdapter : undefined)
		)?.listen

		if (!listen)
			throw new Error(
				'[Elysia] listen() requires an adapter on this runtime, see https://elysiajs.com/integrations/node'
			)

		if (!Capture.isAotBuildEnv()) listen(this, options, callback)

		return this
	}

	/**
	 * Add a higher order function over Elysia.fetch
	 *
	 * @example
	 * ```ts
	 * const ctx = new AsyncLocalStorage<{ counter: number }>()
	 *
	 * new Elysia()
	 *	.wrap(
	 *		(fetch) => (request, ...rest) =>
	 *			ctx.run({ counter: 0 }, () => fetch(request, ...rest))
	 *	)
	 *	.get('/', () => ctx.getStore())
	 * ```
	 *
	 * @param context called with the context created when a request arrives,
	 * once it is constructed and before any hook runs; a throw is logged
	 */
	wrap<
		T extends (...params: any) => MaybePromise<Response> = (
			request: Request,
			...rest: any[]
		) => MaybePromise<Response>
	>(callback: WrapFn<T>, context?: (context: Context) => unknown): this {
		this.#assertMutable('wrap')
		if (!isProduction() && this.fetchFn && !this.#pending)
			console.warn(
				'[Elysia] .wrap() was called after the fetch handler was built'
			)

		const ext = this.#ext
		;(ext.hoc ??= []).push(callback)
		;(ext.hocOrigin ??= []).push(
			context
				? { origin: this.hash, wrap: callback, context }
				: (this.hash ?? {})
		)

		return this
	}

	/**
	 * ### onStop | Life cycle event
	 * Called after server stop serving request
	 *
	 * ---
	 * @example
	 * ```typescript
	 * new Elysia()
	 *     .onStop((app) => {
	 *         closeDatabase()
	 *     })
	 * ```
	 */
	onStop(handler: MaybeArray<GracefulHandler<this>>): this {
		if (
			this['~ext']?.cleanupEpoch?.(
				handler as GracefulHandler<any> | GracefulHandler<any>[]
			)
		)
			return this

		this.#assertMutable('onStop')
		const arr = (this.#ext.cleanup ??= [])
		arr.push(...([] as GracefulHandler<any>[]).concat(handler))

		return this
	}

	/**
	 * Stop the underlying server (if any), then run every `onStop` handler
	 *
	 * Awaiting `stop()` from inside an `onStart`, `onStop` or WebSocket lifecycle
	 * callback is only supported while that callback is still synchronous
	 *
	 * @param closeActiveConnections Pass `true` to terminate active
	 *   transports. Omit (or pass `false`) to drain safely.
	 */
	stop(closeActiveConnections?: boolean) {
		const stop = this['~ext']?.stop
		if (stop) return stop(closeActiveConnections)

		const server = this.server
		if (!server) return

		let result: unknown
		const errors: unknown[] = []
		try {
			result = (server as any).stop?.(closeActiveConnections)
		} catch (error) {
			errors.push(error)
		} finally {
			this.server = undefined
		}

		const handlers = this['~ext']?.cleanup
		if (!errors.length && !handlers?.length)
			return result &&
				typeof (result as Promise<void>).then === 'function'
				? (result as Promise<void>)
				: undefined

		return (async () => {
			try {
				await result
			} catch (error) {
				errors.push(error)
			}

			if (handlers)
				for (let i = 0; i < handlers.length; i++)
					try {
						await handlers[i](this)
					} catch (error) {
						errors.push(error)
					}

			throwLifecycleErrors(errors)
		})()
	}
}
