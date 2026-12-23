import { fnv1a, evictOldestHalf } from './utils'
import { routeEvents } from './constants'
import { getCompilerSession } from './compile/aot'
import { scanTokens, type ScanToken } from './compile/lexer'
import {
	declaredInference,
	defaultInference,
	inferenceKeys
} from './declared-inference'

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
		/** may read `path` or `request`, or hold the whole context */
		url?: boolean
	}

	export type LifeCycle = Partial<AppHook>
}

const allAccessed = Object.freeze(defaultInference(true))

const isAllAccessed = (i: Sucrose.Inference) => inferenceKeys.every((k) => i[k])

const DEFAULT_CACHE_LIMIT = 1024

type SourceCache = Map<
	number,
	{ content: string; inference: Sucrose.Inference }
>

const globalSourceCache: SourceCache = new Map()

let functionCaches = new WeakMap<Function, Sucrose.Inference>()
let socketCaches = new WeakMap<Function, Sucrose.Inference>()

export function clearSucroseCache() {
	globalSourceCache.clear()
	getCompilerSession()?.sucroseCache.clear()
	functionCaches = new WeakMap()
	socketCaches = new WeakMap()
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
	...(a.afterResponse || b.afterResponse ? { afterResponse: true } : {}),
	...(a.url || b.url ? { url: true } : {})
})

const emptyInference = Object.freeze(defaultInference())

// every line terminator automatic semicolon insertion ends a statement on
const lineBreak = /[\n\r\u2028\u2029]/

const directChannels = new Set<string>(inferenceKeys.slice(0, 6))

const channel = (value: string): keyof Sucrose.Inference | undefined =>
	value === 'defer'
		? 'afterResponse'
		: value === 'path' ||
			  value === 'request' ||
			  value === 'qi' ||
			  value === '...'
			? 'url'
			: directChannels.has(value)
				? (value as keyof Sucrose.Inference)
				: undefined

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

// the context's own methods: none reads the context via `this`
const contextMethods = new Set(['status', 'problem', 'redirect'])

// off a WebSocket route these names are the app's own decorators
const socketMethods = new Set([
	...contextMethods,
	'send',
	'publish',
	'subscribe',
	'unsubscribe',
	'close'
])

/**
 * @internal Which `channelOf`-mapped members of a function's first parameter
 * the function may read, or `null` when any member may be read. A `call`
 * member the mapper leaves out is a method that may read the context via `this`
 */
