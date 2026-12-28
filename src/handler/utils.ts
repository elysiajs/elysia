import {
	isArray,
	isDisposable,
	isFn,
	isSingleton,
	isThenable,
	keepURL,
	list
} from '../utils'
import { problemTypeOf } from '../error'
import { isCloudflareWorker, isFastly, PROBLEM_JSON } from '../constants'
import { env } from '../universal'

import type { AnyElysia } from '../base'
import type { Context } from '../context'

const isPreallocateResponseUnsafe =
	isCloudflareWorker ||
	isFastly ||
	env.ELYSIA_PREALLOCATE_RESPONSE === 'false'

let _emptyResponse: Response | undefined
export const emptyResponse = (
	isPreallocateResponseUnsafe
		? { clone: () => new Response(null) }
		: { clone: () => (_emptyResponse ??= new Response(null)).clone() }
) as { clone(): Response }

// typeBase can change after import, so cache the body and response by type.
let notFoundType: string | undefined
let notFoundBody: string | undefined
let notFoundResponse: Response | undefined

export function getNotFoundBody() {
	const type = problemTypeOf('not-found')

	if (notFoundBody === undefined || type !== notFoundType) {
		notFoundType = type
		notFoundResponse = undefined
		notFoundBody = JSON.stringify({
			type,
			code: 'not-found',
			status: 404,
			title: 'Not Found'
		})
	}

	return notFoundBody
}

const notFoundInit = {
	status: 404,
	headers: { 'content-type': PROBLEM_JSON }
}

export function getNotFound() {
	const body = getNotFoundBody()

	if (isPreallocateResponseUnsafe) return new Response(body, notFoundInit)

	return (notFoundResponse ??= new Response(
		body,
		notFoundInit
	)).clone() as Response
}

export function forwardError<T>(value: T): T {
	if (value instanceof Error) throw value

	return value
}

/**
 * Non-Error classes the route's own error hooks register: like any hook, a
 * class registered after the route doesn't reach it
 */
export function returnedErrorClasses(
	hook: { error?: unknown } | undefined
): Function[] | undefined {
	const error = hook?.error
	if (!error) return

	let into: Function[] | undefined
	const items = list(error)
	for (let i = 0; i < items.length; i++) {
		const errorClass = (items[i] as any)?.['~errorClass']
		if (errorClass && !into?.includes(errorClass))
			(into ??= []).push(errorClass)
	}

	return into
}

// `forwardError` of a route that can see a non-Error class
export const forwardErrorOf =
	(classes: Function[]) =>
	<T>(value: T): T => {
		if (value instanceof Error) throw value
		for (let i = 0; i < classes.length; i++)
			if (value instanceof (classes[i] as any)) throw value

		return value
	}

export function finalizeRouteError(
	app: AnyElysia,
	context: Partial<Context>,
	error: unknown,
	sign?: (set: Context['set']) => unknown,
	route?: RouteErrorHooks,
	result?: unknown,
	step?: 1 | 2
) {
	const finalize = app['~finalizeError']
	if (!finalize) throw error

	return finalize(
		context as Context,
		error as Error,
		sign,
		false,
		route,
		result,
		step
	)
}

/**
 * The hooks a matched route's error ends with: its own, never one the app
 * registered after it
 */
export interface RouteErrorHooks {
	error?: Function[]
	mapResponse?: Function[]
	// an exit without a compiled afterResponse scheduler (WS upgrade)
	runAfterResponse?: Function[]
}

// a route's `fre`, carrying its own error and `mapResponse` hooks. A route
// without them only ever passes the error
export const finalizeRouteErrorOf = (route: RouteErrorHooks | undefined) =>
	route?.error?.length ||
	route?.mapResponse?.length ||
	route?.runAfterResponse?.length
		? (
				app: AnyElysia,
				context: Partial<Context>,
				error: unknown,
				sign?: (set: Context['set']) => unknown,
				result?: unknown,
				step?: 1 | 2
			) =>
				finalizeRouteError(
					app,
					context,
					error,
					sign,
					route,
					result,
					step
				)
		: finalizeRouteError

export function registerDeriveDisposable(
	context: any,
	value: unknown,
	scan: any = context
) {
	if (
		value == null ||
		(typeof value !== 'object' && typeof value !== 'function') ||
		!isDisposable(value)
	)
		return
	if (isSingleton(value as object)) return

	for (const key in scan) if (scan[key] === value) return
	// `scan` cannot see an alias in the same result, nor a symbol key
	const stack = (context['~dispose'] ??= [])
	for (const release of stack) if (release.value === value) return

	keepURL(context.request)

	const disposable = value as Disposable & AsyncDisposable
	const asyncDispose = disposable[Symbol.asyncDispose]
	const dispose = isFn(asyncDispose)
		? asyncDispose
		: disposable[Symbol.dispose]

	const release = () => dispose.call(value)
	release.value = value
	stack.push(release)
}

type AfterHooks = readonly ((context: any) => unknown)[]

// sync until a hook returns a thenable: usually no Promise is made
function runAfterHooks(
	list: AfterHooks,
	length: number,
	context: any
): Promise<void> | undefined {
	for (let i = 0; i < length; i++)
		try {
			const r = list[i](context)
			if (isThenable(r))
				return resumeAfterHooks(r, list, length, context, i + 1)
		} catch (e) {
			console.error(e)
		}
}

async function resumeAfterHooks(
	pending: PromiseLike<unknown>,
	list: AfterHooks,
	length: number,
	context: any,
	i: number
) {
	try {
		await pending
	} catch (e) {
		console.error(e)
	}

	for (; i < length; i++)
		try {
			const r = list[i](context)
			if (isThenable(r)) await r
		} catch (e) {
			console.error(e)
		}
}

export function drainDeferred(
	context: any,
	warn?: number | boolean,
	hooks?: AfterHooks | null
): Promise<void> | undefined {
	const pending = hooks && runAfterHooks(hooks, hooks.length, context)

	return pending
		? pending.then(drainQueue.bind(null, context, warn))
		: drainQueue(context, warn)
}

function drainQueue(
	context: any,
	warn?: number | boolean
): Promise<void> | undefined {
	const queue = context['~afterResponse'] as AfterHooks | undefined
	if (!queue) return

	const total = queue.length
	const pending = runAfterHooks(queue, total, context)
	if (pending)
		return pending.then(warnLateDefer.bind(null, queue, total, warn))

	warnLateDefer(queue, total, warn)
}

function warnLateDefer(
	queue: AfterHooks,
	total: number,
	warn?: number | boolean
) {
	if (warn && queue.length !== total)
		console.warn(
			'[elysia] defer() called from inside the afterResponse drain is ignored'
		)
}

export function drainDisposables(context: any): Promise<void> | undefined {
	const stack = context['~dispose'] as (() => unknown)[] | undefined
	if (stack) return releaseDisposables(stack)
}

async function releaseDisposables(stack: (() => unknown)[]) {
	if (!isArray(stack))
		return console.error(new TypeError('Invalid disposable stack'))

	const errors: unknown[] = []
	while (stack.length)
		try {
			await stack.pop()!()
		} catch (error) {
			errors.push(error)
		}

	if (errors.length)
		console.error(
			errors.length === 1
				? errors[0]
				: new AggregateError(errors, 'Multiple disposers failed')
		)
}
