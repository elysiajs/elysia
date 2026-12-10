import { isAsyncFunction } from '../utils'
import {
	assignOwn,
	deriveEntryFn,
	deriveQueues,
	isMapDeriveEntry,
	isPlainDeriveEntry,
	isThenable,
	list as toArray,
	occurrenceDeriveEntries,
	type CompactBeforeHandleChunk,
	type CompactBeforeHandlePrefix,
	type DeriveEntry
} from '../../utils'
import { skipClone } from '../../adapter/skip-clone'
import { origin } from '../../adapter/origin'
import { ElysiaStatus } from '../../error'
import { isElysiaFile } from '../../universal/file-brand'
import { scanTokens } from '../lexer'
import { registerDeriveDisposable } from '../../handler/utils'

import type { AppEvent, AppHook, MaybeArray } from '../../types'

export type Link = (v: unknown, key: string) => string

export interface TraceReporter {
	resolveChild(name: string): {
		begin: string
		end: (errBinding?: string) => string
	}
}

const noTrace = { begin: '', end: () => '' } as const

export function cloneResponse(r: unknown) {
	if (r instanceof Response) {
		const cloned = r.clone()
		skipClone.add(cloned)
		return cloned
	}

	return r
}

export function cloneStaticValue(value: unknown) {
	// structuredClone drops the class and would serve the path as JSON
	if (isElysiaFile(value)) return value

	try {
		const cloned = structuredClone(value)
		if (Object.getPrototypeOf(value) === ElysiaStatus.prototype)
			Object.setPrototypeOf(cloned, ElysiaStatus.prototype)

		return cloned
	} catch {
		return value
	}
}

export function hasRequestBody(request: Request) {
	const length = request.headers.get('content-length')
	if (length !== null) return length !== '0'
	if (request.headers.get('transfer-encoding') !== null) return true

	return request.body != null
}

/**
 * Route-entry abort probe. Mirrors `createFetchHandler`'s `armEager`, but is
 * paid only by routes that can actually observe an abort, so a hook-less
 * route never materializes `request.signal` on any lane.
 *
 * @see `../../adapter/origin` for the provenance channel
 */
export function armEntryAbort(context: any) {
	const sig = context['~sig']
	if (sig !== undefined) return sig.aborted === true
	if (context.request === origin.request) return false

	return (context['~sig'] = context.request.signal).aborted
}

export const traceName = (fn: unknown) =>
	(fn as any)?.name && typeof (fn as any).name === 'string'
		? (fn as any).name
		: 'anonymous'

const traceChild = (report: TraceReporter | undefined, fn: Function) =>
	report?.resolveChild(traceName(fn)) ?? noTrace

export const mapTransform = /*#__PURE__*/ map<
	'transform',
	[mode: AsyncMode, report?: TraceReporter, arm?: string]
>((i, fn, [mode, report, arm]) => {
	const t = traceChild(report, fn)
	const call = mode
		? awaitSite(`tf${at(i)}(c)`, fn, mode, '_tf', arm)
		: `tf${at(i)}(c)\n`

	return t.begin + call + t.end()
})

const deriveKeyCache = new WeakMap<Function, string[] | null>()

function extractDeriveKeys(fn: Function) {
	const cached = deriveKeyCache.get(fn)
	if (cached !== undefined) return cached

	let src: string | undefined
	try {
		src = Function.prototype.toString.call(fn)
	} catch {
		src = undefined
	}

	const result =
		src === undefined ||
		src.includes('[native code]') ||
		src.includes('...')
			? null
			: returnedObjectKeys(src)

	deriveKeyCache.set(fn, result)
	return result
}

