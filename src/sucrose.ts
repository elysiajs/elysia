import { fnv1a, evictOldestHalf } from './utils'
import { getCompilerSession } from './compile/aot'
import { scanTokens, type ScanToken } from './compile/lexer'
import { declaredInference } from './declared-inference'

import type { Handler, AppHook } from './types'

export { declaredInference }

export namespace Sucrose {
	export interface Inference {
		query: boolean
		headers: boolean
		body: boolean
		cookie: boolean
		set: boolean
		route: boolean
		afterResponse?: boolean
	}

	export type LifeCycle = Partial<AppHook>
}

const allAccessed = Object.freeze({
	query: true,
	headers: true,
	body: true,
	cookie: true,
	set: true,
	route: true,
	afterResponse: true
})

const isAllAccessed = (i: Sucrose.Inference) =>
	i.query &&
	i.headers &&
	i.body &&
	i.cookie &&
	i.set &&
	i.route &&
	i.afterResponse

const DEFAULT_CACHE_LIMIT = 1024

type SourceCache = Map<
	number,
	{ content: string; inference: Sucrose.Inference }
>

const globalSourceCache: SourceCache = new Map()

let functionCaches = new WeakMap<Function, Sucrose.Inference>()

export function clearSucroseCache() {
	globalSourceCache.clear()
	getCompilerSession()?.sucroseCache.clear()
	functionCaches = new WeakMap()
}

export const mergeInference = (
	a: Sucrose.Inference,
	b: Sucrose.Inference
): Sucrose.Inference => ({
	body: a.body || b.body,
	cookie: a.cookie || b.cookie,
	headers: a.headers || b.headers,
	query: a.query || b.query,
	set: a.set || b.set,
	route: a.route || b.route,
	...(a.afterResponse || b.afterResponse ? { afterResponse: true } : {})
})

const defaultSucrose = (): Sucrose.Inference => ({
	query: false,
	headers: false,
	body: false,
	cookie: false,
	set: false,
	route: false
})

const emptyInference = Object.freeze(defaultSucrose())

// every line terminator automatic semicolon insertion ends a statement on
const lineBreak = /[\n\r\u2028\u2029]/

const channel = (value: string): keyof Sucrose.Inference | undefined => {
	switch (value) {
		case 'query':
		case 'headers':
		case 'body':
		case 'cookie':
		case 'set':
		case 'route':
			return value
		case 'defer':
			return 'afterResponse'
	}
}

function computedDestructuringChannel<K extends string>(
	tokens: ScanToken[],
	index: number,
	channelOf: (value: string) => K | undefined
): false | K {
	const property = tokens[index + 1]

	return (
		(property?.k === 's' &&
			!property.value.includes('\\') &&
			tokens[index + 2]?.value === ']' &&
			channelOf(property.value.slice(1))) ||
		false
	)
}

// built-in context and WebSocket methods: none reads the context via `this`
const thisFreeMembers = new Set(
	'status problem redirect send publish subscribe unsubscribe close'.split(
		' '
	)
)

/**
 * @internal Which `channelOf`-mapped members of a function's first parameter
 * the function may read, or `null` when any member may be read. A `call`
 * member the mapper leaves out is a method that may read the context via `this`
 */
