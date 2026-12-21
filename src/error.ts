import {
	collapseCoercionErrors,
	expectedForSchema,
	findSchemaError
} from './type/bridge'
import { getReconstruct } from './compile/aot'

import type { MaybePromise } from './types'
import { isProduction } from './universal/is-production'
import { StatusMap, StatusMapBack, PROBLEM_JSON, skipClone } from './constants'
import { isObject, textEncoder } from './utils'

const { isArray } = Array
const problemHeaders = { 'content-type': PROBLEM_JSON }

export { isProduction } from './universal/is-production'
export { PROBLEM_JSON } from './constants'

export class ElysiaError<
	Status extends number = number,
	Response extends string = string
> extends Error {
	status?: Status
	response?: Response

	/**
	 * Stable machine-readable token served in the `code` member, the same
	 * contract a {@link HTTPError.id} class speaks (set per subclass)
	 */
	declare readonly code?: string

	/**
	 * RFC 9457 problem type served in the `type` member. Mirrors `code`, or
	 * resolves to `<typeBase>/<code>` once {@link HTTPError.typeBase} is set.
	 */
	get type(): string | undefined {
		return problemTypeOf(this.code)
	}

	set type(value: string | undefined) {
		defineData(this, 'type', value)
	}

	constructor(message: string, cause?: Error) {
		super(message)
		this.name = this.constructor.name
		if (cause) this.cause = cause
	}

	toResponse(headers?: Record<string, any>) {
		return problemResponse(elysiaErrorProblem(this), headers)
	}
}

const httpErrors = new WeakSet<object>()

export const isHTTPError = (error: unknown): error is HTTPError =>
	typeof error === 'object' && error !== null && httpErrors.has(error)

let httpErrorTypeBase: string | undefined

export const getHTTPErrorTypeBase = () => httpErrorTypeBase

/**
 * `type` an error slug resolves to: the slug verbatim, or `<typeBase>/<slug>`
 * once {@link HTTPError.typeBase} is set. Shared by `ElysiaError` and every
 * class {@link HTTPError.id} makes, so both lanes derive `type` identically
 */
export function problemTypeOf(code: string | undefined) {
	if (code === undefined) return

	const base = httpErrorTypeBase
	if (!base) return code

	return (base.endsWith('/') ? base : base + '/') + code
}

/**
 * Problem members an `ElysiaError` serves. `title` is left to `problemBody`,
 * which derives it from the status — so `response` is only worth serving as
 * `detail` when it says something the title doesn't
 */
export function elysiaErrorProblem(error: ElysiaError): Problem {
	const status = error.status ?? 500

	return {
		type: error.type ?? 'about:blank',
		code: error.code,
		status,
		detail:
			error.response !== undefined &&
			error.response !== (StatusMapBack as Record<number, string>)[status]
				? error.response
				: undefined
	}
}

export function defineData(
	target: object,
	key: PropertyKey,
	value: unknown,
	enumerable = true
) {
	Object.defineProperty(target, key, {
		value,
		writable: true,
		enumerable,
		configurable: true
	})
}

function defineProblemType(prototype: object) {
	Object.defineProperty(prototype, 'type', {
		get(this: { code?: string }) {
			return problemTypeOf(this.code)
		},
		set(this: object, value: string) {
			defineData(this, 'type', value)
		},
		enumerable: true,
		configurable: true
	})
}

/**
 * Wrap a string into a TypeBox `error` callback that overrides the default
 * validation message. Use as `t.Number({ error: validationDetail('x must be a number') })`.
 */
export const validationDetail =
	<T>(message: T) =>
	(error: any) => {
		error.message = message
		return error
	}

export class InternalServerError extends ElysiaError {
	status = 500 as const
	readonly code = 'internal-server-error'

	constructor(
		public response = 'Internal Server Error',
		cause?: Error
	) {
		super(response, cause)
	}
}

export class NotFound extends ElysiaError {
	status = 404 as const
	readonly code = 'not-found'

	constructor(public response = 'Not Found') {
		super(response)
	}
}