// Keys of the plain object literal `src` returns, `null` when unprovable:
// computed, numeric, shorthand, method or escaped key, several returns, a
// comment inside `=> ({` / `return ({` / `key:`, trailing expression
function returnedObjectKeys(src: string): string[] | null {
	const tokens = scanTokens(src)
	if (!tokens) return null

	const isPunct = (i: number, value: string) =>
		tokens[i]?.k === 'p' && tokens[i].value === value

	const spaceOnlyAfter = (i: number) => {
		const token = tokens[i]

		return /^[ \t\n\r]*$/.test(
			src.slice(
				token.at + token.value.length + (token.k === 's' ? 2 : 0),
				tokens[i + 1]?.at
			)
		)
	}

	const dlt = (v: string) =>
		'([{'.includes(v) ? 1 : ')]}'.includes(v) ? -1 : 0

	// the returned `{`, and how many `(` wrap it
	let at = -1
	let parens = 0
	let depth = 0
	for (let i = 0; i < tokens.length; i++) {
		const { k, value } = tokens[i]
		if (k === 'i') {
			if (depth === 0 && value === 'function') break
		} else if (k === 'p') {
			const d = dlt(value)
			if (d) depth += d
			else if (depth === 0 && value === '=>') {
				if (!spaceOnlyAfter(i)) return null
				if (isPunct(i + 1, '(')) at = i
				else if (!isPunct(i + 1, '{')) return null
				break
			}
		}
	}

	// block body: the single `return`, then `(`* `{`
	if (at === -1) {
		for (let i = 0; i < tokens.length; i++) {
			const { k, value } = tokens[i]
			if (k !== 'i') continue
			if (value === 'return') {
				if (at !== -1) return null
				at = i
			}
			// kept generic: an ASCII word-boundary `return` scan would count
			// the one inside `éreturn` as a second return
			else if (value.includes('return') && /[^\w$]/.test(value))
				return null
		}
		if (at === -1) return null
	}

	for (; spaceOnlyAfter(at) && isPunct(at + 1, '('); at++) parens++
	if (!spaceOnlyAfter(at) || !isPunct(at + 1, '{')) return null
	const open = at + 1

	const keys: string[] = []
	let i = open + 1
	while (!isPunct(i, '}')) {
		const key = tokens[i]
		if (
			!key ||
			(key.k === 's'
				? key.value.includes('\\')
				: key.k !== 'i' || !/^[\w$]+$/.test(key.value)) ||
			!spaceOnlyAfter(i) ||
			!isPunct(i + 1, ':')
		)
			return null

		keys.push(key.value)

		// the value runs to the `,` or `}` closing it at depth 0
		for (depth = 0, i += 2; ; i++) {
			const token = tokens[i]
			if (!token) return null
			if (token.k !== 'p') continue

			const d = dlt(token.value)
			if (d > 0) depth++
			else if (d < 0) {
				if (depth === 0) {
					if (token.value !== '}') return null
					break
				}
				depth--
			} else if (token.value === ',' && depth === 0) break
		}

		if (isPunct(i, ',')) i++
	}

	// the literal must be the whole returned expression, not `({ a }).a`
	for (; parens; parens--) if (!isPunct(++i, ')')) return null

	return i + 1 === tokens.length || isPunct(i + 1, ';') || isPunct(i + 1, '}')
		? keys
		: null
}

export function mergeDerive(context: any, derivative: any) {
	if (Object.hasOwn(derivative, '__proto__')) {
		for (const key of Object.keys(derivative))
			registerDeriveDisposable(context, derivative[key])
		assignOwn(context, derivative)
	} else {
		const own: any = Object.assign({}, derivative)
		for (const key of Reflect.ownKeys(own)) {
			registerDeriveDisposable(context, own[key])
			context[key] = own[key]
		}
	}
}

const deriveContextKeys =
	'request ~sig ~afterResponse ~dispose store set body query params headers cookie server path route rid trace qi responseValue error status redirect'.split(
		' '
	)

export function replaceDeriveContext(context: any, derivative: any) {
	const next = Object.create(Object.getPrototypeOf(context))
	// an own `__proto__` would reach the inherited setter and reparent the
	// context — `assignOwn` defines it as inert data instead
	assignOwn(next, derivative)

	for (let i = 0; i < deriveContextKeys.length; i++) {
		const key = deriveContextKeys[i]!
		next[key] = context[key]
	}

	return next
}