export function inferParameterReads<K extends string>(
	source: string,
	channelOf: (value: string, call?: boolean) => K | undefined,
	// bail on any alias made by `=`: the scan does not follow it through a
	// member store or an assignment inside an expression
	strict = false,
	isSocket = false
): Set<K> | null {
	if (
		!source ||
		source.includes('[native code]') ||
		source.trimStart().startsWith('class')
	)
		return null

	const thisFreeMembers = isSocket ? socketMethods : contextMethods

	let tokens: ScanToken[] | undefined
	try {
		tokens = scanTokens(source)
	} catch {
		return null
	}

	if (!tokens?.length) return null

	const toks = tokens
	// a string keeps its quote, so `"]"` never reads as the delimiter `]`
	for (const token of toks)
		if (token.k === 's') token.value = `"${token.value}`

	const tv = (i: number) => toks[i]?.value
	const isOpen = (v: string) => v === '(' || v === '[' || v === '{'
	const isClose = (v: string) => v === ')' || v === ']' || v === '}'
	const isDot = (v: string | undefined) => v === '.' || v === '?.'
	const isDecl = (v: string | undefined) =>
		v === 'const' || v === 'let' || v === 'var'

	const keys = new Set<K>()
	const isCall = (at: number, grouped: boolean): boolean =>
		tv(at) === '(' ||
		(tv(at) === '?.' && tv(at + 1) === '(') ||
		/^[^\s}`]*\s*`/.test(
			source
				.slice(toks[at - 1].at + 1, toks[at]?.at)
				.replace(/\\u\{\w*\}|\/\*[\s\S]*?\*\/|\/\/.*/g, '')
		) ||
		// `f(c.m``)`: the tag comes before the `)` it is grouped by
		(grouped && tv(at) === ')' && isCall(at + 1, true))

	// a quoted key, or a number, which the scan drops: `{ 0: a }` is `{ : a }`
	const isOpaqueKey = (at: number) =>
		tv(at) === ':' && toks[at - 1]?.k !== 'i' && tv(at - 1) !== ']'

	const findMatchingParen = (start: number, step: 1 | -1) => {
		const open = step === 1 ? '(' : ')'
		const close = step === 1 ? ')' : '('
		for (let i = start, d = 1; i >= 0 && i < toks.length; i += step) {
			const v = toks[i].value
			if (v === open) d++
			else if (v === close && --d === 0) return i
		}
		return -1
	}

	let arrow = -1
	const callableStart = tv(0) === 'async' ? 1 : 0
	if (tv(callableStart) !== 'function') {
		for (let i = callableStart, depth = 0; i < toks.length; i++) {
			const value = toks[i].value
			if (value === '(' || value === '[') depth++
			else if (isClose(value)) depth--
			else if (value === '{') {
				if (depth === 0) break
				depth++
			} else if (value === '=>' && depth === 0) {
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
		if (tv(arrow - 1) === ')') {
			const p = findMatchingParen(arrow - 2, -1)
			if (p !== -1) {
				parameterStart = p + 1
				parameterEnd = arrow - 1
			}
		} else {
			parameterStart = arrow - 1
			parameterEnd = arrow
		}
	} else {
		// a computed method name `[f(a)](c)` holds a `(` before the parameters
		for (let i = 0, brackets = 0; i < toks.length; i++) {
			const value = toks[i].value
			if (value === '[') brackets++
			else if (value === ']') brackets--
			else if (value === '(' && brackets === 0) {
				parameterStart = i + 1
				const p = findMatchingParen(i + 1, 1)
				if (p !== -1) {
					parameterEnd = p
					bodyStart = p + 1
				}
				break
			}
		}
	}

	if (parameterStart < 0 || parameterEnd < parameterStart || bodyStart < 0)
		return null

	const scanPatternToken = (
		i: number,
		onKey: (key: false | K) => void,
		onRest: (name: string) => void
	) => {
		const token = toks[i]
		const prev = tv(i - 1)
		if (token.value === '[' && (prev === '{' || prev === ','))
			onKey(computedDestructuringChannel(toks, i, channelOf))
		else if (token.value === '...' && toks[i + 1]?.k === 'i') {
			const rest = channelOf('...')
			if (rest) onKey(rest)
			onRest(toks[i + 1].value)
		} else if (isOpaqueKey(i)) onKey(false)
		else if (token.k === 'i' && prev !== ':') {
			const key = channelOf(token.value)
			if (key) onKey(key)
		}
	}

	const aliases = new Set<string>()
	const first = toks[parameterStart]
	if (parameterStart === parameterEnd) {
		// A zero-parameter handler cannot name the context except through
		// `arguments`, which is handled conservatively in the body scan
	} else if (first?.k === 'i') aliases.add(first.value)
	else if (first?.value === '{') {
		let depth = 0
		let opaque = false
		for (let i = parameterStart; i < parameterEnd; i++) {
			const token = toks[i]
			if (token.value === '{') depth++
			else if (token.value === '}') depth--
			// later parameters (message body, close code) never carry the context
			else if (token.value === ',' && depth === 0) break
			else if (depth === 1) {
				// `ws` is the WS context's self-reference: `({ ws })` binds
				// the whole context, so channels read through it must count
				if (
					token.k === 'i' &&
					token.value === 'ws' &&
					(tv(i - 1) === '{' || tv(i - 1) === ',')
				) {
					const renamed =
						tv(i + 1) === ':' && toks[i + 2]?.k === 'i'
							? toks[i + 2].value
							: token.value
					aliases.add(renamed)
					continue
				}

				scanPatternToken(
					i,
					(key) => {
						if (key === false) opaque = true
						else keys.add(key)
					},
					(name) => aliases.add(name)
				)
				if (opaque) return null
			}
		}
	} else return null

	// later default reaches the first through its binding
	let nesting = 0
	let later = false
	for (let i = parameterStart; i < parameterEnd; i++) {
		const { k, value } = toks[i]
		if (k === 's') continue

		if (isOpen(value)) nesting++
		else if (isClose(value)) nesting--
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
		const slot = tv(at - 1)
		if (slot !== ',' && !isDecl(slot)) return false

		for (let j = at - 1, depth = 0; j >= bodyStart; j--) {
			const { value } = toks[j]
			if (
				!depth &&
				(value === ';' ||
					value === 'in' ||
					(value !== ',' &&
						lineBreak.test(
							source.slice(toks[j].at, toks[j + 1].at)
						)))
			)
				return false

			if (isClose(value)) depth++
			else if (isOpen(value)) {
				if (!depth--) return false
			} else if (!depth && isDecl(value)) return !isDot(tv(j - 1))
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

	// a closure above `const x = ctx` may read `x`, and the scan is past it
	const firstUse = new Map<string, number>()

	for (let i = bodyStart; i < toks.length; i++) {
		const token = toks[i]
		if (token.k === 'i' && !isDot(tv(i - 1)) && !firstUse.has(token.value))
			firstUse.set(token.value, i)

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
			scanPatternToken(
				i,
				(key) => current[0].add(key),
				(name) => (current[1] = name)
			)
		}

		if (token.value === '=') {
			const right = toks[i + 1]
			let member = i + 2
			const optional = tv(member) === '?.'
			if (optional) member++
			if (
				right?.k === 'i' &&
				aliases.has(right.value) &&
				tv(member) !== '.' &&
				tv(member) !== '[' &&
				// without a semicolon, the next statement may start right here
				(toks[member]?.k !== 'i' || !optional)
			) {
				const left = toks[i - 1]
				if (left?.k === 'i') {
					// only a new local holds the context: a member or an outer variable lets it escape
					if (
						strict ||
						isDot(tv(i - 2)) ||
						!declared(i - 1) ||
						firstUse.get(left.value)! < i - 1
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
						if (
							!declared(closedPattern[2]) ||
							firstUse.get(closedPattern[1])! < closedPattern[2]
						)
							return null
						aliases.add(closedPattern[1])
					}
				}
			}

			continue
		}

		if (token.k !== 'i') continue
		// `x.ctx` names a property, not the binding
		if (isDot(tv(i - 1))) continue
		if (token.value === 'arguments' || token.value === 'eval') return null
		if (!aliases.has(token.value)) continue

		// template boundaries emit no token: in `tag`${c}`.x` the `.x` is
		// on the tag's result, and `c` escapes into `tag`
		if (i + 1 < toks.length)
			for (let j = token.at + 1; j < toks[i + 1].at; j++)
				if (source.charCodeAt(j) === 96) return null

		let next = i + 1
		if (tv(next) === '?.') next++
		if (tv(next) === '.') next++

		if (toks[next]?.k === 'i' && next > i + 1) {
			const member = toks[next].value
			const call = isCall(next + 1, tv(i - 1) === '(')
			const key = channelOf(member, call)

			if (key) keys.add(key)
			else if (call && !thisFreeMembers.has(member)) return null
			continue
		}

		if (tv(next) === '[') {
			const property = toks[next + 1]
			const key =
				property?.k === 's' &&
				!property.value.includes('\\') &&
				channelOf(
					property.value.slice(1),
					isCall(next + 3, tv(i - 1) === '(')
				)
			if (!key || tv(next + 2) !== ']') return null

			keys.add(key)
			continue
		}

		if (tv(i - 1) === '=' && (toks[i - 2]?.k === 'i' || tv(i - 2) === '}'))
			continue

		return null
	}

	return keys
}

const arrowFunction = /^(async\s*)?(\([^()]*\)|[\w$]+)\s*=>/

function withDeferred(
	source: string,
	channels: Set<keyof Sucrose.Inference> | null
) {
	if (!channels?.has('afterResponse')) return channels

	const tokens = scanTokens(source)!
	let bound = false
	for (let i = 0; i < tokens.length; i++) {
		if (tokens[i].value !== 'defer') continue

		const before = tokens[i - 1]?.value
		const after = tokens[i + 1]?.value

		if (
			!bound &&
			(before === '{' || before === ',') &&
			(after === '}' || after === ',')
		) {
			bound = true
			continue
		}

		if (tokens[i].k !== 'i' || after !== '(') return null

		let end = i + 2
		for (let depth = 1; end < tokens.length; end++) {
			const { k, value } = tokens[end]
			if (k === 's') continue
			if (value === '(') depth++
			else if (value === ')' && --depth === 0) break
		}

		const callback = source
			.slice(tokens[i + 1].at + 1, tokens[end]?.at)
			.trim()

		const reads =
			arrowFunction.test(callback) &&
			inferParameterReads(callback, channel)

		if (!reads) return null

		for (const read of reads) channels.add(read)
	}

	return channels
}

// scanned after the handler, in order. `parse` also holds content-type names
const lifeCycleEvents = ['request', ...routeEvents] as const

export function sucrose(
	handler: Handler | undefined,
	lifeCycle: Sucrose.LifeCycle | undefined,
	isSocket = false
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
	const caches = isSocket ? socketCaches : functionCaches

	for (let i = 0; i < events.length; i++) {
		const event = events[i]
		if (!event) continue

		let inferred = caches.get(event as Function)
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
				const key = fnv1a(content) ^ +isSocket
				const cached = sourceCache.get(key)

				if (cached && cached.content === content) {
					inferred = cached.inference
					if (sourceCache.size >= DEFAULT_CACHE_LIMIT) {
						sourceCache.delete(key)
						sourceCache.set(key, cached)
					}
				} else {
					const channels = withDeferred(
						content,
						inferParameterReads(content, channel, false, isSocket)
					)
					if (channels) {
						const fresh = defaultInference()
						for (const c of channels) fresh[c] = true
						inferred = Object.freeze(fresh)
					} else inferred = allAccessed

					if (sourceCache.size >= DEFAULT_CACHE_LIMIT)
						evictOldestHalf(sourceCache)

					sourceCache.set(key, { content, inference: inferred })
				}
			}

			if (typeof event === 'function') caches.set(event, inferred)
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