// Defined beside `ElysiaError`, not in `cookie/error`: an AOT wired build
// statically links `error -> type/bridge-live -> validator -> ... ->
// cookie/*`, so a subclass module in that cycle evaluates before its base
// class exists (#2024). `cookie/error` re-exports it
export class InvalidCookie extends ElysiaError {
	status = 400 as const
	readonly code = 'invalid-cookie'

	constructor(
		public key?: string,
		public response = key
			? `"${key}" is an invalid cookie`
			: 'Invalid Cookie',
		status?: number
	) {
		super(response)

		if (status) this.status = status as any
	}

	static signature(key: string) {
		return new InvalidCookie(key, `"${key}" has invalid cookie signature`)
	}

	static secret(
		key?: string
	): Omit<InvalidCookie, 'status'> & { status: 500 } {
		const advice = `${key ? `Cookie "${key}"` : 'A cookie'} is signed but \`cookie.secrets\` is missing or empty`

		const error = new InvalidCookie(
			key,
			isProduction() ? 'Internal Server Error' : advice,
			500
		)
		error.message = advice

		return error as any
	}
}

export class ParseError extends ElysiaError {
	status = 400 as const
	response = 'Bad Request'
	readonly code = 'parse'

	constructor(cause?: Error) {
		super('Bad Request', cause)
	}

	toResponse(headers?: Record<string, any>) {
		const cause = this.cause as Error | undefined

		// the parse cause is the detail, replacing the `response` the base
		// would have served
		return problemResponse(
			{
				...elysiaErrorProblem(this),
				detail:
					!isProduction() && cause?.message != null
						? String(cause.message)
						: undefined
			},
			headers
		)
	}
}

const segmentString = (part: unknown) =>
	typeof part === 'object' && part !== null
		? (part as { key: unknown }).key + ''
		: part + ''

const propertyAccessor = (path: unknown) =>
	isArray(path)
		? path.length
			? '/' + path.map(segmentString).join('/')
			: 'root'
		: (typeof path === 'string' && path) || 'root'

// RFC 6901: TypeBox >= 1.3.35 escapes keys in `instancePath` ('~' as '~0',
// '/' as '~1'). Older versions pass keys raw, so there a key holding '/' or
// a literal '~0'/'~1' cannot be told apart and decodes wrong
const decodePointer = (pointer: string) =>
	pointer.replace(/~1/g, '/').replace(/~0/g, '~')

const FOUND_ECHO_LIMIT = 8192
const FOUND_ECHO_OMITTED = `[value exceeds ${FOUND_ECHO_LIMIT} byte echo limit]`
export const MAX_ERRORS = 64

const ASCII_SAFE = /^[\x20\x21\x23-\x5b\x5d-\x7e]*$/
const jsonStringLengthWithin = (value: string, budget: number) =>
	value.length + 2 > budget
		? -1
		: ASCII_SAFE.test(value)
			? budget - value.length - 2
			: budget - textEncoder.encode(JSON.stringify(value)).length

const jsonLengthWithin = (value: unknown, budget: number): number => {
	if (budget < 0) return -1

	const t = typeof value
	if (t === 'string') return jsonStringLengthWithin(value as string, budget)
	if (t === 'number')
		return budget - (Number.isFinite(value) ? String(value).length : 4)
	if (t === 'boolean') return budget - (value ? 4 : 5)
	if (t !== 'object' || value === null) return budget - 4

	if (isArray(value)) {
		budget -= 2
		for (let i = 0; i < value.length; i++) {
			budget = jsonLengthWithin(value[i], budget - (i ? 1 : 0))
			if (budget < 0) return -1
		}

		return budget
	}

	budget -= 2
	let first = true
	for (const key in value) {
		budget = jsonStringLengthWithin(key, budget - (first ? 0 : 1)) - 1
		if (budget < 0) return -1

		budget = jsonLengthWithin(
			(value as Record<string, unknown>)[key],
			budget
		)
		if (budget < 0) return -1
		first = false
	}

	return budget
}

// empty parts resolve to `value` itself (root-level errors); an unrecognized
// path shape resolves to undefined
export function subValueAt(value: unknown, path: unknown) {
	const parts =
		typeof path === 'string'
			? path.split('/').filter(Boolean).map(decodePointer)
			: isArray(path)
				? path
				: undefined
	if (!parts) return

	let current: any = value
	for (const part of parts) {
		if (current === null || typeof current !== 'object') return

		current =
			current[typeof part === 'object' && part !== null ? part.key : part]
	}

	return current
}