export function inferParameterReads<K extends string>(
	source: string,
	channelOf: (value: string, call?: boolean) => K | undefined,
	// bail on any alias made by `=`: the scan does not follow it through a
	// member store, a forward use or an assignment inside an expression
	strict = false
): Set<K> | null {
	if (
		!source ||
		source.includes('[native code]') ||
		source.trimStart().startsWith('class')
	)
		return null

	let tokens: ScanToken[] | undefined
	try {
		tokens = scanTokens(source)
	} catch {
		return null
	}

	if (!tokens?.length) return null

	// a string keeps its quote, so `"]"` never reads as the delimiter `]`
	for (const token of tokens)
		if (token.k === 's') token.value = `"${token.value}`

	const keys = new Set<K>()
	const isCall = (at: number, grouped: boolean) => {
		while (grouped && tokens[at]?.value === ')') at++

		return (
			tokens[at]?.value === '(' ||
			(tokens[at]?.value === '?.' && tokens[at + 1]?.value === '(') ||
			/^[^\s}`]*\s*`/.test(
				source
					.slice(tokens[at - 1].at + 1, tokens[at]?.at)
					.replace(/\\u\{\w*\}|\/\*[\s\S]*?\*\/|\/\/.*/g, '')
			)
		)
	}

	// a quoted key, or a number, which the scan drops: `{ 0: a }` is `{ : a }`
	const isOpaqueKey = (at: number) =>
		tokens[at].value === ':' &&
		tokens[at - 1]?.k !== 'i' &&
		tokens[at - 1]?.value !== ']'

	let arrow = -1
	const callableStart = tokens[0].value === 'async' ? 1 : 0
	if (tokens[callableStart]?.value !== 'function') {
		let parentheses = 0
		let brackets = 0
		let braces = 0
		for (let i = callableStart; i < tokens.length; i++) {
			const value = tokens[i].value
			if (value === '(') parentheses++
			else if (value === ')') parentheses--
			else if (value === '[') brackets++
			else if (value === ']') brackets--
			else if (value === '{') {
				if (parentheses === 0 && brackets === 0 && braces === 0) break
				braces++
			} else if (value === '}') braces--
			else if (
				value === '=>' &&
				parentheses === 0 &&
				brackets === 0 &&
				braces === 0
			) {
				arrow = i
				break
			}
		}
	}

	let parameterStart = -1
	let parameterEnd = -1
	let bodyStart = -1
	if (arrow !== -1) {
		bodyStart = arrow + 1
		if (tokens[arrow - 1]?.value === ')') {
			let depth = 1
			for (let i = arrow - 2; i >= 0; i--) {
				if (tokens[i].value === ')') depth++
				else if (tokens[i].value === '(' && --depth === 0) {
					parameterStart = i + 1
					parameterEnd = arrow - 1
					break
				}
			}
		} else {
			parameterStart = arrow - 1
			parameterEnd = arrow
		}
	} else {
		// a computed method name `[f(a)](c)` holds a `(` before the parameters
		let brackets = 0
		for (let i = 0; i < tokens.length; i++) {
			const value = tokens[i].value
			if (value === '[') brackets++
			else if (value === ']') brackets--
			else if (value === '(' && brackets === 0) {
				parameterStart = i + 1
				let depth = 1
				for (let j = i + 1; j < tokens.length; j++) {
					if (tokens[j].value === '(') depth++
					else if (tokens[j].value === ')' && --depth === 0) {
						parameterEnd = j
						bodyStart = j + 1
						break
					}
				}
				break
			}
		}
	}

	if (parameterStart < 0 || parameterEnd < parameterStart || bodyStart < 0)
		return null

	const aliases = new Set<string>()
	const first = tokens[parameterStart]
	if (parameterStart === parameterEnd) {
		// A zero-parameter handler cannot name the context except through
		// `arguments`, which is handled conservatively in the body scan
	} else if (first?.k === 'i') aliases.add(first.value)
	else if (first?.value === '{') {
		let depth = 0
		for (let i = parameterStart; i < parameterEnd; i++) {
			const token = tokens[i]
			if (token.value === '{') depth++
			else if (token.value === '}') depth--
			// later parameters (message body, close code) never carry the context
			else if (token.value === ',' && depth === 0) break
			else if (
				token.value === '[' &&
				depth === 1 &&
				(tokens[i - 1]?.value === '{' || tokens[i - 1]?.value === ',')
			) {
				const computed = computedDestructuringChannel(
					tokens,
					i,
					channelOf
				)
				if (computed === false) return null
				keys.add(computed)
			} else if (token.value === '...' && depth === 1) {
				const rest = tokens[i + 1]
				if (rest?.k === 'i') aliases.add(rest.value)
			} else if (depth === 1 && isOpaqueKey(i)) return null
			else if (token.k === 'i' && depth === 1) {
				// `ws` is the WS context's self-reference: `({ ws })` binds
				// the whole context, so channels read through it must count
				if (
					token.value === 'ws' &&
					(tokens[i - 1]?.value === '{' ||
						tokens[i - 1]?.value === ',')
				) {
					const renamed =
						tokens[i + 1]?.value === ':' && tokens[i + 2]?.k === 'i'
							? tokens[i + 2].value
							: token.value
					aliases.add(renamed)
					continue
				}

				if (tokens[i - 1]?.value === ':') continue

				const key = channelOf(token.value)
				if (key) keys.add(key)
			}
		}
	} else return null

	// later default reaches the first through its binding
	let nesting = 0
	let later = false
	for (let i = parameterStart; i < parameterEnd; i++) {
		const { k, value } = tokens[i]
		if (k === 's') continue

		if (value === '(' || value === '[' || value === '{') nesting++
		else if (value === ')' || value === ']' || value === '}') nesting--
		else if (value === ',' && nesting === 0) later = true
		else if (
			k === 'i' &&
			(value === 'arguments' ||
				value === 'eval' ||
				(later && aliases.has(value)))
		)
			return null
	}

	// whether the name at `at` is declared by the statement it is in: `const a = c, b = a` declares
	// `b` too. Only a declarator slot counts; a bracket, `;`, `in` or a line break that could end
	// the statement stops the walk
	const declared = (at: number) => {
		const slot = tokens[at - 1]?.value
		if (
			slot !== ',' &&
			slot !== 'const' &&
			slot !== 'let' &&
			slot !== 'var'
		)
			return false

		for (let j = at - 1, depth = 0; j >= bodyStart; j--) {
			const { value } = tokens[j]
			if (
				!depth &&
				(value === ';' ||
					value === 'in' ||
					(value !== ',' &&
						lineBreak.test(
							source.slice(tokens[j].at, tokens[j + 1].at)
						)))
			)
				return false

			if (value === ')' || value === ']' || value === '}') depth++
			else if (value === '(' || value === '[' || value === '{') {
				if (!depth--) return false
			} else if (
				!depth &&
				(value === 'const' || value === 'let' || value === 'var')
			) {
				const before = tokens[j - 1]?.value
				return before !== '.' && before !== '?.'
			}
		}

		return false
	}

	type Pattern = [
		channels: Set<false | K>,
		rest: string | undefined,
		start: number
	]

	const patterns: Pattern[] = []
	let closedPattern: Pattern | undefined

	for (let i = bodyStart; i < tokens.length; i++) {
		const token = tokens[i]
		if (token.value === '{') {
			patterns.push([new Set(), undefined, i])
			closedPattern = undefined
			continue
		}

		if (token.value === '}') {
			closedPattern = patterns.pop()
			continue
		}

		if (patterns.length) {
			const current = patterns[patterns.length - 1]
			if (
				token.value === '[' &&
				(tokens[i - 1]?.value === '{' || tokens[i - 1]?.value === ',')
			) {
				const computed = computedDestructuringChannel(
					tokens,
					i,
					channelOf
				)
				current[0].add(computed)
			} else if (token.value === '...' && tokens[i + 1]?.k === 'i')
				current[1] = tokens[i + 1].value
			else if (isOpaqueKey(i)) current[0].add(false)
			else if (token.k === 'i' && tokens[i - 1]?.value !== ':') {
				const key = channelOf(token.value)
				if (key) current[0].add(key)
			}
		}

		if (token.value === '=') {
			const right = tokens[i + 1]
			let member = i + 2
			const optional = tokens[member]?.value === '?.'
			if (optional) member++
			if (
				right?.k === 'i' &&
				aliases.has(right.value) &&
				tokens[member]?.value !== '.' &&
				tokens[member]?.value !== '[' &&
				// without a semicolon, the next statement may start right here
				(tokens[member]?.k !== 'i' || !optional)
			) {
				const left = tokens[i - 1]
				if (left?.k === 'i') {
					// only a new local holds the context: a member or an outer variable lets it escape
					const member = tokens[i - 2]?.value
					if (
						strict ||
						member === '.' ||
						member === '?.' ||
						!declared(i - 1)
					)
						return null

					aliases.add(left.value)
				} else if (left?.value === '}' && closedPattern) {
					for (const key of closedPattern[0]) {
						if (key === false) return null
						keys.add(key)
					}

					if (closedPattern[1]) {
						// `({ ...kept } = ctx)` keeps the rest of the context in an outer variable
						if (!declared(closedPattern[2])) return null
						aliases.add(closedPattern[1])
					}
				}
			}

			continue
		}

		if (token.k !== 'i') continue
		// `x.ctx` names a property, not the binding
		const before = tokens[i - 1]?.value
		if (before === '.' || before === '?.') continue
		if (token.value === 'arguments' || token.value === 'eval') return null
		if (!aliases.has(token.value)) continue

		// template boundaries emit no token: in `tag`${c}`.x` the `.x` is
		// on the tag's result, and `c` escapes into `tag`
		if (i + 1 < tokens.length)
			for (let j = token.at + 1; j < tokens[i + 1].at; j++)
				if (source.charCodeAt(j) === 96) return null

		let next = i + 1
		if (tokens[next]?.value === '?.') next++
		if (tokens[next]?.value === '.') next++

		if (tokens[next]?.k === 'i' && next > i + 1) {
			const member = tokens[next].value
			const call = isCall(next + 1, tokens[i - 1]?.value === '(')
			const key = channelOf(member, call)

			if (key) keys.add(key)
			else if (call && !thisFreeMembers.has(member)) return null
			continue
		}

		if (tokens[next]?.value === '[') {
			const property = tokens[next + 1]
			const key =
				property?.k === 's' &&
				!property.value.includes('\\') &&
				channelOf(
					property.value.slice(1),
					isCall(next + 3, tokens[i - 1]?.value === '(')
				)
			if (!key || tokens[next + 2]?.value !== ']') return null

			keys.add(key)
			continue
		}

		if (
			tokens[i - 1]?.value === '=' &&
			(tokens[i - 2]?.k === 'i' || tokens[i - 2]?.value === '}')
		)
			continue

		return null
	}

	return keys
}

