import { dangerousKeys } from '../../constants'
import { EmptyObject } from '../../utils'

type FormDataEntryValue = string | File

const DOT = 46 // '.'
const BRACKET_O = 91 // '['
const BRACKET_C = 93 // ']'
const QUOTE_1 = 39 // "'"
const QUOTE_2 = 34 // '"'
const ZERO = 48
const NINE = 57
const BRACE_O = 123 // '{'
const BRACE_C = 125 // '}'

const HAS_FILE = typeof File !== 'undefined'
const HAS_NESTING = /[.[]/
// a `[]` with no name before it to be part of: `filter[tags][]`
const UNNAMED_LIST = /(?:^|[.\]])\[\]/
const MAX_NESTING = 64
const MAX_NESTED_NODES = 100_000
const { isArray } = Array
const isDigit = (c: number) => c >= ZERO && c <= NINE

function tryParseJson(
	val: string
): Record<string, unknown> | unknown[] | undefined {
	const code = val.charCodeAt(0)
	const closer =
		code === BRACE_O ? BRACE_C : code === BRACKET_O ? BRACKET_C : 0

	if (closer === 0 || val.charCodeAt(val.length - 1) !== closer) return

	try {
		const p = JSON.parse(val)
		if (p) return p
	} catch {}
}

function resolveValue(entries: FormDataEntryValue[]): unknown {
	const length = entries.length

	if (length === 1) {
		const v = entries[0]
		return typeof v === 'string' ? (tryParseJson(v) ?? v) : v
	}

	let jsonObj: Record<string, unknown> | undefined
	let files: File[] | undefined
	const result = new Array<unknown>(length)

	for (let i = 0; i < length; i++) {
		const e = entries[i]
		if (typeof e === 'string') {
			const parsed = tryParseJson(e)
			if (jsonObj === undefined && parsed && !isArray(parsed))
				jsonObj = parsed as Record<string, unknown>
			result[i] = parsed ?? e
		} else {
			if (HAS_FILE && e instanceof File) (files ??= []).push(e)
			result[i] = e
		}
	}

	if (files && jsonObj) {
		if (files.length === 1 && !('file' in jsonObj)) jsonObj.file = files[0]
		else if (!('files' in jsonObj)) jsonObj.files = files
		return jsonObj
	}

	return result
}

function setNested(
	body: Record<string, unknown>,
	path: string,
	value: unknown,
	budget: { left: number }
) {
	let current: any = body
	let i = 0
	let depth = 0
	const len = path.length
	const cc = (p: number) => path.charCodeAt(p)

	while (i < len) {
		if (++depth > MAX_NESTING) return
		let key: string | number

		if (cc(i) === BRACKET_O) {
			const ch2 = cc(++i)

			if (ch2 === QUOTE_1 || ch2 === QUOTE_2) {
				const start = ++i
				while (i < len && cc(i) !== ch2) i++
				key = path.slice(start, i)
				i += 2 // skip quote + ]
			} else {
				const start = i
				let allDigits = i < len
				while (i < len && cc(i) !== BRACKET_C) {
					if (!isDigit(cc(i))) allDigits = false
					i++
				}

				const segment = path.slice(start, i)
				key = allDigits ? +segment : segment
				i++ // skip ]
			}
		} else {
			const start = i
			while (i < len) {
				const c = cc(i)
				// `[]` names no index and stays part of the name, as in 1.x
				if (c === DOT || (c === BRACKET_O && cc(i + 1) !== BRACKET_C))
					break
				i++
			}
			key = path.slice(start, i)
		}

		if (cc(i) === DOT) i++

		if (typeof key === 'string' && dangerousKeys.has(key)) return

		// skip any out-of-order/sparse index
		if (
			isArray(current) &&
			!(
				typeof key === 'number' &&
				Number.isInteger(key) &&
				key >= 0 &&
				key <= current.length
			)
		)
			return

		if (i >= len) {
			current[key] = value
			return
		}

		const existing = current[key]
		if (
			existing &&
			typeof existing === 'object' &&
			(!HAS_FILE || !(existing instanceof File))
		) {
			current = existing
			continue
		}
		if (typeof existing === 'string') {
			const parsed = tryParseJson(existing)
			if (parsed && !isArray(parsed)) {
				current = current[key] = parsed
				continue
			}
		}
		if (--budget.left < 0) return
		current = current[key] =
			cc(i) === BRACKET_O && isDigit(cc(i + 1)) ? [] : new EmptyObject()
	}
}

export function formDataToObject(form: FormData): Record<string, unknown> {
	const body: Record<string, unknown> = new EmptyObject()

	let grouped: Map<string, FormDataEntryValue[]> | undefined
	form.forEach((value, key) => {
		const list = (grouped ??= new Map()).get(key)
		if (list) list.push(value)
		else grouped!.set(key, [value])
	})

	if (!grouped) return body

	const budget = { left: MAX_NESTED_NODES }
	for (const [key, entries] of grouped) {
		if (HAS_NESTING.test(key) && !UNNAMED_LIST.test(key))
			setNested(body, key, resolveValue(entries), budget)
		else if (!(key in body)) body[key] = resolveValue(entries)
	}

	return body
}