const issueLocator = new Set(['keyword', 'schemaPath', 'instancePath', 'path'])

function scopeIssues(errors: any[]) {
	let budget = FOUND_ECHO_LIMIT
	let out: any[] | undefined

	const fit = (value: unknown) => {
		const rest = jsonLengthWithin(value, budget)
		return rest >= 0 ? ((budget = rest), true) : false
	}

	for (let i = 0; i < errors.length; i++) {
		const issue = errors[i]
		let scoped: any

		if (issue && typeof issue === 'object')
			for (const key in issue) {
				const member = issue[key]
				if (issueLocator.has(key) || fit(member)) continue

				scoped ??= { ...issue }

				if (isObject(member)) {
					const narrowed: Record<string, unknown> = {}
					for (const name in member)
						narrowed[name] = fit(member[name])
							? member[name]
							: FOUND_ECHO_OMITTED
					scoped[key] = narrowed
				} else scoped[key] = FOUND_ECHO_OMITTED
			}

		if (scoped) (out ??= errors.slice(0, i)).push(scoped)
		else out?.push(issue)
	}

	return out ?? errors
}

export const validationProblemBase = {
	type: 'validation',
	code: 'validation',
	title: 'Validation Error',
	status: 422
} as const

// one accessor pair for every instance: fresh closures per error drop V8
// objects to dictionary mode
const lazyErrors = {
	get(this: ValidationError) {
		return this['~resolve']().errors
	},
	set(this: ValidationError, v: unknown) {
		defineData(this, 'errors', v)
	},
	enumerable: true,
	configurable: true
}

export class ValidationError extends ElysiaError {
	/** Response validation is a server error; other validation is a client error. */
	status: 422 | 500 = 422
	readonly code = 'validation'

	schema?: unknown

	allowUnsafeValidationDetails = false

