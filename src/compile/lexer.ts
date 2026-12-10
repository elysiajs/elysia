// Returns the index just past the closing quote
export function skipString(src: string, start: number): number {
	const quote = src[start]
	let i = start + 1

	while (i < src.length) {
		const ch = src[i]
		if (ch === '\\') {
			i += 2
			continue
		}

		if (ch === quote) return i + 1
		if (quote === '`' && ch === '$' && src[i + 1] === '{') {
			// skip balanced `${ ... }`
			let depth = 1
			i += 2

			while (i < src.length && depth > 0) {
				const c = src[i]
				if (c === '"' || c === "'" || c === '`') {
					i = skipString(src, i)
					continue
				}

				if (c === '{') depth++
				else if (c === '}') depth--

				i++
			}

			continue
		}

		i++
	}

	return i
}

// Single-pass token scanner, shared by sucrose and derive key extraction
export interface ScanToken {
	// identifier, string or punctuator
	k: 'i' | 's' | 'p'
	value: string
	// source offset of the token's first character (a string's opening quote)
	at: number
}

const prefixKeywords = new Set(
	'await case delete do else extends in instanceof new of return throw typeof void yield'.split(
		' '
	)
)

// JS `\s` is exactly WhiteSpace + LineTerminator, NBSP / BOM / U+2028 included
const isSpace = (char: number) =>
	char === 32 ||
	(char >= 9 && char <= 13) ||
	(char >= 128 && /\s/.test(String.fromCharCode(char)))

const isIdentifierStart = (char: number) =>
	(char >= 65 && char <= 90) ||
	(char >= 97 && char <= 122) ||
	char === 36 ||
	char === 95 ||
	(char >= 128 && !isSpace(char))

const isDigit = (char: number) => char >= 48 && char <= 57
const isNL = (char: number) => char === 10 || char === 13

const isIdentifierPart = (char: number) =>
	isIdentifierStart(char) || isDigit(char)

const isMemberOp = (t: ScanToken) =>
	t.k === 'p' && (t.value === '.' || t.value === '?.' || t.value === '#')

// whether a `(` opens an `if` / `while` / `for` / `with` header. Kept out of
// scanTokens and never reading a negative index: either makes JSC run the
// whole scan loop on a slow path
function opensControlHeader(tokens: ScanToken[]) {
	let keyword = tokens.length - 1
	// `for await (`
	if (
		keyword > 0 &&
		tokens[keyword].value === 'await' &&
		tokens[keyword - 1].value === 'for'
	)
		keyword--
	if (keyword < 0) return false

	const { k, value: v } = tokens[keyword]
	if (
		k !== 'i' ||
		(v !== 'if' && v !== 'while' && v !== 'for' && v !== 'with')
	)
		return false

	if (keyword === 0) return true

	// but not the property `x.if(`
	return !isMemberOp(tokens[keyword - 1])
}