export function deriveModes(
	hooks: Function[],
	entries?: readonly DeriveEntry[]
) {
	const queues = deriveQueues(entries)
	if (!queues) return

	let found = false
	const modes: (boolean | undefined)[] = Array(hooks.length)

	for (let i = 0; i < hooks.length; i++) {
		const entry = queues.get(hooks[i]!)?.shift()
		// none left, or a plain occurrence ahead of this function's derive
		if (entry === undefined || isPlainDeriveEntry(entry)) continue

		modes[i] = isMapDeriveEntry(entry)
		found = true
	}

	return found ? modes : undefined
}

const deriveEntriesOf = (part: Partial<AppHook> | undefined) =>
	(part as { '~deriveEntries'?: DeriveEntry[] } | undefined)?.[
		'~deriveEntries'
	]

function sharesDerive(
	part: Partial<AppHook> | undefined,
	index: number,
	parts: readonly (Partial<AppHook> | undefined)[]
) {
	const entries = deriveEntriesOf(part)
	if (entries)
		for (let i = 0; i < parts.length; i++) {
			const other = parts[i]?.beforeHandle
			if (i === index || !other) continue

			for (let j = 0; j < entries.length; j++) {
				const fn = deriveEntryFn(entries[j]!)
				if (
					Array.isArray(other)
						? (other as Function[]).includes(fn)
						: other === fn
				)
					return true
			}
		}

	return false
}

/**
 * `~deriveEntries` of the `beforeHandle` lists of `parts` joined in order,
 * each occurrence keeping the role its own part gave it; undefined when
 * their own entries joined already do
 */
export function joinDeriveEntries(
	parts: readonly (Partial<AppHook> | undefined)[]
): DeriveEntry[] | undefined {
	if (!parts.some(sharesDerive)) return

	const hooks: Function[] = []
	let at: (DeriveEntry | undefined)[] | undefined

	for (const part of parts) {
		const value = part?.beforeHandle
		if (!value) continue

		const queues = deriveQueues(deriveEntriesOf(part))
		for (const fn of toArray(value) as Function[]) {
			const entry = queues?.get(fn)?.shift()
			// a plain occurrence ahead of this function's derive has no role
			if (entry !== undefined && !isPlainDeriveEntry(entry))
				(at ??= [])[hooks.length] = entry

			hooks.push(fn)
		}
	}

	if (at) return occurrenceDeriveEntries(hooks, at)
}

export function mapBeforeHandle(
	_hooks: AppHook['beforeHandle'] | AppHook['beforeHandle'][0],
	derive: readonly DeriveEntry[] | undefined,
	link: Link,
	mode: AsyncMode,
	report?: TraceReporter,
	abortGuard?: string,
	arm?: string,
	errorClasses?: Function[]
) {
	const hooks = toArray(_hooks)
	const modes = deriveModes(hooks, derive)
	const tail = asyncTail(mode)

	let code = ''
	let needsEs = false

	const early =
		'if(tmp instanceof es||tmp instanceof Error' +
		(errorClasses ? '||ec.some((C)=>tmp instanceof C)' : '') +
		')_r=tmp\n'

	for (let i = 0; i < hooks.length; i++) {
		const fn = hooks[i]
		const guard =
			i > 0
				? `${abortGuard ? `!${abortGuard}&&` : ''}_r===undefined`
				: undefined

		code += wrapStage(tail, guard, () => {
			const t = traceChild(report, fn)
			let body =
				t.begin + awaitSite(`bf${at(i)}(c)`, fn, mode, 'tmp', arm)

			if (modes?.[i] !== undefined) {
				needsEs = true

				if (modes[i]) {
					link(replaceDeriveContext, 'rdc')
					link(registerDeriveDisposable, 'dsp')
					// the pre-swap context is the reference for "already there"
					body +=
						early +
						"else if(tmp){if(typeof tmp==='object'||typeof tmp==='function'){const _pc=c;c=rdc(c,tmp);for(const _k of Reflect.ownKeys(tmp))dsp(c,c[_k],_pc)}tmp=undefined}\n"
				} else {
					const keys = extractDeriveKeys(fn)
					const keyed =
						!!keys && !!keys.length && !keys.includes('__proto__')
					// keyed: one read per key, registered before assignment, so the
					// registered instance is the one the context exposes
					const merge = keyed
						? keys!
								.map(
									(k) =>
										`_v=tmp[${JSON.stringify(k)}];dsp(c,_v);c[${JSON.stringify(k)}]=_v`
								)
								.join(';')
						: 'mdr(c,tmp)'
					if (keyed) link(registerDeriveDisposable, 'dsp')
					else link(mergeDerive, 'mdr')
					body += early + `else if(tmp){${merge};tmp=undefined}\n`
				}
			} else body += 'if(tmp!==undefined)_r=tmp\n'

			return body + t.end('tmp')
		})
	}

	if (needsEs) {
		link(ElysiaStatus, 'es')
		if (errorClasses) link(errorClasses, 'ec')
	}

	return code
}