	#thunk: () => any[]
	#findCustomError?: (
		value: unknown
	) => { instancePath: string; error: unknown } | undefined
	#state?: { errors: any[]; custom: unknown; message: string }

	constructor(
		type: string | undefined,
		public value: unknown,
		errors: any[] | (() => any[]),
		schema?: unknown,
		findCustomError?: (
			value: unknown
		) => { instancePath: string; error: unknown } | undefined
	) {
		super(undefined as any)

		this.type = type
		if (type === 'response') this.status = 500

		this.schema = schema
		this.#thunk =
			typeof errors === 'function'
				? (errors as () => any[])
				: () => errors as any[]

		this.#findCustomError = findCustomError

		Object.defineProperty(this, 'errors', lazyErrors)
	}

	/** @internal lazily resolve and memoize errors/customError/message */
	'~resolve'() {
		if (this.#state) return this.#state

		const { type, value } = this
		const prod = this.#productionDetail
		const findCustomError = this.#findCustomError

		let resolved: any[]
		let err: unknown

		if (prod && findCustomError) {
			const hit = findCustomError(value)
			resolved = hit ? [{ instancePath: hit.instancePath }] : []
			err = hit?.error
		} else {
			resolved = this.#thunk() ?? []
			if (resolved.length > MAX_ERRORS)
				resolved = resolved.slice(0, MAX_ERRORS)
			resolved = scopeIssues(resolved)
			err = (findSchemaError ?? getReconstruct()?.findSchemaError)?.(
				this.schema,
				resolved[0]
			)
		}

		const custom =
			typeof err === 'function'
				? err(
						prod
							? { type: 'validation', on: type, found: undefined }
							: {
									type: 'validation',
									on: type,
									value,
									errors: resolved
								}
					)
				: err

		const message =
			custom !== undefined
				? typeof custom === 'string'
					? custom
					: JSON.stringify(custom)
				: resolved[0]?.message || `Validation error on ${type ?? 'unknown'}`

		return (this.#state = { errors: resolved, custom, message })
	}

	declare errors: any[]

	// in the class body, not a top-level `defineProperty`: a bundler then
	// drops the unused class from an app that never validates
	get message(): string {
		return this['~resolve']().message
	}

	set message(v: string) {
		defineData(this, 'message', v, false)
	}

	/** @internal brand checked instead of `instanceof`, which would keep the class */
	get '~verr'(): true {
		return true
	}

	get customError(): unknown {
		return this['~resolve']().custom
	}

	set customError(v: unknown) {
		defineData(this, 'customError', v)
	}

	get all() {
		if (!this.errors) return []

		// need arrow function to preserve `this`
		return this.#collapseCoercionErrors(this.errors.filter(Boolean)).map(
			(e) => {
				const raw = e.path ?? e.instancePath
				const path =
					isArray(raw) && raw.length
						? raw.map(segmentString).join('.')
						: typeof raw === 'string' && raw
							? decodePointer(
									raw.replace(/^\//, '').replace(/\//g, '.')
								)
							: 'root'

				const issue = {
					path,
					message: e.message ?? '',
					schemaPath: e.schemaPath,
					params: e.params
				}

				defineData(issue, 'value', this.value, false)

				return issue
			}
		)
	}

	#collapseCoercionErrors(errors: any[]) {
		const collapse =
			collapseCoercionErrors ?? getReconstruct()?.collapseCoercionErrors

		return collapse ? collapse(this.schema, errors) : errors
	}

	get #productionDetail() {
		return isProduction() && !this.allowUnsafeValidationDetails
	}

	detail(message: unknown) {
		const prod = this.#productionDetail

		return {
			type:
				prod && this.type === 'response'
					? 'internal-server-error'
					: 'validation',
			on: this.type,
			message,
			...(prod ? {} : { errors: this.all })
		}
	}

	get payload() {
		const server = this.type === 'response'

		if (this.#productionDetail) {
			// Keep response validation identical to other 500 errors.
			if (server) return internalServerErrorProblem()

			const first = (this.errors ?? []).find(Boolean)

			return {
				...validationProblemBase,
				on: this.type,
				property: propertyAccessor(
					first?.instancePath ??
						(isArray(first?.path) ? first.path : undefined)
				)
			}
		}

		const errors = this.#collapseCoercionErrors(
			(this.errors ?? []).filter(Boolean)
		)
		const first = errors[0] as any
		const path = first?.instancePath ?? first?.path
		const schema = first?.schema ?? this.schema
		const value = this.value
		const fits = (v: unknown) => jsonLengthWithin(v, FOUND_ECHO_LIMIT) >= 0
		let found: unknown = FOUND_ECHO_OMITTED
		if (fits(value)) found = value
		else {
			const sub = subValueAt(value, path)
			if (sub !== undefined && fits(sub)) found = sub
		}

		return {
			...(server ? internalServerErrorProblem() : validationProblemBase),
			detail: first?.message ?? this.message,
			on: this.type,
			property: propertyAccessor(path),
			found,
			expected: schema ? expectedForSchema(schema) : undefined,
			errors
		}
	}

	toResponse(headers?: Record<string, any>) {
		if (!(this.type === 'response' && this.#productionDetail)) {
			const custom = this.customError
			// validateDetail
			if (custom !== undefined) {
				const isString = typeof custom === 'string'
				return ownResponse(
					isString ? custom : JSON.stringify(custom),
					this.type === 'response' ? 500 : (this.status ?? 422),
					{
						...headers,
						'content-type': isString
							? 'text/plain'
							: 'application/json'
					}
				)
			}
		}

		return problemResponse(this.payload, headers)
	}
}

const emptyHttpStatus = new Set([101, 204, 205, 304, 307, 308])

/** Default body for a status with no response. Named to keep emitted types small. */
export type StatusResponse<Code extends number | keyof StatusMap> =
	Code extends keyof StatusMapBack ? StatusMapBack[Code] : Code

export class ElysiaStatus<
	const in out Code extends number | keyof StatusMap,
	// no in out here so the response can be sub type of return type
	T = StatusResponse<Code>,
	const in out Status extends NumericStatus<Code> = NumericStatus<Code>
