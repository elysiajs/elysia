import type { ElysiaAdapter } from '..'
import { WebStandardAdapter } from '../web-standard'

import { buildNativeStaticResponse } from '../../compile/handler'
import { buildRouteTable, routeRow, RouteFlag } from '../../route-table'
import {
	flattenChain,
	frozenRootOf,
	getLoosePath,
	isEmpty,
	isHTMLBundle,
	isSocketQuiet,
	isThenable,
	list,
	nullObject,
	resolvedWsOf,
	throwLifecycleErrors
} from '../../utils'
import { dangerousKeys, origin } from '../../constants'
import { createNativeLane } from '../../handler/fetch'
import { isProduction } from '../../universal/is-production'
import { preloadTypebox } from '../../type/bridge'

import type { AnyElysia } from '../../base'
import type { BunHTMLBundlelike, GracefulHandler } from '../../types'
import type { WebSocketHandler, WSCapability, WSOptions } from '../../ws/types'

const SKIP_PROMOTION = '[Elysia] Native static promotion was skipped:'

type LifecycleStop = (
	closeActiveConnections?: boolean,
	failure?: { error: unknown }
) => Promise<void>

interface LifecycleEpoch {
	setup: boolean
	/**
	 * True for the synchronous span of a lifecycle callback - see `runLifecycle`
	 */
	invoking: boolean
}

interface LifecycleSocket {
	data: {
		inflight?: number
		opening?: Promise<void>
		settling?: number
		'~lifecycleRun'?: unknown
	}
	readyState: number
	getBufferedAmount(): number
	close(code: number, reason: string): void
	terminate(): void
}

// How long a graceful stop waits for WebSocket clients to read what is queued
const WS_DRAIN_MS = 5000

interface WSLifecycle {
	closing: boolean
	/**
	 * A force request raised while a stop attempt is already in flight gives up
	 * on user lifecycle promises that may never settle
	 */
	abandon?: boolean
	sockets: Set<LifecycleSocket>
	run<T, Args extends unknown[]>(
		callback: (...args: Args) => T,
		...args: Args
	): T
}

// `listen({ websocket })` wins over what a plugin or a route sets, as in 1.x
function wsOptionsOf(
	websocket: Partial<WebSocketHandler<any>> | undefined
): WSOptions | undefined {
	if (!websocket) return

	const { open, close, message, drain, ping, pong, ...options } = websocket

	return options
}

// only methods every `elysia/websocket` copy has, so an older provider still listens
function createWSListenSession(
	bound: WSOptions | undefined,
	listenOptions: WSOptions | undefined
) {
	let lifecycle: WSLifecycle | undefined
	if (bound) bound = { ...bound, ...listenOptions }

	return {
		initial: bound ? { ...bound, message() {} } : undefined,
		get closing() {
			return lifecycle?.closing === true
		},
		build(
			provider: WSCapability,
			config: WSOptions | undefined,
			run: WSLifecycle['run']
		) {
			if (listenOptions) config = { ...config, ...listenOptions }

			const handler = provider.buildGlobalWSHandler()
			const setter = Object.getOwnPropertyDescriptor(
				handler,
				'~lifecycle'
			)?.set
			if (setter) {
				lifecycle = { closing: false, sockets: new Set(), run }
				setter.call(handler, lifecycle)
			}

			return {
				websocket: config ? Object.assign(handler, config) : handler,
				drifted: !!bound && !Bun.deepEquals(bound, config ?? {})
			}
		},
		async settle(errors: unknown[]) {
			if (!lifecycle) return true

			lifecycle.closing = true
			let failed = false
			const drainUntil = performance.now() + WS_DRAIN_MS
			do {
				for (const socket of lifecycle.sockets)
					if (socket.readyState < 3)
						try {
							if (socket.readyState !== 1) socket.terminate()
							// a close drops what is queued if the process exits
							else if (
								lifecycle.abandon ||
								!socket.getBufferedAmount() ||
								performance.now() > drainUntil
							)
								// tells the client that the server goes away
								socket.close(1001, 'Server closed')
						} catch (error) {
							errors.push(error)
							failed = true
						}

				if (failed) return false
				await Bun.sleep(1)

				const abandon = lifecycle.abandon === true
				for (const socket of lifecycle.sockets)
					if (abandon || isSocketQuiet(socket)) {
						delete socket.data['~lifecycleRun']
						lifecycle.sockets.delete(socket)
					}
			} while (lifecycle.sockets.size)

			return true
		},
		abandon() {
			if (lifecycle) lifecycle.abandon = true
		}
	}
}

