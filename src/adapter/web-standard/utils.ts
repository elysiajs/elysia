import { dangerousKeys } from '../../constants'
import { EmptyObject, isArray, isStr } from '../../utils'

type FormDataEntryValue = string | File

const HAS_FILE = typeof File !== 'undefined'
const isFile = (v: unknown): v is File => HAS_FILE && v instanceof File
const HAS_NESTING = /[.[]/
// a `[]` with no name before it to be part of: `filter[tags][]`
const UNNAMED_LIST = /(?:^|[.\]])\[\]/
const MAX_NESTING = 64
const MAX_NESTED_NODES = 100_000
const isDigit = (c: number) => c >= 48 && c <= 57

function tryParseJson(
	val: string
): Record<string, unknown> | unknown[] | undefined {
	const code = val.charCodeAt(0)
	const closer = code === 123 ? 125 : code === 91 ? 93 : 0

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
		return isStr(v) ? (tryParseJson(v) ?? v) : v
	}

	let jsonObj: Record<string, unknown> | undefined
	let files: File[] | undefined
	const result = new Array<unknown>(length)

	for (let i = 0; i < length; i++) {
		const e = entries[i]
		if (isStr(e)) {
			const parsed = tryParseJson(e)
			if (jsonObj === undefined && parsed && !isArray(parsed))
				jsonObj = parsed as Record<string, unknown>
			result[i] = parsed ?? e
		} else {
			if (isFile(e)) (files ??= []).push(e)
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

		if (cc(i) === 91) {
			const ch2 = cc(++i)

			if (ch2 === 39 || ch2 === 34) {
				const start = ++i
				while (i < len && cc(i) !== ch2) i++
				key = path.slice(start, i)
				i += 2 // skip quote + ]
			} else {
				const start = i
				let allDigits = i < len
				while (i < len && cc(i) !== 93) {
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
				if (c === 46 || (c === 91 && cc(i + 1) !== 93)) break
				i++
			}
			key = path.slice(start, i)
		}

		if (cc(i) === 46) i++

		if (isStr(key) && dangerousKeys.has(key)) return

		// skip any out-of-order/sparse index
		if (
			isArray(current) &&
			(typeof key !== 'number' || key > current.length)
		)
			return

		if (i >= len) {
			current[key] = value
			return
		}

		const existing = current[key]
		if (existing && typeof existing === 'object' && !isFile(existing)) {
			current = existing
			continue
		}
		if (isStr(existing)) {
			const parsed = tryParseJson(existing)
			if (parsed && !isArray(parsed)) {
				current = current[key] = parsed
				continue
			}
		}
		if (--budget.left < 0) return
		current = current[key] =
			cc(i) === 91 && isDigit(cc(i + 1)) ? [] : new EmptyObject()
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