> {
	/**
	 * Type-only brand, erased at runtime.
	 *
	 * `status` + `response` is a shape a handler may write by hand, so without
	 * a nominal marker a plain `{ status, response }` literal would be
	 * absorbed as a status box by response inference
	 */
	declare readonly ['~status']: true

	status: Status
	response!: T
	headers?: Record<string, string>

	constructor(code: Code, res: T, headers?: Record<string, string>) {
		const response =
			res ??
			(code in StatusMapBack
				? StatusMapBack[code as keyof StatusMapBack]
				: code)

		this.status = (StatusMap[code as keyof StatusMap] as Status) ?? code

		if (!emptyHttpStatus.has(this.status as number))
			this.response = response as T
		// No body left for a `content-type` to describe, in any casing.
		// Copied, the caller's object may be shared or frozen
		else if (headers) {
			const kept: Record<string, string> = {}

			for (const key of Object.keys(headers))
				if (key.toLowerCase() !== 'content-type')
					kept[key] = headers[key]

			headers = kept
		}

		this.headers = headers
	}
}

Object.defineProperty(ElysiaStatus, 'name', { value: 'ElysiaStatus' })

export const status = <
	const Code extends number | keyof StatusMap,
	const T = StatusResponse<Code>
>(
	code: Code,
	response?: T
) => new ElysiaStatus<Code, T>(code, response as T)

/**
 * RFC 9457 Problem Details shape.
 *
 * @see https://www.rfc-editor.org/info/rfc9457/
 */
export type Problem<
	Code extends number | keyof StatusMap = number | keyof StatusMap,
	Extension extends Record<string, unknown> = {}
> = {
	/** URI (or slug) identifying the problem type. @default 'about:blank' */
	type?: string

	/**
	 * Extension member carrying a stable machine-readable token.
	 *
	 * `type` may be widened to a URI by {@link HTTPError.typeBase}, `code`
	 * never is
	 */
	code?: string

	/** Short, human-readable summary of the problem type */
	title?: string

	/** HTTP status. A number or a `StatusMap` name (e.g. `'Conflict'`) */
	status?: Code

	/** Human-readable explanation specific to this occurrence */
	detail?: string

	/** URI identifying the specific occurrence of the problem */
	instance?: string
} & Extension

/** Numeric form of a status name or code. */
export type NumericStatus<Code extends number | keyof StatusMap> =
	Code extends keyof StatusMap ? StatusMap[Code] : Code

type ProblemStatus<P> = P extends {
	status: infer S extends number | keyof StatusMap
}
	? NumericStatus<S>
	: 500

/** Request validation problem. Diagnostic fields are development-only. */
export type ValidationErrorResponse = {
	type: 'validation'
	code: 'validation'
	title: 'Validation Error'
	status: 422
	detail?: string
	on: string
	found?: unknown
	property?: string
	// a value the schema accepts (its example), of the schema's type
	expected?: unknown
	// every issue, outside production
	errors?: { message?: string; [key: string]: unknown }[]
}

export type ProblemResponseBody<Status extends number, P> = Omit<
	{
		type: string
		title: string
		detail?: string
		instance?: string
	},
	keyof P
> &
	Omit<P, 'status'> & { status: Status }

/** Title of a status, as `problemBody` fills it */
export const titleOf = (status: number) =>
	(StatusMapBack as Record<number, string>)[status] ?? 'Error'

export function problemBody(
	p: Problem
): Record<string, unknown> & { status: number } {
	const status =
		typeof p.status === 'string'
			? (StatusMap[p.status] ?? 500)
			: (p.status ?? 500)

	const body: any = { type: 'about:blank', ...p, status }
	body.title ??= titleOf(status)

	return body
}

function ownResponse(
	body: string | null,
	status: number,
	headers: Record<string, any>
) {
	const response = new Response(body, { status, headers })
	skipClone.add(response)
	return response
}

export function problemResponse(p: Problem, headers?: Record<string, any>) {
	const body = problemBody(p)

	let json: string | null = null
	// A bigint (a `10n` limit in a validation `expected` or error params) has
	// no JSON form: only then retry with its decimal string, lossless. A cycle
	// still throws
	if (!emptyHttpStatus.has(body.status))
		try {
			json = JSON.stringify(body)
		} catch {
			json = JSON.stringify(body, (_, value) =>
				typeof value === 'bigint' ? value + '' : value
			)
		}

	return ownResponse(json, body.status, {
		...headers,
		...problemHeaders
	})
}