// scanned after the handler, in order. `parse` also holds content-type names
const lifeCycleEvents = [
	'request',
	'beforeHandle',
	'parse',
	'error',
	'transform',
	'afterHandle',
	'mapResponse',
	'afterResponse'
] as const

export function sucrose(
	handler: Handler | undefined,
	lifeCycle: Sucrose.LifeCycle | undefined
): Sucrose.Inference {
	let inference: Sucrose.Inference | undefined
	let merged = false

	const events: Handler[] = []
	if (typeof handler === 'function') events.push(handler)
	if (lifeCycle)
		for (const name of lifeCycleEvents) {
			const array = lifeCycle[name] as Handler[] | undefined
			if (array)
				for (let i = 0; i < array.length; i++)
					if (name !== 'parse' || typeof array[i] === 'function')
						events.push(array[i])
		}

	const session = getCompilerSession()
	const sourceCache = session?.external
		? (session.sucroseCache as SourceCache)
		: globalSourceCache

	for (let i = 0; i < events.length; i++) {
		const event = events[i]
		if (!event) continue

		let inferred = functionCaches.get(event as Function)
		if (!inferred) {
			const declared = declaredInference(event)
			if (declared) inferred = declared
			else if (
				typeof event === 'function' &&
				Object.hasOwn(event, 'toString')
			)
				// An own `toString` is a forged source
				inferred = allAccessed
			else {
				const content = event.toString()
				const key = fnv1a(content)
				const cached = sourceCache.get(key)

				if (cached && cached.content === content) {
					inferred = cached.inference
					if (sourceCache.size >= DEFAULT_CACHE_LIMIT) {
						sourceCache.delete(key)
						sourceCache.set(key, cached)
					}
				} else {
					const channels = inferParameterReads(content, channel)
					if (channels) {
						const fresh = defaultSucrose()
						for (const c of channels) fresh[c] = true
						inferred = Object.freeze(fresh)
					} else inferred = allAccessed

					if (sourceCache.size >= DEFAULT_CACHE_LIMIT)
						evictOldestHalf(sourceCache)

					sourceCache.set(key, { content, inference: inferred })
				}
			}

			if (typeof event === 'function') functionCaches.set(event, inferred)
		}

		if (inference) {
			inference = mergeInference(inference, inferred)
			merged = true
		} else inference = inferred

		if (isAllAccessed(inference)) break
	}

	if (!inference) return emptyInference

	// Only a merge creates a new object
	return merged ? Object.freeze(inference) : inference
}