const compactBeforeHandleChunks = (prefix: CompactBeforeHandlePrefix) => {
	const chunks: CompactBeforeHandleChunk[] = []
	for (let chunk = prefix.tail; chunk; chunk = chunk.parent)
		chunks.push(chunk)

	return chunks
}

type BeforeHandleContext = { request: Request; '~sig'?: AbortSignal }

export function runBeforeHandlePrefix(
	prefix: CompactBeforeHandlePrefix,
	context: BeforeHandleContext,
	// Elysia config: abortSignal
	abort?: 1
) {
	const chunks = compactBeforeHandleChunks(prefix)
	let first = true

	for (let i = chunks.length - 1; i >= 0; i--) {
		const values = chunks[i]!.values
		for (let j = 0; j < values.length; j++) {
			if (!first && abort && context['~sig']?.aborted) return
			first = false
			const result = values[j]!(context)
			if (result !== undefined) return result
		}
	}
}

export async function runBeforeHandlePrefixAsync(
	prefix: CompactBeforeHandlePrefix,
	context: BeforeHandleContext,
	abort?: 1
) {
	const chunks = compactBeforeHandleChunks(prefix)
	let first = true

	for (let i = chunks.length - 1; i >= 0; i--) {
		const values = chunks[i]!.values
		for (let j = 0; j < values.length; j++) {
			if (!first && abort && context['~sig']?.aborted) return
			first = false
			let result = values[j]!(context)
			if (isThenable(result)) {
				result = await result
				// arm at the suspension so the next iteration's peek is exact
				if (abort) context['~sig'] ??= context.request.signal
			}
			if (result !== undefined) return result
		}
	}
}

export function mapChainHook(
	_hooks: Function | Function[],
	prefix: string,
	mode: AsyncMode,
	report?: TraceReporter,
	abortGuard?: string,
	arm?: string
) {
	const hooks = toArray(_hooks)
	const tail = asyncTail(mode)
	let code = ''

	for (let i = 0; i < hooks.length; i++) {
		const fn = hooks[i]
		const guard =
			i > 0
				? `${abortGuard ? `!${abortGuard}&&` : ''}tmp===undefined`
				: undefined

		code += wrapStage(tail, guard, () => {
			const t = traceChild(report, fn)
			return (
				t.begin +
				awaitSite(`${prefix}${at(i)}(c)`, fn, mode, 'tmp', arm) +
				t.end('tmp')
			)
		})
	}

	code += tailPlain(mode, `if(tmp!==undefined)_r=c.responseValue=tmp\n`)
	return code
}

const isThen = (v: string) => `typeof ${v}?.then==='function'`

export const mapAfterResponse = /*#__PURE__*/ map<
	'afterResponse',
	[report?: TraceReporter]
