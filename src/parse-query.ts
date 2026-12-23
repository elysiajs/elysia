import decodeComponent from 'deuri'
import { EmptyObject } from './utils'

// bit flags
const KEY_HAS_PLUS = 1
const KEY_NEEDS_DECODE = 2
const VALUE_HAS_PLUS = 4
const VALUE_NEEDS_DECODE = 8

function splitRawParts(raw: string, flags: number) {
	const parts = raw.split(',')
	if (flags & VALUE_NEEDS_DECODE)
		for (let i = 0; i < parts.length; i++)
			parts[i] = decodeComponent(parts[i]) ?? parts[i]

	return parts
}

function scanQuery(
	input: string,
	startIndex: number,
	multi: boolean,
	array?: { [key: string]: 1 },
	object?: { [key: string]: 1 }
) {
	const result = new EmptyObject()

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
	const result = new EmptyObject() as Record<string, string>
	if (startIndex === -1) return result

	if (array || object || multi)
		return scanQuery(input, startIndex, multi, array, object)

	const end = input.length
	let start = startIndex + 1
	let equal = -1

	for (let i = start; i < end; i++) {
		const code = input.charCodeAt(i)

		// '&'
		if (code === 38) {
			if (equal !== -1)
				result[input.slice(start, equal)] = input.slice(equal + 1, i)
			else if (i > start) result[input.slice(start, i)] = ''

			start = i + 1
			equal = -1
		}
		// '='
		else if (code === 61) {
			if (equal === -1) equal = i
		}
		// '%', '+'
		else if (code === 37 || code === 43)
			return scanQuery(input, startIndex, false)
	}

	if (equal !== -1) result[input.slice(start, equal)] = input.slice(equal + 1)
	else if (end > start) result[input.slice(start)] = ''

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

	const keySlice = input.slice(startingIndex + 1, effectiveEqualityIndex)

	let finalKey = keySlice
	if (flags & KEY_HAS_PLUS) finalKey = finalKey.replace(/\+/g, ' ')
	if (flags & KEY_NEEDS_DECODE)
		finalKey = decodeComponent(finalKey) || finalKey

	let rawValue = ''
	let finalValue = ''
	if (hasBothKeyValuePair) {
		rawValue = input.slice(equalityIndex + 1, endIndex)
		if (flags & VALUE_HAS_PLUS) rawValue = rawValue.replace(/\+/g, ' ')
		finalValue =
			flags & VALUE_NEEDS_DECODE
				? decodeComponent(rawValue) || rawValue
				: rawValue
	}

	if (array?.[finalKey]) {
		const currentValue = result[finalKey]
		const isObject = object?.[finalKey]

		const rawBracket =
			rawValue.charCodeAt(0) === 91 &&
			rawValue.charCodeAt(rawValue.length - 1) === 93
		const decodedBracket =
			!rawBracket &&
			finalValue.charCodeAt(0) === 91 &&
			(finalValue as string).charCodeAt(
				(finalValue as string).length - 1
			) === 93

		if (rawBracket || decodedBracket) {
			// 'ids=[]' is an explicit empty array, not ['']
			let toBracketArray: any
			if (rawBracket)
				toBracketArray =
					rawValue.length === 2
						? []
						: splitRawParts(rawValue.slice(1, -1), flags)
			else {
				const inner = (finalValue as string).slice(1, -1)
				toBracketArray = inner === '' ? [] : inner.split(',')
			}

			if (isObject)
				try {
					finalValue = JSON.parse(finalValue) as any
				} catch {
					finalValue = toBracketArray
				}
			else finalValue = toBracketArray

			if (currentValue === undefined) result[finalKey] = finalValue
			else if (Array.isArray(currentValue))
				for (let i = 0; i < finalValue.length; i++)
					currentValue.push(finalValue[i])
			else {
				result[finalKey] = finalValue
				result[finalKey].unshift(currentValue)
			}
		} else {
			if (isObject && finalValue.charCodeAt(0) === 123) {
				try {
					finalValue = JSON.parse(finalValue) as any
				} catch {}
			} else if (!isObject && rawValue.indexOf(',') !== -1)
				finalValue = splitRawParts(rawValue, flags) as any

			if (currentValue === undefined) {
				result[finalKey] = Array.isArray(finalValue)
					? finalValue
					: [finalValue]
			} else if (Array.isArray(finalValue))
				for (let i = 0; i < finalValue.length; i++)
					currentValue.push(finalValue[i])
			else currentValue.push(finalValue)
		}
	} else if (object?.[finalKey] && finalValue.charCodeAt(0) === 123) {
		try {
			result[finalKey] = JSON.parse(finalValue)
		} catch {
			result[finalKey] = finalValue
		}
	} else if (multi) {
		const currentValue = result[finalKey]
		if (currentValue === undefined) result[finalKey] = finalValue
		else if (Array.isArray(currentValue)) currentValue.push(finalValue)
		else result[finalKey] = [currentValue, finalValue]
	} else {
		result[finalKey] = finalValue
	}
}
