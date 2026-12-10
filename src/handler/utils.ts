import { isDisposable, isSingleton, isThenable, list } from '../utils'
import { getHTTPErrorTypeBase, problemTypeOf } from '../error'
import { isCloudflareWorker, isFastly, PROBLEM_JSON } from '../constants'
import { env } from '../universal'

import type { AnyElysia } from '../base'
import type { Context } from '../context'

const isPreallocateResponseUnsafe =
	isCloudflareWorker ||
	isFastly ||
	env.ELYSIA_PREALLOCATE_RESPONSE === 'false'

let _emptyResponse: Response | undefined
export const emptyResponse = isPreallocateResponseUnsafe
	? { clone: () => new Response(null) }
	: { clone: () => (_emptyResponse ??= new Response(null)).clone() }

// typeBase can change after import, so cache the body and response by base.
let notFoundBase: string | undefined
let notFoundBody: string | undefined
let notFoundResponse: Response | undefined

export function getNotFoundBody() {
	const base = getHTTPErrorTypeBase()

	if (notFoundBody === undefined || base !== notFoundBase) {
		notFoundBase = base
		notFoundResponse = undefined
		notFoundBody = JSON.stringify({
			type: problemTypeOf('not-found'),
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
	if (!isDisposable(value)) return
	if (isSingleton(value as object)) return

	for (const key in scan) if (scan[key] === value) return
	// `scan` cannot see an alias in the same result, nor a symbol key
	const stack = (context['~dispose'] ??= [])
	for (const release of stack) if (release.value === value) return

	const disposable = value as Disposable & AsyncDisposable
	const asyncDispose = disposable[Symbol.asyncDispose]
	const dispose =
		typeof asyncDispose === 'function'
			? asyncDispose
			: disposable[Symbol.dispose]

	const release = () => dispose.call(value)
	release.value = value
	stack.push(release)
}

async function runAfterHooks(
	list: readonly ((context: any) => unknown)[],
	length: number,
	context: any
) {
	for (let i = 0; i < length; i++)
		try {
			const r = list[i](context)
			if (isThenable(r)) await r
		} catch (e) {
			console.error(e)
		}
}

export async function drainDeferred(
	context: any,
	warn?: number | boolean,
	hooks?: readonly ((context: any) => unknown)[] | null
) {
	if (hooks) await runAfterHooks(hooks, hooks.length, context)

	const queue = context['~afterResponse'] as
		| ((context: any) => unknown)[]
		| undefined
	if (!queue) return

	const total = queue.length
	await runAfterHooks(queue, total, context)

	if (warn && queue.length !== total)
		console.warn(
			'[elysia] defer() called from inside the afterResponse drain is ignored'
		)
}

export async function drainDisposables(context: any) {
	const stack = context['~dispose'] as (() => unknown)[] | undefined
	if (!stack) return

	try {
		if (!Array.isArray(stack))
			throw new TypeError('Invalid disposable stack')
		const errors: unknown[] = []
		while (stack.length) {
			try {
				await stack.pop()!()
			} catch (error) {
				errors.push(error)
			}
		}
		if (errors.length)
			throw errors.length === 1
				? errors[0]
				: new AggregateError(errors, 'Multiple disposers failed')
	} catch (error) {
		console.error(error)
	}
}
