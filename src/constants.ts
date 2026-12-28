import type { ElysiaFile } from './universal/file'

function mapBack<const T extends Record<string, number>>(
	map: T
): {
	[K in keyof T as T[K]]: K
} {
	const result: Record<number, string> = {}
	for (const key of Object.keys(map)) result[map[key]] = key

	return result as any
}

export const StatusMap = {
	Continue: 100,
	'Switching Protocols': 101,
	Processing: 102,
	'Early Hints': 103,
	OK: 200,
	Created: 201,
	Accepted: 202,
	'Non-Authoritative Information': 203,
	'No Content': 204,
	'Reset Content': 205,
	'Partial Content': 206,
	'Multi-Status': 207,
	'Already Reported': 208,
	'Multiple Choices': 300,
	'Moved Permanently': 301,
	Found: 302,
	'See Other': 303,
	'Not Modified': 304,
	'Temporary Redirect': 307,
	'Permanent Redirect': 308,
	'Bad Request': 400,
	Unauthorized: 401,
	'Payment Required': 402,
	Forbidden: 403,
	'Not Found': 404,
	'Method Not Allowed': 405,
	'Not Acceptable': 406,
	'Proxy Authentication Required': 407,
	'Request Timeout': 408,
	Conflict: 409,
	Gone: 410,
	'Length Required': 411,
	'Precondition Failed': 412,
	'Payload Too Large': 413,
	'URI Too Long': 414,
	'Unsupported Media Type': 415,
	'Range Not Satisfiable': 416,
	'Expectation Failed': 417,
	"I'm a teapot": 418,
	'Enhance Your Calm': 420,
	'Misdirected Request': 421,
	'Unprocessable Content': 422,
	Locked: 423,
	'Failed Dependency': 424,
	'Too Early': 425,
	'Upgrade Required': 426,
	'Precondition Required': 428,
	'Too Many Requests': 429,
	'Request Header Fields Too Large': 431,
	'Unavailable For Legal Reasons': 451,
	'Internal Server Error': 500,
	'Not Implemented': 501,
	'Bad Gateway': 502,
	'Service Unavailable': 503,
	'Gateway Timeout': 504,
	'HTTP Version Not Supported': 505,
	'Variant Also Negotiates': 506,
	'Insufficient Storage': 507,
	'Loop Detected': 508,
	'Not Extended': 510,
	'Network Authentication Required': 511
} as const
export type StatusMap = typeof StatusMap

export const traceEvents = [
	'request',
	'parse',
	'transform',
	'beforeHandle',
	'handle',
	'afterHandle',
	'mapResponse',
	'afterResponse',
	'error'
] as const

export const routeEvents = [
	'parse',
	'transform',
	'beforeHandle',
	'afterHandle',
	'mapResponse',
	'afterResponse',
	'error'
] as const satisfies readonly Exclude<TraceEvent, 'request' | 'handle'>[]

export const traceEventIndex: Record<TraceEvent, number> = {
	request: 0,
	parse: 1,
	transform: 2,
	beforeHandle: 3,
	handle: 4,
	afterHandle: 5,
	mapResponse: 6,
	afterResponse: 7,
	error: 8
}
export type TraceEvent = (typeof traceEvents)[number]

export const StatusMapBack = /* @__PURE__ */ mapBack(StatusMap)
export type StatusMapBack = typeof StatusMapBack

export const dangerousKeys = new Set(['__proto__', 'constructor', 'prototype'])
export const isDynamicRegex = /[:*]/
export const needEncodeRegex = /[^A-Za-z0-9\-_.!~*'();,/?:@&=+$#]/

export const PROBLEM_JSON = 'application/problem+json'
export const defaultHeaders = '\0'
export const defaultHeaderInit = Symbol('defaultHeaderInit')
export const defaultSetMarker = Symbol('defaultSet')
export const skipClone = new WeakSet<object>()
export const origin: { request: Request | undefined } = {
	request: undefined
}

const fileBrand = new WeakSet<object>()

export const markElysiaFile = (value: object) => {
	fileBrand.add(value)
}

export const isElysiaFile = (value: unknown): value is ElysiaFile =>
	typeof value === 'object' && value !== null && fileBrand.has(value)

export const isBun = typeof Bun !== 'undefined'

// @ts-expect-error
export const isFastly = typeof fastly !== 'undefined'
export const isCloudflareWorker = /* @__PURE__ */ (() => {
	try {
		return (
			// Check for the presence of caches.default, which is a global in Workers
			// @ts-ignore
			(typeof caches !== 'undefined' &&
				// @ts-ignore
				typeof caches.default !== 'undefined') ||
			// @ts-ignore
			typeof WebSocketPair !== 'undefined'
		)
	} catch {
		return false
	}
})()

export const hasHeaderShorthand = isBun && 'toJSON' in new Headers()