>((i, fn, [report]) => {
	const t = traceChild(report, fn)
	const call = isAsyncFunction(fn)
		? `await ar${at(i)}(c)\n`
		: `let _ar=ar${at(i)}(c)\nif(${isThen('_ar')})await _ar\n`

	return `try{${t.begin}${call}${t.end()}}catch(_e){${t.end('_e')}console.error(_e)}\n`
})

export const mapError = /*#__PURE__*/ map<
	'error',
	[mode: AsyncMode, arm: string | undefined, answered: string]
>(
	(i, fn, [mode, arm, answered]) =>
		awaitSite(`er${at(i)}(c)`, fn, mode, '_r', arm) +
		`if(_r!==undefined){\n${answered}}\n`
)

function wrapStage(
	tail: TailMode | undefined,
	guard: string | undefined,
	body: () => string
) {
	return tail
		? tailStage(tail, guard) + body() + '}\n'
		: guard
			? `if(${guard}){\n${body()}}\n`
			: body()
}

// NOTE: must stay a `function` declaration so `mapTransform`,
// `mapAfterResponse`, and `mapError` above can use it.
function map<Event extends AppEvent, T extends unknown[] = []>(
	map: (index: number | undefined, fn: AppHook[Event][0], rest: T) => string
) {
	return function (
		event: MaybeArray<AppHook[Event][0]>,
		rest?: T,
		abortGuard?: string,
		// the async tail flattens the chain into one resumable stage per hook
		tail?: TailMode
	) {
		if (Array.isArray(event)) {
			let code = ''

			for (let i = 0; i < event.length; i++)
				code += wrapStage(
					tail,
					i > 0 && abortGuard ? `!${abortGuard}` : undefined,
					() => map(i, event[i], rest as T)
				)

			return code
		}

		return wrapStage(tail, undefined, () =>
			map(undefined, event, rest as T)
		)
	}
}

const at = (index: number | undefined) =>
	index === undefined ? '' : `[${index}]`

export type AsyncMode = boolean | TailMode

export interface TailMode {
	// rendering the async tail `_t`, not the sync route
	async: boolean
	// next await point index
	n: number
	// `_r` is live across await points
	r?: boolean
	// inside the error hooks: `e` is live
	e?: boolean
	// route-scope locals carried into the tail, each prefixed by `,`
	live: string
	// each await point's `target=call` (`e:` inside the error hooks), so the
	// route and its tail can be checked to be in step
	sites: string[]
}

export const asyncTail = (mode: AsyncMode) =>
	typeof mode === 'object' && mode.async ? mode : undefined

// `target=call`, then suspend if the result is a thenable
export function awaitSite(
	call: string,
	fn: Function,
	mode: AsyncMode,
	target: string,
	arm = ''
) {
	if (typeof mode !== 'object')
		return `${target}=${call}\n${awaitGuard(fn, mode, target, arm)}`

	const k = mode.n++
	mode.sites.push(`${mode.e ? 'e:' : ''}${target}=${call}`)

	return mode.async
		? `${target}=_rk===${k}?_y:${call}\n` +
				`if(_rk===${k}||${isThen(target)}){${arm ? `;${arm}\n` : ''}${target}=await ${target}}\n`
		: `${target}=${call}\n` +
				`if(${isThen(target)})return _t(c,${k},${target},${mode.r ? '_r' : 'undefined'},${mode.e ? 'e' : 'undefined'}${mode.live})\n`
}

export const tailStage = (mode: TailMode, guard?: string) =>
	`if(_rk<=${mode.n}${guard ? `&&(_rk===${mode.n}||${guard})` : ''}){\n`

export const tailPlain = (mode: AsyncMode, code: string) =>
	!code || !asyncTail(mode)
		? code
		: (mode as TailMode).n
			? `if(_rk<${(mode as TailMode).n}){\n${code}}\n`
			: ''

export function awaitGuard(
	fn: Function,
	mode: AsyncMode,
	target: string,
	arm = ''
) {
	if (!mode) return ''

	const code = `${arm ? `;${arm}\n` : ''}${target}=await ${target}\n`
	return isAsyncFunction(fn) ? code : `if(${isThen(target)}){${code}}\n`
}