// Read typeBase on every call because it can change.
const internalServerErrorProblem = () => ({
	type: problemTypeOf('internal-server-error'),
	code: 'internal-server-error',
	title: 'Internal Server Error',
	status: 500
})

export function internalServerErrorBody(error: any) {
	const body: Record<string, unknown> = internalServerErrorProblem()

	if (!isProduction()) {
		if (error?.message != null) body.detail = error.message
		if (error?.name) body.name = error.name
		// Development is the default when NODE_ENV is unset, so a served
		// cause is public: an HTTP client's Error carries the upstream
		// response, request config and Authorization header. Serve only what
		// names it; `Error.isError` covers an Error from another realm
		const cause = error?.cause
		const ct = typeof cause
		if (cause instanceof Error || Error.isError?.(cause))
			body.cause = {
				name: String((cause as Error).name),
				message: String((cause as Error).message)
			}
		else if (ct === 'string' || ct === 'number' || ct === 'boolean')
			body.cause = cause
	}

	return body
}

export function internalServerErrorBodyString(error: any): string {
	let body: Record<string, unknown> | undefined
	try {
		return JSON.stringify((body = internalServerErrorBody(error)))
	} catch {
		// A circular `error.cause` (DB client, Request, stream, looping chain)
		try {
			if (body) {
				delete body.cause
				return JSON.stringify(body)
			}
		} catch {}
		return JSON.stringify(internalServerErrorProblem())
	}
}

export function internalServerErrorResponse(error: any) {
	return ownResponse(internalServerErrorBodyString(error), 500, problemHeaders)
}

/**
 * RFC 9457 Problem Details function
 *
 * @example
 * ```ts
 * problem(400, { detail: 'Something went wrong' })
 * ```
 *
 * @see https://www.rfc-editor.org/info/rfc9457
 */
export function problem<
	const Code extends number | keyof StatusMap,
	const P extends Record<string, unknown> & { status?: never } = {}
>(
	status: Code,
	detail?: P & Omit<Problem<Code>, 'status'>
): ElysiaStatus<
	NumericStatus<Code>,
	ProblemResponseBody<NumericStatus<Code>, P>
>

/**
 * RFC 9457 Problem Details function
 *
 * @example
 * ```ts
 * problem({ status: 400, detail: 'Something went wrong' })
 * ```
 *
 * @see https://www.rfc-editor.org/info/rfc9457
 */
export function problem<const P extends Problem>(
	detail: P
): ElysiaStatus<ProblemStatus<P>, ProblemResponseBody<ProblemStatus<P>, P>>

export function problem(
	statusOrDetail: number | keyof StatusMap | Problem,
	detail?: Omit<Problem, 'status'>
): ElysiaStatus<any, any> {
	const body =
		typeof statusOrDetail === 'object'
			? statusOrDetail
			: { ...detail, status: statusOrDetail }

	return new ElysiaStatus(
		(body.status ?? 500) as any,
		problemBody(body),
		{ 'content-type': PROBLEM_JSON }
	)
}

type CheckExcessProps<T, U> = 0 extends 1 & T
	? T // T is any
	: U extends U
		? Exclude<keyof T, keyof U> extends never
			? T
			: { [K in keyof U]: U[K] } & {
					[K in Exclude<keyof T, keyof U>]: never
				}
		: never

export type SelectiveStatus<in out Res> = <
	const Code extends
		| keyof Res
		| StatusMapBack[Extract<keyof StatusMapBack, keyof Res>],
	T extends ResponseOf<Res, Code>
>(
	code: Code,
	response: CheckExcessProps<T, ResponseOf<Res, Code>>
) => ElysiaStatus<
	// @ts-ignore trust me bro
	Code,
	T
>

type ProblemInput<T> = T extends object
	? Omit<T, 'type' | 'title' | 'status'> & {
			[K in keyof T as K extends 'type' | 'title' ? K : never]?: T[K]
		}
	: never

type ResponseOf<Res, Code> = Code extends keyof Res
	? Res[Code]
	: Code extends keyof StatusMap
		? // @ts-ignore StatusMap[Code] always valid because Code generic check
			Res[StatusMap[Code]]
		: never