function runLifecycle<T, Args extends unknown[]>(
	epoch: LifecycleEpoch,
	callback: (...args: Args) => T,
	...args: Args
) {
	const invoking = epoch.invoking
	epoch.invoking = true

	try {
		return callback(...args)
	} finally {
		epoch.invoking = invoking
	}
}

const unavailableFetch = () =>
	new Response(null, {
		headers: { connection: 'close' },
		status: 503
	})

function releaseLifecycle(
	app: AnyElysia,
	ext: NonNullable<AnyElysia['~ext']>,
	createdExt: boolean
) {
	delete ext.stop
	delete ext.cleanupEpoch
	if (createdExt && app['~ext'] === ext && isEmpty(ext))
		app['~ext'] = undefined
}

/**
 * ! This may looks like it would cause race condition, but it is not
 * Bun is single-threaded and synchronous, so the `finally` block will
 * always run before the next request comes in
 * @see ../origin.ts
 *
 * `finally` runs on the synchronous return of `fetch` (the returned promise is
 * not awaited), so the slot is live only for the handler's synchronous prologue
 */
const withOrigin =
	(fetch: (request: Request, server: unknown) => unknown) =>
	(request: Request, server: unknown) => {
		origin.request = request
		try {
			return fetch(request, server)
		} finally {
			origin.request = undefined
		}
	}

const isNativeStaticMethod = (m: string) =>
	/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/.test(m)

export { isHTMLBundle }

type NativeRoutes = Record<string, Record<string, unknown>>

// `/a/:id?` answers `/a` and `/a/:id`; Bun has no optional segment
function expandOptional(path: string): string[] {
	const at = path.indexOf('?')
	if (at < 0) return [path]

	const rest = path.slice(at + 1)

	return [
		...expandOptional(path.slice(0, path.lastIndexOf('/', at)) + rest),
		...expandOptional(path.slice(0, at) + rest)
	].map((v) => v || '/')
}

function isNativePath(path: string) {
	const names = new Set<string>()
	const segs = path.split('/')

	for (let i = 0; i < segs.length; i++) {
		const s = segs[i]!

		if (s.includes('*')) {
			if (s !== '*' || i !== segs.length - 1) return false
		} else if (s.includes(':')) {
			if (!/^:[A-Za-z_$][\w$]*$/.test(s) || names.has(s)) return false
			names.add(s)
		}
	}

	return true
}

const paramNames = (path: string) =>
	path
		.split('/')
		.filter((s) => s[0] === ':')
		.map((s) => s.slice(1))

const shapeOf = (path: string) => path.replace(/:[^/]+/g, ':')

// Bun scans siblings one by one: past this many the JS router is faster
const MAX_CHILDREN = 64

function isWide(routes: NativeRoutes) {
	const children = new Map<string, Set<string>>()

	for (const path in routes) {
		let at = 0
		while (at !== -1) {
			const parent = path.slice(0, at)
			const next = path.indexOf('/', at + 1)
			const child = path.slice(at, next === -1 ? undefined : next)

			let seen = children.get(parent)
			if (!seen) children.set(parent, (seen = new Set()))
			if (seen.add(child).size > MAX_CHILDREN) return true

			at = next
		}
	}

	return false
}

