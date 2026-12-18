import type { Context } from './context'
import type { TraceHandler } from './trace'
import type { HookContainer } from './types'

type MemoizedTrace<T extends Function> = (
	context: Context,
	occurrence?: number
) => T extends (...args: any[]) => any ? ReturnType<T> : any

const registration = Symbol('ElysiaTraceRegistration')
const wrappers = new WeakMap<object, Function>()
const memoized = new WeakSet<Function>()
const originalContexts = new WeakMap<Context, Context>()

const getOriginalContext = (context: Context) =>
	originalContexts.get(context) ?? context

export const inheritTraceContext = <T extends Context>(
	context: T,
	original: Context
): T => {
	originalContexts.set(context, getOriginalContext(original))

	return context
}

export const ensureTraceRegistration = (hook: HookContainer<any>): object => {
	const registered = hook as HookContainer<any> & {
		[registration]?: object
	}

	return (registered[registration] ??= {})
}

const memoize = <T extends Function>(fn: T, key: object): MemoizedTrace<T> => {
	const existing = wrappers.get(key)
	if (existing) return existing as MemoizedTrace<T>

	const cache = new WeakMap<Context, any[]>()
	const wrapped = function (
		this: unknown,
		context: Context,
		occurrence?: number
	): any {
		// Direct one-argument calls retain the original uncached behavior.
		if (occurrence === undefined) return fn.call(this, context)

		const cacheContext = getOriginalContext(context)
		let listeners = cache.get(cacheContext)
		const cached = listeners?.[occurrence]

		if (cached !== undefined && cached !== null) return cached

		const listener = fn.call(this, context)

		if (listeners) listeners[occurrence] = listener
		else {
			listeners = []
			listeners[occurrence] = listener
			cache.set(cacheContext, listeners)
		}

		return listener
	}

	wrappers.set(key, wrapped)
	memoized.add(wrapped)

	return wrapped as MemoizedTrace<T>
}

export const memoizeTrace = <T extends Function>(fn: T): MemoizedTrace<T> => {
	if (memoized.has(fn)) return fn as unknown as MemoizedTrace<T>

	return memoize(fn, fn)
}

export const memoizeTraceRegistration = <T extends Function>(
	hook: T | HookContainer<T>
): MemoizedTrace<T> => {
	if (typeof hook === 'function') return memoizeTrace(hook)

	return memoize(hook.fn, ensureTraceRegistration(hook))
}

export const getTraceOccurrences = (
	trace: readonly (TraceHandler | HookContainer<TraceHandler>)[]
) => {
	const occurrences = new Map<Function, number>()

	return trace.map((x) => {
		const fn = memoizeTraceRegistration(x)
		const occurrence = occurrences.get(fn) ?? 0
		occurrences.set(fn, occurrence + 1)

		return occurrence
	})
}