export type SelectiveProblem<in out Res> = <
	const Code extends
		| keyof Res
		| StatusMapBack[Extract<keyof StatusMapBack, keyof Res>],
	T extends ProblemInput<ResponseOf<Res, Code>> = ProblemInput<
		ResponseOf<Res, Code>
	>
>(
	code: Code,
	// A rest tuple so the argument is only optional when every remaining
	// member is: `problemBody` cannot invent a required extension member
	...detail: {} extends ProblemInput<ResponseOf<Res, Code>>
		? [detail?: CheckExcessProps<T, ProblemInput<ResponseOf<Res, Code>>>]
		: [detail: CheckExcessProps<T, ProblemInput<ResponseOf<Res, Code>>>]
) => ElysiaStatus<
	// @ts-ignore trust me bro
	NumericStatus<Code>,
	ResponseOf<Res, Code>
>

/**
 * Class returned by {@link HTTPError.id}
 */
export type TaggedHTTPError<Type extends string, Annotation = {}> = {
	new (
		message?: string,
		options?: ErrorOptions
	): HTTPError<Type> & { type: Type; readonly code: Type } & Annotation
	prototype: HTTPError<Type>
}

/**
 * Self-describing HTTP error
 *
 * Set `status`, `headers`, `detail`, `extension` and `value` to map to response
 *
 * Send RFC 9457 problem document by default that can be overridden by `value()`
 *
 * - `detail` - add `detail` field to the problem document
 * - `extension()` - add extension members to the problem document
 * - `value()` - override the whole response, return `problem()` to keep the shape
 *
 * `value` wins over `detail`, `detail` over an `extension()` string `detail`,
 * that over message. A `value` returning `undefined` falls
 * through to the next one. A response that depends on the request belongs in
 * `.onError(Class, handler)`
 *
 * `headers` is served only from a class that extends `HTTPError`, not from
 * one that implements it
 *
 * @example
 * ```ts
 * class OutOfCredit extends HTTPError.id('OUT_OF_CREDIT') {
 * 	   readonly status = 402
 * 	   readonly detail = 'Top up to continue'
 * }
 *
 * class Overdrawn extends Error implements HTTPError {
 *     readonly type = 'OVERDRAWN'
 * 	   readonly status = 402
 *
 *     value() {
 *         return problem(402, {
 * 	           type: 'OVERDRAWN',
 * 	            detail: await describeBalance()
 * 	       })
 *     }
 * }
 * ```
 *
 * @see https://www.rfc-editor.org/info/rfc9457
 * @since 2.0.0
 */
export abstract class HTTPError<
	const in out T extends string = string