export function scanTokens(source: string): ScanToken[] | undefined {
	const tokens: ScanToken[] = []
	let index = 0
	let canEndExpression = false

	// per open `(`: a control header's `)` does not end an expression
	const headerParens: boolean[] = []

	const cc = (i: number) => source.charCodeAt(i)
	const prev = () => (tokens.length ? tokens[tokens.length - 1] : undefined)

	// decodes `\u{…}` / `\uXXXX` at `index`, advancing `index` past it
	const readUnicodeEscape = (): string | undefined => {
		index += 2
		let hex: string
		if (cc(index) === 123) {
			const end = source.indexOf('}', index + 1)
			if (end === -1) return
			hex = source.slice(index + 1, end)
			index = end + 1
		} else {
			hex = source.slice(index, index + 4)
			if (hex.length !== 4) return
			index += 4
		}

		if (!/^[\da-fA-F]+$/.test(hex)) return
		const codePoint = Number.parseInt(hex, 16)
		if (codePoint > 0x10ffff) return

		return String.fromCodePoint(codePoint)
	}

	const scanCode = (templateExpression = false) => {
		let templateDepth = 0

		while (index < source.length) {
			const char = cc(index)

			if (isSpace(char)) {
				index++
				continue
			}

			if (char === 92 && cc(index + 1) !== 117) return false

			if (char === 47) {
				const next = cc(index + 1)
				if (next === 47) {
					index += 2
					while (
						index < source.length &&
						cc(index) !== 10 &&
						cc(index) !== 13 &&
						cc(index) !== 0x2028 &&
						cc(index) !== 0x2029
					)
						index++
					continue
				}
				if (next === 42) {
					const end = source.indexOf('*/', index + 2)
					if (end === -1) return false
					index = end + 2
					continue
				}

				if (!canEndExpression) {
					// `of` / `await` / `yield` may be plain identifiers, so
					// `of / 2` may be a division: unprovable
					const previous = prev()
					if (
						previous?.k === 'i' &&
						(previous.value === 'of' ||
							previous.value === 'await' ||
							previous.value === 'yield')
					)
						return false

					index++
					let escaped = false
					let characterClass = false
					let closed = false
					while (index < source.length) {
						const regexChar = cc(index++)
						if (escaped) {
							escaped = false
							continue
						}

						if (regexChar === 92) {
							escaped = true
							continue
						}

						if (regexChar === 91) characterClass = true
						else if (regexChar === 93) characterClass = false
						else if (regexChar === 47 && !characterClass) {
							closed = true
							break
						} else if (isNL(regexChar)) return false
					}

					if (!closed) return false

					while (isIdentifierPart(cc(index))) index++

					canEndExpression = true
					continue
				}

				// after a block `}` a `/` starts a regex, after an object
				// literal it divides: unprovable. So after a line break, which
				// may end `let x` or `break`
				const previous = prev()

				if (
					(previous?.k === 'p' && previous.value === '}') ||
					(previous?.k === 'i' &&
						/[\n\r\u2028\u2029]/.test(
							source.slice(previous.at, index)
						))
				)
					return false

				tokens.push({ k: 'p', value: '/', at: index })
				index++
				canEndExpression = false
				continue
			}

			if (char === 34 || char === 39) {
				const quote = char
				const start = ++index
				let escaped = false

				while (index < source.length) {
					const stringChar = cc(index)
					if (escaped) escaped = false
					else if (stringChar === 92) escaped = true
					else if (stringChar === quote) break
					else if (isNL(stringChar)) return false
					index++
				}

				if (index >= source.length) return false

				tokens.push({
					k: 's',
					value: source.slice(start, index),
					at: start - 1
				})
				index++
				canEndExpression = true

				continue
			}

			if (char === 96) {
				index++
				let closed = false
				while (index < source.length) {
					const templateChar = cc(index)
					if (templateChar === 92) {
						index += 2
						continue
					}

					if (templateChar === 96) {
						index++
						closed = true
						break
					}

					if (templateChar === 36 && cc(index + 1) === 123) {
						index += 2
						canEndExpression = false
						if (!scanCode(true)) return false
						continue
					}

					index++
				}

				if (!closed) return false
				canEndExpression = true

				continue
			}

			if (
				isIdentifierStart(char) ||
				(char === 92 && cc(index + 1) === 117)
			) {
				const start = index
				let decoded: string | undefined
				if (char === 92) {
					const ch = readUnicodeEscape()
					if (ch === undefined) return false
					decoded = ch
				} else index++

				while (index < source.length) {
					const identifierChar = cc(index)
					if (isIdentifierPart(identifierChar)) {
						if (decoded !== undefined) decoded += source[index]
						index++
						continue
					}

					if (identifierChar === 92 && cc(index + 1) === 117) {
						decoded ??= source.slice(start, index)
						const ch = readUnicodeEscape()
						if (ch === undefined) return false
						decoded += ch
						continue
					}
					break
				}

				const value = decoded ?? source.slice(start, index)

				// a keyword after `.` / `?.` / `#` is a property name:
				// `x.in / 2`, `this.#in / 2`
				canEndExpression = !prefixKeywords.has(value)
				if (!canEndExpression && tokens.length)
					canEndExpression = isMemberOp(tokens[tokens.length - 1])
				tokens.push({ k: 'i', value, at: start })

				continue
			}

			// `.5` is a number, not a `.` that makes the next keyword a
			// property name: `x = .5 \n return /a*/`
			const leadingDot = char === 46 && isDigit(cc(index + 1))
			if (isDigit(char) || leadingDot) {
				index++
				while (isIdentifierPart(cc(index))) index++
				// the fraction, so `1./2` stays a division
				if (!leadingDot && cc(index) === 46) {
					index++
					while (isIdentifierPart(cc(index))) index++
				}
				canEndExpression = true
				continue
			}

			if (templateExpression) {
				if (char === 123) templateDepth++
				else if (char === 125) {
					if (templateDepth === 0) {
						index++
						return true
					}
					templateDepth--
				}
			}

			let value = source[index]
			const pair = source.slice(index, index + 2)
			const triple = source.slice(index, index + 3)

			if (triple === '...') value = triple
			else if (
				pair === '?.' ||
				pair === '=>' ||
				pair === '++' ||
				pair === '--'
			)
				value = pair

			if (value === '(') headerParens.push(opensControlHeader(tokens))

			tokens.push({ k: 'p', value, at: index })
			index += value.length

			if (value !== '++' && value !== '--')
				canEndExpression =
					(value === ')' && !headerParens.pop()) ||
					value === ']' ||
					value === '}'
		}

		return !templateExpression
	}

	return scanCode() ? tokens : undefined
}
