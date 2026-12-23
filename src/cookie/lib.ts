import { EmptyObject, nullObject } from '../utils'
import { dangerousKeys } from '../constants'
import { InvalidCookie } from './error'
import type { CookieOptions } from './types'

function trimSlice(str: string, start: number, end: number) {
	let c: number
	while (start < end && ((c = str.charCodeAt(start)) === 0x20 || c === 0x09))
		start++
	while (end > start && ((c = str.charCodeAt(end - 1)) === 0x20 || c === 0x09))
		end--

	return str.slice(start, end)
}

export function parse(str: string): Record<string, string | undefined> {
	const obj = new EmptyObject()
	const len = str.length

	if (len < 2) return obj

	let i = 0

	while (i < len) {
		const eq = str.indexOf('=', i)
		if (eq === -1) break

		let semi = str.indexOf(';', i)
		if (semi === -1) semi = len

		if (eq > semi) {
			i = str.lastIndexOf(';', eq - 1) + 1
			continue
		}

		const key = trimSlice(str, i, eq)
		if (obj[key] === undefined && !dangerousKeys.has(key))
			obj[key] = trimSlice(str, eq + 1, semi)

		i = semi + 1
	}

	return obj
}

const PRIORITIES: Record<string, string> = Object.assign(nullObject(), {
	low: 'Low',
	medium: 'Medium',
	high: 'High'
})

const SAMESITES: Record<string, string> = Object.assign(nullObject(), {
	strict: 'Strict',
	lax: 'Lax',
	none: 'None'
})

// Name is an RFC 6265 token (no separators/whitespace/CTL); attributes just
// must not carry the `;` separator or control chars.
// eslint-disable-next-line no-control-regex, sonarjs/duplicates-in-character-class
const COOKIE_NAME_INVALID = /[\x00-\x1F\x7F()<>@,;:\\"/[\]?={} \t]/
// eslint-disable-next-line no-control-regex
const COOKIE_ATTR_INVALID = /[\x00-\x1F\x7F;]/

function formatAttr(label: string, val: string | undefined) {
	if (!val) return ''
	if (COOKIE_ATTR_INVALID.test(val))
		throw new InvalidCookie(
			`Invalid cookie ${label} ${JSON.stringify(val)}.`
		)

	return `; ${label}=${val}`
}

// a misspelled SameSite would send the cookie without its protection
function formatKeyword(
	label: string,
	keywords: Record<string, string>,
	val: unknown
) {
	if (!val) return ''

	const keyword = keywords[String(val).toLowerCase()]
	if (!keyword)
		throw new InvalidCookie(
			`Invalid cookie ${label} ${JSON.stringify(val)}.`
		)

	return `; ${label}=${keyword}`
}

export function serialize(
	name: string,
	value: string = '',
	options: CookieOptions
) {
	if (COOKIE_NAME_INVALID.test(name))
		throw new InvalidCookie(
			`[Elysia] Invalid cookie name ${JSON.stringify(name)}. Cookie names cannot contain separators, whitespace, or control characters.`
		)

	if (value) value = encodeURIComponent(value)

	let str = `${name}=${value}`

	const maxAge = options.maxAge
	if (maxAge !== undefined) {
		const age = Math.floor(maxAge as number)
		if (!Number.isFinite(age))
			throw new InvalidCookie(
				`Invalid cookie Max-Age ${JSON.stringify(maxAge)}.`
			)

		str += '; Max-Age=' + age
	}

	str += formatAttr('Domain', options.domain) + formatAttr('Path', options.path)

	const expires = options.expires
	if (expires) {
		if (Number.isNaN(+expires))
			throw new InvalidCookie('Invalid cookie Expires.')

		str += '; Expires=' + expires.toUTCString()
	}

	if (options.httpOnly) str += '; HttpOnly'
	if (options.secure) str += '; Secure'
	if (options.partitioned) str += '; Partitioned'

	return (
		str +
		formatKeyword('Priority', PRIORITIES, options.priority) +
		formatKeyword(
			'SameSite',
			SAMESITES,
			options.sameSite === true ? 'strict' : options.sameSite
		)
	)
}