> extends Error {
	constructor(message?: string, options?: ErrorOptions) {
		super(message, options)
		httpErrors.add(this)
	}
	/**
	 * RFC 9457 problem type served in the `type` member, a URI or a slug.
	 * Doubles as the tag that discriminates one error class from another
	 *
	 * On a {@link HTTPError.id} class this mirrors `code`, or resolves to
	 * `<typeBase>/<code>` once {@link HTTPError.typeBase} is set
	 */
	abstract type: T

	/**
	 * Stable machine-readable token served in the `code` member, set by
	 * {@link HTTPError.id} to its first argument
	 *
	 * Unlike `type` it is never widened to a URI, so it stays the value to
	 * dispatch on
	 */
	declare readonly code?: string

	/**
	 * Absolute base for the RFC 9457 `type` URI, applied to every class made
	 * by {@link HTTPError.id} and to the built-in `ElysiaError`s (`NotFound`,
	 * `ParseError`, `InvalidCookie`, `InternalServerError`) both derive `type`
	 * from the same slug. Request validation is the exception, it keeps
	 * `type: 'validation'` unprefixed
	 *
	 * @example
	 * ```ts
	 * HTTPError.typeBase = 'https://example.com/errors'
	 *
	 * class OutOfCredit extends HTTPError.id('OUT_OF_CREDIT', 402) {}
	 * // → { type: 'https://example.com/errors/OUT_OF_CREDIT',
	 * //     code: 'OUT_OF_CREDIT', … }
	 * ```
	 */
	static get typeBase(): string | undefined {
		return httpErrorTypeBase
	}

	static set typeBase(value: string | undefined) {
		httpErrorTypeBase = value
	}

	/**
	 * HTTP status served when the error reaches the error pipeline,
	 * as a number or a status name (`'Payment Required'`)
	 */
	declare readonly status?: number | keyof StatusMap

	/**
	 * Headers merged into `set.headers` when the error is served
	 *
	 * Only from a class that extends this module's `HTTPError`: on an error
	 * that only implements the contract, or extends the `HTTPError` of
	 * another loaded copy of Elysia (a duplicate install, a bundled plugin),
	 * they are ignored
	 */
	declare readonly headers?: Record<string, string>

	/**
	 * Return a value to serve as the whole response, may be `async`
	 *
	 * Supports `status()`/`problem()` for status-based Eden response
	 */
	value?(): MaybePromise<unknown>

	/**
	 * `detail` member of the RFC 9457 problem document, served in place of
	 * the error message
	 *
	 * Use `value()` for anything computed asynchronously
	 */
	declare readonly detail?: string

	/**
	 * Return RFC 9457 extension members added to the problem document,
	 * synchronously
	 *
	 * `type`, `code` and `status` stay the error's own. A string `detail` is
	 * served when the error has no `detail` of its own, in place of the
	 * message. `title` and `instance` may be overridden. Not served when
	 * `value()` answers
	 *
	 * Only a plain object's own data members are served, which types can't
	 * check: return an object literal, not a class instance
	 *
	 * @example
	 * ```ts
	 * class OutOfCredit extends HTTPError.id('OUT_OF_CREDIT', 402) {
	 *     constructor(readonly balance: number) {
	 *         super()
	 *     }
	 *
	 *     extension() {
	 *         return { balance: this.balance, accounts: ['/account/12345'] }
	 *     }
	 * }
	 * ```
	 */
	extension?(): Record<string, unknown>

	/**
	 * Create a concrete `HTTPError` subclass carrying `code`, mirrored into
	 * `type` unless {@link HTTPError.typeBase} is set
	 *
	 * `code` carries no status annotation, annotate `status` in the subclass
	 * body as a number or a status name
	 *
	 * @example
	 * ```ts
	 * class OutOfCredit extends HTTPError.id('OUT_OF_CREDIT') {
	 *     override readonly status = 402
	 *     headers = {
	 *         'x-powered-by': 'Elysia'
	 *     }
	 * }
	 * ```
	 */
	static id<const Type extends string>(code: Type): TaggedHTTPError<Type>

	/**
	 * Create a concrete `HTTPError` subclass carrying `code`, annotated with
	 * `status` as a number or a status name
	 *
	 * Annotate what is served with `detail` (problem `detail` member) or
	 * `value()` (whole-response override, may be `async`)
	 *
	 * @example
	 * ```ts
	 * class OutOfCredit extends HTTPError.id('OUT_OF_CREDIT', 402) {}
	 * class Denied extends HTTPError.id('DENIED', 'Payment Required') {
	 *     override readonly detail = 'Top up to continue'
	 * }
	 * ```
	 */
	static id<
		const Type extends string,
		const S extends number | keyof StatusMap
	>(
		code: Type,
		status: S
	): TaggedHTTPError<
		Type,
		{ readonly status: S extends keyof StatusMap ? StatusMap[S] : S }
	>

	static id<const Type extends string>(
		code: Type,
		status?: number | keyof StatusMap
	): TaggedHTTPError<Type> {
		const Tagged = class extends HTTPError<string> {
			declare type: Type
			declare status?: number
			declare readonly headers?: Record<string, string>

			// own + enumerable, so `code` survives plain enumeration and
			// `JSON.stringify` of the instance the way `err.code` is expected to
			readonly code = code
		}

		defineProblemType(Tagged.prototype)

		Tagged.prototype.name = code

		Object.defineProperty(Tagged, 'name', {
			value: code,
			configurable: true
		})

		const resolved =
			typeof status === 'string'
				? StatusMap[status as keyof StatusMap]
				: status

		if (typeof resolved === 'number') Tagged.prototype.status = resolved

		return Tagged
	}
}