const isPlainPath = (path: string) =>
	path.split('/').length <= 100 &&
	/^(?:\/(?!\.\.?(?:\/|$))[\w\-.~!$&'()+,;=@:]*)+$/.test(path)

const isNativeParamPath = (path: string) =>
	isPlainPath(path) &&
	isNativePath(path) &&
	!paramNames(path).some((name) => dangerousKeys.has(name))

/**
 * Routes Bun serves natively: HTML bundles, promoted static Responses (only
 * with `promote`), function routes (only with `functions`), and with a
 * `handoff` the `:param` / `*` bundles plus a hand-off entry for every other
 * route of their method
 */
export function collectNativeRoutes(
	app: AnyElysia,
	handoff?: (request: Request, server: unknown) => unknown,
	promote?: boolean,
	functions?: 'all' | 'static'
): NativeRoutes | undefined {
	// `~routeTable` outlives #invalidateRouter: trust it only right after a
	// build (`promote` callers read `app.fetch` first), else a sealed one
	let table =
		app['~generation']?.routeTable ??
		(promote ? app['~routeTable'] : undefined)

	if (!table) {
		// before the first build: bundles only, from the declared rows
		const declared = app['~routes']
		if (
			!declared.some(
				(r) => isNativeStaticMethod(r[0]) && isHTMLBundle(r[2])
			)
		)
			return

		table = buildRouteTable(declared)
	}

	const length = table.length
	if (!length) return

	let promoteResponses = false
	if (promote) {
		const frozenRoot = frozenRootOf(app)
		const fetchLevelHook = flattenChain(frozenRoot['~hookChain'])

		promoteResponses =
			app['~config']?.nativeStaticResponse !== false &&
			!fetchLevelHook?.request?.length &&
			!fetchLevelHook?.trace?.length &&
			!frozenRoot['~ext']?.hoc?.length
	}

	const lane =
		promoteResponses &&
		functions &&
		handoff &&
		app['compiled'] &&
		!app['~hasTrace']
			? createNativeLane(app, handoff)
			: undefined

	const { method: methods, path: paths, handler: handlers, flags } = table
	const strictPath = app['~config']?.strictPath === true
	const routeIndex = new Map<string, Map<string, number>>()

	let dynamic: Set<string> | undefined
	let natives: number[] | undefined
	let hasParamLane = false
	let hasCandidate = false

	for (let i = 0; i < length; i++) {
		const method = methods[i]
		if (!isNativeStaticMethod(method)) continue

		const h = handlers[i]
		const bundle = isHTMLBundle(h)
		if (bundle && !isProduction()) {
			const row = routeRow(table, i)
			// Bun serves the bundle before any JS runs
			if (row[4] || row[5] || row[6])
				console.warn(
					`[Elysia] ${method} ${paths[i]} is an HTML bundle served natively, hooks do not run for it`
				)
		}

		if (flags[i] & RouteFlag.Dynamic) {
			const paramLane =
				!!lane && functions === 'all' && isNativeParamPath(paths[i])
			if (bundle ? handoff : paramLane) {
				;(dynamic ??= new Set()).add(method)
				;(natives ??= []).push(i)
				if (!bundle) hasParamLane = true
			}
			continue
		}

		const path = paths[i]
		if (
			bundle ||
			(promoteResponses && typeof h !== 'function') ||
			(lane && isPlainPath(path))
		)
			hasCandidate = true

		let pathsByMethod = routeIndex.get(method)
		if (!pathsByMethod) routeIndex.set(method, (pathsByMethod = new Map()))

		pathsByMethod.set(path, i)

		if (!strictPath && flags[i] & RouteFlag.Encode) {
			const encoded = encodeURI(path)
			if (encoded !== path && !pathsByMethod.has(encoded))
				pathsByMethod.set(encoded, -1)
		}
	}

	if (!hasCandidate && !dynamic) return

	let routes: NativeRoutes | undefined
	const add = (method: string, path: string, value: unknown) => {
		const entry = ((routes ??= nullObject())[path] ??= nullObject())
		entry[method] = value

		// Bun answers HEAD from GET, the JS lane only from a HEAD route
		if (method === 'GET' && lane && typeof value === 'function')
			entry.HEAD ??= handoff
	}
	const settled = () =>
		lane && routes && isWide(routes)
			? collectNativeRoutes(app, handoff, promote)
			: routes

	if (hasCandidate)
		for (const [method, byMethod] of routeIndex)
			for (const [path, i] of byMethod) {
				if (i < 0) continue

				const h = handlers[i]
				let value: unknown
				if (isHTMLBundle(h)) value = h
				else if (promoteResponses && typeof h !== 'function')
					value = buildNativeStaticResponse(routeRow(table, i), app)
				if (!value && lane && isPlainPath(path))
					value = lane(i, method, [], h as any)
				if (!value) continue

				const needsEncode = !!(flags[i] & RouteFlag.Encode)
				const encode = (p: string) => (needsEncode ? encodeURI(p) : p)
				add(method, encode(path), value)

				if (!strictPath) {
					const loose = getLoosePath(path)
					if (loose !== path && !byMethod.has(loose))
						add(method, encode(loose), value)
				}
			}

	if (!dynamic) return settled()

	const handoffs: [key: string, method: string][] = []
	// the JS router keeps the last route of a shape, Bun the last key
	const owners = new Map<string, number>()

	for (let i = 0; i < length; i++) {
		const method = methods[i]
		const path = paths[i]
		if (isHTMLBundle(handlers[i])) continue

		const targets =
			method === '*'
				? dynamic
				: dynamic.has(method)
					? [method]
					: undefined
		if (!targets) continue

		for (const variant of expandOptional(path)) {
			owners.set(method + shapeOf(variant), i)

			// a trailing `*` already matches the trailing slash
			const loose =
				strictPath || variant.endsWith('*')
					? variant
					: getLoosePath(variant)

			for (const raw of loose === variant
				? [variant]
				: [variant, loose]) {
				if (!isNativePath(raw)) {
					if (hasParamLane)
						return collectNativeRoutes(
							app,
							handoff,
							promote,
							'static'
						)

					if (!isProduction())
						console.warn(
							`[Elysia] ${method} ${path} cannot be expressed in Bun's router, so :param / * HTML bundles are not served natively (they would shadow it)`
						)

					return settled()
				}

				// whatever no route matches is handed off anyway, and Bun 1.4
				// drops a PURGE, PROPFIND, ... on any path once `/*` is a route
				if (raw === '/*') continue

				const encoded = encodeURI(raw)
				for (const target of targets) {
					if (!/[^ -~]/.test(raw)) handoffs.push([raw, target])
					if (encoded !== raw) handoffs.push([encoded, target])
				}
			}
		}
	}

	for (const i of natives!)
		if (isHTMLBundle(handlers[i])) add(methods[i], paths[i], handlers[i])

	for (const i of natives!) {
		const method = methods[i]
		const path = paths[i]
		// the loose twin stays a hand-off: `/:id/` or `/*` may win over it
		if (
			owners.get(method + shapeOf(path)) === i &&
			!routes?.[path]?.[method]
		)
			add(
				method,
				path,
				lane!(i, method, paramNames(path), handlers[i] as any)
			)
	}

	// a promoted static Response or bundle keeps its slot
	for (const [key, method] of handoffs)
		((routes ??= nullObject())[key] ??= nullObject())[method] ??= handoff

	return settled()
}

export const collectHTMLBundleRoutes = (
	app: AnyElysia,
	handoff?: (request: Request, server: unknown) => unknown
) => collectNativeRoutes(app, handoff)

export function collectStaticRoutes(app: AnyElysia) {
	void app.fetch
	return collectNativeRoutes(app, undefined, true) as
		| Record<string, Record<string, Response | BunHTMLBundlelike>>
		| undefined
}

export const BunAdapter = {
	parse: WebStandardAdapter.parse,
	response: WebStandardAdapter.response,
	listen(app, options, callback) {
		if (app.server || app['~ext']?.stop)
			throw new Error(
				'[Elysia] Cannot call listen() while a server or teardown is active'
			)

		const requestReady = Promise.withResolvers<void>()

		// `srv`, not `server`: Bun's server.fetch() passes undefined here
		function gatedFetch(request: Request, srv: unknown) {
			return live && app.server === server
				? live(request, srv)
				: requestReady.promise.then(() => {
						if (
							app.server !== server ||
							!live ||
							(wsDrifted && request.headers.has('upgrade'))
						)
							return unavailableFetch()

						return live(request, srv)
					})
		}

		const _options =
			typeof options === 'object'
				? { ...(options as object), fetch: gatedFetch }
				: // monomorphic
					{
						port: +options,
						fetch: gatedFetch
					}

		const _config = (app['~config'] as any)?.serve
		const serve = _config ? { ..._config, ..._options } : _options

		// `publish` replaces `serve.routes`
		const hasUserRoutes = !!serve.routes

		const handoff = (request: Request, server: unknown) =>
			(serve.fetch as Function)(request, server)

		const htmlRoutes = collectNativeRoutes(
			app as AnyElysia,
			(app as AnyElysia).pending ? undefined : handoff
		)

		// A request upgrades only on a listener that had `websocket` when it
		// arrived, and the socket keeps that listener's limits through `reload`
		const wsProvider = app['~hasWS']
			? app['~ext']?.capability?.ws?.provider
			: undefined
		const wsListenOptions = wsOptionsOf(serve.websocket)
		let wsSession = wsProvider
			? createWSListenSession(
					wsProvider.declaredOptions(app as AnyElysia),
					wsListenOptions
				)
			: undefined
		if (wsSession?.initial) serve.websocket = wsSession.initial

		const server = (app.server = Bun.serve(
			serve.routes || serve.error || htmlRoutes
				? {
						...serve,
						error: unavailableFetch,
						routes: htmlRoutes ?? {}
					}
				: // `bun --hot` reuses the server, with the replaced app's routes
					{ ...serve, routes: {} }
		))

		let live: ((request: Request, server: unknown) => unknown) | undefined
		// the build's limits differ from the ones a parked upgrade would keep
		let wsDrifted = false
		let shutdownAttempt: Promise<void> | undefined
		let modulesReady: Promise<void> | undefined
		let setupsSettled: Promise<PromiseSettledResult<unknown>[]> | undefined
		const epoch: LifecycleEpoch = { setup: false, invoking: false }

		const build = () => {
			const fetch = app.fetch
			let routes: NativeRoutes | undefined

			try {
				routes = collectNativeRoutes(
					app as AnyElysia,
					handoff,
					true,
					hasUserRoutes ? undefined : 'all'
				)
			} catch (error) {
				console.warn(SKIP_PROMOTION, error)
			}

			let websocket: WebSocketHandler<any> | undefined

			if (app['~hasWS']) {
				const resolved = resolvedWsOf(app as AnyElysia)
				if (!resolved)
					throw new Error(
						'[Elysia] internal: WebSocket routes are present but no capability provider was resolved'
					)

				wsSession ??= createWSListenSession(undefined, wsListenOptions)
				const ws = wsSession.build(
					resolved.provider,
					resolved.config,
					runLifecycle.bind(null, epoch) as any
				)
				wsDrifted = ws.drifted
				websocket = ws.websocket
			}

			return { fetch, routes, websocket }
		}

		let startupFailure: { error: unknown } | undefined
		let forceRequested = false
		const force = Promise.withResolvers<void>()
		// only a caller's stop(true) gives up on setups, a failure rollback
		// still waits for every started setup
		const abandon = Promise.withResolvers<void>()
		let forceDone = false
		let nativeStopped = false
		let abandoned = false
		let published = false
		let cleanupCompleted = false
		let idleRequired = false
		let cleanupFailures: unknown[] | undefined
		let observedOutcome: Promise<void> | undefined

		const epochCleanup: GracefulHandler<any>[] = []
		const createdExt = app['~ext'] === undefined
		const ext = (app['~ext'] ??= nullObject())

		const registerCleanup = (
			handler: GracefulHandler<any> | GracefulHandler<any>[]
		) => {
			if (!epoch.setup)
				throw new Error(
					'[Elysia] .onStop() called after its onStart epoch settled'
				)

			epochCleanup.push(...list(handler))

			return true
		}

		const gate = () => {
			live = undefined

			try {
				server.reload({
					...serve,
					fetch: unavailableFetch,
					error: unavailableFetch,
					routes: {}
				} as any)
			} catch (error) {
				return { error }
			}
		}

		const nativeStop = async (
			closeActiveConnections: boolean,
			errors: unknown[]
		) => {
			try {
				const stopping = server.stop(closeActiveConnections)
				await (closeActiveConnections
					? stopping
					: Promise.race([stopping, force.promise]))
				// Let quiesce force-stop without accepting the abandoned graceful result.
				if (!closeActiveConnections && forceRequested && !forceDone)
					return false
				nativeStopped = true
				if (closeActiveConnections) {
					forceDone = true
					forceRequested = false
				}
				return true
			} catch (error) {
				if (closeActiveConnections) forceRequested = true
				errors.push(error)
				return false
			}
		}

		const quiesce = async (force: boolean) => {
			const errors: unknown[] = []

			if (!published || (force && !idleRequired && !wsSession?.closing)) {
				const stopped = await nativeStop(true, errors)
				return {
					errors,
					releasable: stopped,
					safe: !published || stopped
				}
			}

			const gateFailure = gate()
			if (gateFailure) errors.push(gateFailure.error)

			let socketsSettled = await (wsSession
				? wsSession.settle(errors)
				: true)
			// Let a publishing callback unwind and claim force rollback.
			await Promise.resolve()

			let close =
				forceRequested || gateFailure !== undefined || !socketsSettled
			const drainPending = async () => {
				while (server.pendingRequests && !abandoned) await Bun.sleep(1)
			}

			if (!close && nativeStopped) await drainPending()

			idleRequired = true
			let stopped = true
			while (!nativeStopped || (forceRequested && !forceDone)) {
				if (nativeStopped) close = true

				stopped = await nativeStop(close, errors)
				if (stopped) {
					if (socketsSettled && wsSession)
						socketsSettled = await wsSession.settle(errors)

					continue
				}

				if (close) break

				await drainPending()
				close = true
			}

			let idleClosed = true
			if (idleRequired) {
				try {
					;(server as any).closeIdleConnections?.()
				} catch (error) {
					errors.push(error)
					idleClosed = false
				}

				if (idleClosed && !gateFailure) idleRequired = false
			}

			const safe =
				socketsSettled &&
				stopped &&
				idleClosed &&
				(!gateFailure || forceDone)

			return { errors, releasable: safe, safe }
		}

		const setup = () => {
			const onSetup = ext.setup
			if (!onSetup) return

			epoch.setup = true
			ext.cleanupEpoch = registerCleanup
			let pendingSetups: Promise<unknown>[] | undefined

			for (let i = 0; i < onSetup.length; i++) {
				if (app.server !== server) break

				try {
					const result = runLifecycle(epoch, onSetup[i], app)
					if (isThenable(result))
						(pendingSetups ??= []).push(Promise.resolve(result))
				} catch (error) {
					if (!pendingSetups) epoch.setup = false
					failStop(error).catch(() => {})
					throw error
				}
			}

			if (pendingSetups) {
				setupsSettled = Promise.allSettled(pendingSetups)
				return Promise.all(pendingSetups).then(
					() => (epoch.setup = false)
				)
			}

			epoch.setup = false
		}

		const failStop = (error: unknown) => stop(true, { error })

		const stop: LifecycleStop = (
			closeActiveConnections?: boolean,
			failure?: { error: unknown }
		) => {
			const reentrant = epoch.invoking
			const forcing = closeActiveConnections === true

			if (failure) startupFailure ??= failure
			if (forcing) {
				force.resolve()
				if (!failure) abandon.resolve()
				if (!forceDone) forceRequested = true
			}

			requestReady.resolve()
			if (app.server === server) app.server = undefined

			let outcome: Promise<void>
			if (shutdownAttempt) {
				if (forcing && !forceDone) {
					abandoned = true
					wsSession?.abandon()
				}

				outcome = shutdownAttempt
			} else {
				const { promise, resolve, reject } =
					Promise.withResolvers<void>()

				outcome = shutdownAttempt = promise

				const quiescence = quiesce(forceRequested)
				let releasable = false
				let abandonedSetups: typeof setupsSettled
				;(async () => {
					try {
						await Promise.resolve()
						if (modulesReady)
							try {
								await Promise.race([
									modulesReady,
									force.promise
								])
							} catch (error) {
								startupFailure ??= { error }
							}

						if (setupsSettled) {
							const setupResults = await Promise.race([
								setupsSettled,
								abandon.promise
							])

							if (!setupResults) abandonedSetups = setupsSettled
							else if (!startupFailure) {
								const failed = setupResults.find(
									(r): r is PromiseRejectedResult =>
										r.status === 'rejected'
								)
								if (failed)
									startupFailure = { error: failed.reason }
							}
						}
						epoch.setup = false

						const errors: unknown[] = []
						const quiesced = await quiescence

						if (startupFailure) errors.push(startupFailure.error)
						errors.push(...quiesced.errors)
						releasable = quiesced.releasable

						if (!quiesced.safe) {
							if (cleanupFailures) errors.push(...cleanupFailures)
							throwLifecycleErrors(errors)
						}

						if (!cleanupCompleted) {
							const handlers = [
								...(ext.cleanup ?? []),
								...epochCleanup
							]
							if (startupFailure) handlers.reverse()

							for (const handler of handlers)
								try {
									await runLifecycle(epoch, handler, app)
								} catch (error) {
									;(cleanupFailures ??= []).push(error)
								}

							cleanupCompleted = true
							epochCleanup.length = 0
						}

						if (cleanupFailures) errors.push(...cleanupFailures)

						const release = () =>
							releaseLifecycle(app, ext, createdExt)

						if (releasable && abandonedSetups)
							void abandonedSetups.then((results) => {
								for (const result of results)
									if (result.status === 'rejected')
										console.error(
											'[Elysia] onStart abandoned by stop(true) failed:',
											result.reason
										)

								release()
							})
						else if (releasable) release()
						throwLifecycleErrors(errors)
					} finally {
						epoch.setup = false
						if (!releasable) shutdownAttempt = undefined
					}
				})().then(resolve, reject)
			}

			if (!reentrant) return outcome

			if (observedOutcome !== outcome) {
				observedOutcome = outcome
				outcome.catch((error) => {
					console.error('[Elysia] stop() failed:', error)
				})
			}

			return Promise.resolve()
		}
		ext.stop = stop

		const stale = () =>
			app.server !== server ? (requestReady.resolve(), true) : false

		const publish = () => {
			if (stale()) return

			try {
				const built = build()

				live = serve.fetch = withOrigin(built.fetch)
				published = true
				if (built.websocket) serve.websocket = built.websocket
				if (built.routes) serve.routes = built.routes

				try {
					server.reload(serve)
				} catch (error) {
					if (!serve.routes) throw error

					delete serve.routes
					console.warn(SKIP_PROMOTION, error)

					try {
						server.reload(serve)
					} catch (fallbackError) {
						console.error(
							'[Elysia] Failed to reload Bun server:',
							fallbackError
						)
						throw fallbackError
					}
				}

				if (callback) callback(server)
			} catch (error) {
				startupFailure ??= { error }
				throw error
			}

			requestReady.resolve()
		}

		const start = () => {
			modulesReady = undefined
			if (stale()) return

			const setupReady = setup()
			if (setupReady) return setupReady.then(publish)

			publish()
		}

		try {
			// defer building app so it doesn't block main thread
			const modules = (modulesReady = app.modules)
			const preload = preloadTypebox()

			;(preload ? Promise.all([modules, preload]) : modules)
				.then(start)
				.catch(failStop)
				.catch((error) => {
					console.error('[Elysia] listen() failed:', error)
					if (typeof process !== 'undefined') process.exitCode = 1
				})
		} catch (error) {
			failStop(error).catch(console.error)

			throw error
		}
	}
} as const satisfies ElysiaAdapter
