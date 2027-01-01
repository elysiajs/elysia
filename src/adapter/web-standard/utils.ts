import { dangerousKeys } from '../../constants'
import { EmptyObject, isArray, isStr } from '../../utils'

type FormDataEntryValue = string | File

const HAS_FILE = typeof File !== 'undefined'
const isFile = (v: unknown): v is File => HAS_FILE && v instanceof File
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

type NestedPathSegment = string | number

/**
 * Parse a nested FormData key without mutating the destination object.
 *
 * A malformed path is kept as a literal key by the caller. Requiring a
 * complete path before insertion prevents malformed aliases such as
 * `[currency]` and `currency.` from resolving to `currency`.
 */
function parseNestedPath(path: string): NestedPathSegment[] | undefined {
	if (!path.includes('.') && !path.includes('[')) return

	const len = path.length
	const segments: NestedPathSegment[] = []
	let i = 0

	const parseBareSegment = (): string | undefined => {
		const start = i
		while (i < len) {
			const c = path.charCodeAt(i)

			if (c === 46 || c === 91 || c === 93) {
				// Preserve the established `name[]` literal-key syntax, but
				// only when the empty brackets terminate this bare segment.
				if (c === 91 && path.charCodeAt(i + 1) === 93) {
					i += 2
					continue
				}

				break
			}

			i++
		}

		if (i === start) return
		return path.slice(start, i)
	}

	// A nested path must start with a non-empty bare property name.
	const root = parseBareSegment()
	if (root === undefined) return
	segments.push(root)
	if (segments.length > MAX_NESTING) return

	while (i < len) {
		const c = path.charCodeAt(i)

		if (c === 46) {
			i++
			const segment = parseBareSegment()
			if (segment === undefined) return
			segments.push(segment)
			if (segments.length > MAX_NESTING) return
			continue
		}

		if (c !== 91) return
		i++

		const quote = path.charCodeAt(i)
		if (quote === 39 || quote === 34) {
			i++
			const start = i
			while (i < len && path.charCodeAt(i) !== quote) i++
			if (i >= len || i === start) return

			const segment = path.slice(start, i)
			i++
			if (path.charCodeAt(i) !== 93) return
			i++
			segments.push(segment)
			if (segments.length > MAX_NESTING) return
			continue
		}

		const start = i
		const numeric = isDigit(path.charCodeAt(i))
		while (i < len && path.charCodeAt(i) !== 93) {
			const code = path.charCodeAt(i)
			if (code === 46 || code === 91 || code === 39 || code === 34) return
			if (numeric && !isDigit(code)) return
			i++
		}

		if (i === start || i >= len) return
		const segment = path.slice(start, i)
		i++

		if (numeric) {
			const index = Number(segment)
			if (!Number.isSafeInteger(index)) return
			segments.push(index)
		} else segments.push(segment)
		if (segments.length > MAX_NESTING) return
	}

	// A plain key or a root-level `name[]` is not a nested path.
	if (segments.length < 2) return
	return segments
}

function setNested(
	body: Record<string, unknown>,
	path: NestedPathSegment[],
	value: unknown,
	budget: { left: number }
) {
	// Validate every property before creating or mutating any containers.
	for (const key of path) if (isStr(key) && dangerousKeys.has(key)) return

	let current: any = body

	for (let i = 0; i < path.length; i++) {
		const key = path[i]

		// Only contiguous array indices are accepted. This also prevents
		// attacker-controlled sparse indices from amplifying memory usage.
		if (
			isArray(current) &&
			(typeof key !== 'number' || key > current.length)
		)
			return

		if (i === path.length - 1) {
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
			typeof path[i + 1] === 'number' ? [] : new EmptyObject()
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
		const path = parseNestedPath(key)
		if (path) setNested(body, path, resolveValue(entries), budget)
		else if (!(key in body)) body[key] = resolveValue(entries)
	}

	return body
}
