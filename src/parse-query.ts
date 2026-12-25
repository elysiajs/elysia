import decodeComponent from 'deuri'
import { EmptyObject, create, isArray } from './utils'
import { isBun } from './constants'

const emptyProto = EmptyObject.prototype

function appendMulti(result: Record<string, any>, k: string, v: string) {
	const prev = result[k]
	if (isArray(prev)) prev.push(v)
	else result[k] = [prev, v]
}

// bit flags
const KEY_HAS_PLUS = 1
const KEY_NEEDS_DECODE = 2
const VALUE_HAS_PLUS = 4
const VALUE_NEEDS_DECODE = 8

const isBracket = (s: string) =>
	s.charCodeAt(0) === 91 && s.charCodeAt(s.length - 1) === 93

function tryJson(s: string, fallback: unknown) {
	try {
		return JSON.parse(s)
	} catch {
		return fallback
	}
}

function splitRawParts(raw: string, flags: number) {
	const parts = raw.split(',')
	if (flags & VALUE_NEEDS_DECODE)
		for (let i = 0; i < parts.length; i++)
			parts[i] = decodeComponent(parts[i])

	return parts
}

function scanQuery(
	input: string,
	startIndex: number,
	multi: boolean,
	array?: { [key: string]: 1 },
	object?: { [key: string]: 1 }
) {
	const result = isBun ? create(emptyProto) : new EmptyObject()

	let flags = 0

	const inputLength = input.length
	let startingIndex = startIndex
	let equalityIndex = startingIndex

	for (let i = startIndex + 1; i < inputLength; i++)
		switch (input.charCodeAt(i)) {
			// '&'
			case 38:
				processKeyValuePair(
					input,
					i,
					result,
					startingIndex,
					equalityIndex,
					flags,
					multi,
					array,
					object
				)

				// Reset state variables
				startingIndex = i
				equalityIndex = i
				flags = 0

				break

			// '='
			case 61:
				if (equalityIndex <= startingIndex) equalityIndex = i

				break

			// '+'
			case 43:
				if (equalityIndex > startingIndex) flags |= VALUE_HAS_PLUS
				else flags |= KEY_HAS_PLUS

				break

			// '%'
			case 37:
				if (equalityIndex > startingIndex) flags |= VALUE_NEEDS_DECODE
				else flags |= KEY_NEEDS_DECODE

				break
		}

	// Process the last pair if needed
	if (startingIndex < inputLength)
		processKeyValuePair(
			input,
			inputLength,
			result,
			startingIndex,
			equalityIndex,
			flags,
			multi,
			array,
			object
		)

	return result
}

// Parse query without array. The loop is for a query with nothing to decode,
// inlined because Bun's AOT compiler pays for every call
export function parseQueryFromURL(
	input: string,
	startIndex = input.indexOf('?'),
	array?: { [key: string]: 1 },
	object?: { [key: string]: 1 },
	// a repeated key becomes an array, instead of keeping the last value
	multi = false
): Record<string, string> {
	if (startIndex === -1) return isBun ? create(emptyProto) : new EmptyObject()

	if (array || object)
		return scanQuery(input, startIndex, multi, array, object)

	const result = (
		isBun ? create(emptyProto) : new EmptyObject()
	) as Record<string, string>

	const end = input.length
	let start = startIndex + 1
	let equal = -1

	for (let i = start; i < end; i++) {
		const code = input.charCodeAt(i)

		// '&'
		if (code === 38) {
			if (equal !== -1) {
				const k = input.slice(start, equal)
				const v = input.slice(equal + 1, i)
				if (multi && result[k] !== undefined) appendMulti(result, k, v)
				else result[k] = v
			} else if (i > start) {
				const k = input.slice(start, i)
				if (multi && result[k] !== undefined)
					appendMulti(result, k, '')
				else result[k] = ''
			}

			start = i + 1
			equal = -1
		}
		// '='
		else if (code === 61) {
			if (equal === -1) equal = i
		}
		// '%', '+'
		else if (code === 37 || code === 43)
			return scanQuery(input, startIndex, multi)
	}

	if (equal !== -1) {
		const k = input.slice(start, equal)
		const v = input.slice(equal + 1)
		if (multi && result[k] !== undefined) appendMulti(result, k, v)
		else result[k] = v
	} else if (end > start) {
		const k = input.slice(start)
		if (multi && result[k] !== undefined) appendMulti(result, k, '')
		else result[k] = ''
	}

	return result
}

/**
 * @callback parse
 * @param {string} input
 */
export function parseQuery(input: string) {
	return scanQuery(input, -1, true) as Record<string, string | string[]>
}

// Module scope: nested in the parser, it closed over the loop state and cost a
// scope + closure allocation per parse
function processKeyValuePair(
	input: string,
	endIndex: number,
	result: Record<string, any>,
	startingIndex: number,
	equalityIndex: number,
	flags: number,
	multi: boolean,
	array?: { [key: string]: 1 },
	object?: { [key: string]: 1 }
) {
	const hasBothKeyValuePair = equalityIndex > startingIndex
	const effectiveEqualityIndex = hasBothKeyValuePair
		? equalityIndex
		: endIndex

	// Skip processing if key is empty
	if (!hasBothKeyValuePair && effectiveEqualityIndex === startingIndex + 1)
		return

	let finalKey = input.slice(startingIndex + 1, effectiveEqualityIndex)
	if (flags & KEY_HAS_PLUS) finalKey = finalKey.replace(/\+/g, ' ')
	if (flags & KEY_NEEDS_DECODE) finalKey = decodeComponent(finalKey)

	let rawValue = ''
	let finalValue = ''
	if (hasBothKeyValuePair) {
		rawValue = input.slice(equalityIndex + 1, endIndex)
		if (flags & VALUE_HAS_PLUS) rawValue = rawValue.replace(/\+/g, ' ')
		finalValue =
			flags & VALUE_NEEDS_DECODE ? decodeComponent(rawValue) : rawValue
	}

	if (array?.[finalKey]) {
		const currentValue = result[finalKey]
		const isObject = object?.[finalKey]
		const rawBracket = isBracket(rawValue)
		let items: any

		if (
			rawBracket ||
			(finalValue !== rawValue && isBracket(finalValue))
		) {
			// 'ids=[]' is an explicit empty array, not ['']
			items = isObject ? tryJson(finalValue, null) : null
			if (items === null)
				items = rawBracket
					? rawValue.length === 2
						? []
						: splitRawParts(rawValue.slice(1, -1), flags)
					: finalValue.length === 2
						? []
						: finalValue.slice(1, -1).split(',')
		} else if (isObject && finalValue.charCodeAt(0) === 123)
			items = tryJson(finalValue, finalValue)
		else if (!isObject && rawValue.indexOf(',') !== -1)
			items = splitRawParts(rawValue, flags)
		else items = finalValue

		if (currentValue === undefined)
			result[finalKey] = isArray(items) ? items : [items]
		else if (isArray(items))
			for (let i = 0; i < items.length; i++) currentValue.push(items[i])
		else currentValue.push(items)
	} else if (object?.[finalKey] && finalValue.charCodeAt(0) === 123)
		result[finalKey] = tryJson(finalValue, finalValue)
	else if (multi) {
		const currentValue = result[finalKey]
		if (currentValue === undefined) result[finalKey] = finalValue
		else if (isArray(currentValue)) currentValue.push(finalValue)
		else result[finalKey] = [currentValue, finalValue]
	} else result[finalKey] = finalValue
}
