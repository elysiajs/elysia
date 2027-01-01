import type { AnyElysia } from '../../base'

import type { ElysiaAdapter } from '../../adapter'

import type { Validator } from '../../validator'

import {
	parseCookieRaw,
	parseCookieRawSigned,
	parseCookieRawLazy,
	buildCookieJar,
	signCookieValues
} from '../../cookie/utils'

import type { RouteCompileState } from './descriptor'

import { ElysiaStatus, ParseError, isProduction } from '../../error'
import {
	defaultHeaderInit,
	hasHeaderShorthand,
	isBun,
	StatusMap,
	traceEventIndex
} from '../../constants'
import { applyErrorStatus } from '../../handler/error'
import {
	drainDeferred,
	drainDisposables,
	emptyResponse,
	finalizeRouteErrorOf,
	forwardError,
	forwardErrorOf
} from '../../handler/utils'
import { parseQueryFromURL } from '../../parse-query'

import {
	armEntryAbort,
	awaitGuard,
	awaitSite,
	cloneResponse,
	cloneStaticValue,
	hasRequestBody,
	mapAfterResponse,
	mapBeforeHandle,
	mapChainHook,
	mapError,
	mapTransform,
	runBeforeHandlePrefix,
	runBeforeHandlePrefixAsync,
	asyncTail,
	tailPlain,
	tailStage,
	traceName,
	type AsyncMode,
	type TailMode,
	type TraceReporter
} from './utils'
import {
	materializeSetHeaders,
	normalizeContentType,
	observeStream,
	tee
} from '../../adapter/utils'
import {
	getQueryParseChannels,
	isMaybeEmptySchema,
	schemaMediaKind
} from '../../type/bridge'
import type { TraceEvent } from '../../trace'
import { Reconstruct } from './reconstruct'
import {
	captureHandler,
	getReconstruct,
	inAotBuild,
	isAotBuildEnv,
	warnAotDrift as warnDrift
} from '../aot'
// through here: a live HTTP recompile reaches it only after the JIT compiled,
// so the strip-mode JIT stub drops it with the compiler. A binding, not a
// re-export, which the build would resolve past this module
export const warnAotDrift = warnDrift
import { recordJitProbe } from '../jit-probe'

import {
	getPrototypeOf,
	isArray,
	isFn,
	isStr,
	compactBeforeHandleConflicts,
	compactBeforeHandlePrefix,
	evictOldestHalf,
	fnv1a,
	isCompactBeforeHandleOnly,
	isAsyncLifecycle,
	isThenable,
	requestId,
	type ChainNode,
	type CompactBeforeHandlePrefix
} from '../../utils'

import { defaultAdapter } from '../../adapter/constants'
import { createContext, type Context } from '../../context'
import type { Link } from './utils'
import type {
	BodyHandler,
	ContentType,
	CompiledHandler,
	AnyLocalHook
} from '../../types'

let captureHeaderShorthand: boolean | undefined

export const setCaptureHeaderShorthand = (value: boolean | undefined) => {
	captureHeaderShorthand = value
}

// An AOT capture follows its declared target, a live compile its runtime
export const targetsBun = () => captureHeaderShorthand ?? isBun

const JSON_MIME = 'application/json'
const FORM_MIME = 'multipart/form-data'
const URL_MIME = 'application/x-www-form-urlencoded'

const inAot = () => isAotBuildEnv() || inAotBuild()

const textPlainInit = isBun
	? undefined
	: ({ headers: { 'content-type': 'text/plain' } } as const)

// Single expression arrow (no block locals) so JSC allocates 1 lexical scope
// per route (see `test/memory/inline-handler-scope.test.ts`).
const createInlineHandler = (
	map: (value: unknown, ...rest: unknown[]) => unknown,
	h: (context: Context) => unknown,
	mode?: 0 | 1 | 2,
	// a route that parses a body awaits a thenable even if it is an `Error`
	settleFirst?: boolean,
	defaultSet?: Context['set'],
	defaultInit?: ResponseInit,
	inlineFast?: boolean
) =>
	((c: Context) => {
		if (mode === 2) materializeSetHeaders(c.set)
		const r = h(c)
		if (inlineFast) {
			if (typeof r === 'string')
				return defaultInit !== undefined
					? new Response(r, defaultInit)
					: isBun
						? new Response(r)
						: new Response(r, textPlainInit)
			if (r !== null && typeof r === 'object') {
				const p = getPrototypeOf(r)
				if (
					(p === Object.prototype &&
						typeof (r as any).then !== 'function' &&
						typeof (r as any).next !== 'function') ||
					(p === Array.prototype &&
						typeof (r as any).then !== 'function')
				)
					return defaultInit !== undefined
						? Response.json(r, defaultInit)
						: Response.json(r)
			}
		}
		if (r instanceof Error && !(settleFirst && isThenable(r))) throw r
		if (isThenable(r))
			return Promise.resolve(r).then((v) =>
				defaultSet
					? map(forwardError(v), defaultSet, c.request, true)
					: mode
						? map(forwardError(v), c.set, c.request, true)
						: map(forwardError(v), c.request, true)
			)

		return defaultSet
			? map(r, defaultSet, c.request, true)
			: mode
				? map(r, c.set, c.request, true)
				: map(r, c.request, true)
	}) as CompiledHandler

const createInputHandler = (
	next: CompiledHandler,
	query: boolean,
	headers: boolean
) =>
	((c: any) => {
		if (query) c.query = parseQueryFromURL(c.request.url, c.qi)
		if (headers) c.headers = c.request.headers.toJSON()

		return next(c)
	}) as CompiledHandler

const settleNext = (
	next: CompiledHandler,
	c: any,
	rt: AnyElysia,
	fre: ReturnType<typeof finalizeRouteErrorOf>,
	abortOn: boolean,
	armOnPromise: boolean
) => {
	try {
		const r = next(c)

		if (r instanceof Response || !isThenable(r))
			return abortOn && c['~sig']?.aborted ? emptyResponse.clone() : r
		if (abortOn && armOnPromise) c['~sig'] ??= c.request.signal

		return Promise.resolve(r).then(
			abortOn
				? (v) => (c['~sig']?.aborted ? emptyResponse.clone() : v)
				: undefined,
			(e) => fre(rt, c, e)
		)
	} catch (e) {
		return fre(rt, c, e)
	}
}

function createBodyHandler(
	next: CompiledHandler,
	parse: ElysiaAdapter['parse'],
	query: boolean,
	headers: boolean,
	abortOn: boolean,
	rt: AnyElysia,
	fre: ReturnType<typeof finalizeRouteErrorOf>,
	armOnPromise: boolean
) {
	const defaultJson = parse === defaultAdapter.parse

	return ((c: any) => {
		if (abortOn && armEntryAbort(c)) return emptyResponse.clone()

		try {
			const req = c.request
			if (query) c.query = parseQueryFromURL(req.url, c.qi)

			let raw: string
			let hdrs: Headers | undefined
			if (headers) {
				const h = req.headers.toJSON()
				c.headers = h
				raw = h['content-type'] || ''
			} else {
				const h = req.headers
				hdrs = h
				raw = h.get('content-type') || ''
			}

			if (raw) {
				const type =
					raw === JSON_MIME ? JSON_MIME : normalizeContentType(raw)

				if (type) {
					const h = hdrs ?? req.headers
					const cl = h.get('content-length')
					if (
						cl !== null
							? cl !== '0'
							: h.get('transfer-encoding') !== null ||
								req.body != null
					) {
						let parsed: unknown
						try {
							parsed =
								type === JSON_MIME || type.endsWith('+json')
									? defaultJson
										? req.json()
										: parse.json(c)
									: parse.default(c, type)
						} catch (error) {
							return fre(rt, c, new ParseError(error as Error))
						}

						const isNative = parsed instanceof Promise
						if (isNative || isThenable(parsed)) {
							if (abortOn) c['~sig'] ??= req.signal

							return (
								isNative
									? (parsed as Promise<unknown>)
									: Promise.resolve(parsed)
							).then(
								(body) => {
									if (abortOn && c['~sig']?.aborted)
										return emptyResponse.clone()
									c.body = body
									return settleNext(
										next,
										c,
										rt,
										fre,
										abortOn,
										armOnPromise
									)
								},
								(error) =>
									fre(rt, c, new ParseError(error as Error))
							)
						}

						c.body = parsed
					}
				}
			}

			return settleNext(next, c, rt, fre, abortOn, armOnPromise)
		} catch (error) {
			return fre(rt, c, error)
		}
	}) as CompiledHandler
}

const wrapErrorHandler = (
	next: CompiledHandler,
	rt: AnyElysia,
	fre: ReturnType<typeof finalizeRouteErrorOf>,
	abortOn: boolean,
	armOnPromise: boolean
) =>
	((c: any) =>
		abortOn && armEntryAbort(c)
			? emptyResponse.clone()
			: settleNext(
					next,
					c,
					rt,
					fre,
					abortOn,
					armOnPromise
				)) as CompiledHandler

const isBareArrow = /^(?:async\s*)?\(\s*\)\s*=>/
const isSucroseOpaque = /arguments|eval|\[native code\]/

// what `compileHandlerJit` links for a route with no hook, schema or cookie
const inlineAlias =
	/^(emp,ea,)?(msh,)?(pq,)?(nc,hb,pj,pd,pe,)?(rc|rm)(,fe)?(,er,aes)?$/

/**
 * Live-JIT only: a context-free arrow on a bare route maps its value
 * directly, no compiled pipeline. Capture emits the pipeline instead, so a
 * replayed route never needs this module
 *
 * @example
 * ```js
 * app.get(({ params: { id } }) => id)
 * ```
 *
 * would be pass to `createInlineHandler` closure and flags from the JIT.
 * It's only here to skips sucrose and codegen at startup.
 */
export function inlineBareRoute(
	handler: Function,
	adapter: ElysiaAdapter
): CompiledHandler | undefined {
	if (inAot()) return

	// A forged own `toString` makes sucrose widen every channel
	if (Object.hasOwn(handler, 'toString')) return

	const source = Function.prototype.toString.call(handler)
	if (!isBareArrow.test(source) || isSucroseOpaque.test(source)) return

	const compact = adapter.response.compact
	return compact
		? createInlineHandler(
				compact as any,
				handler as any,
				0,
				false,
				undefined,
				undefined,
				adapter.response === defaultAdapter.response
			)
		: undefined
}

/**
 * Live-JIT only: the inherited `beforeHandle` chain as a compact prefix the
 * HTTP JIT runs ahead of the merged hook. A replayed route never asks
 * (`allowCompactPrefix` is `!reconstructed`), so the sealed stub of this
 * module answers "no lane"
 */
export function compactBeforeHandleLane(
	localHook: Partial<AnyLocalHook> | undefined,
	flatAppHook: Partial<AnyLocalHook> | undefined,
	inheritedChain: ChainNode | undefined,
	named: boolean | undefined,
	hasCallback: boolean
): CompactBeforeHandlePrefix | undefined {
	if (
		hasCallback ||
		inAot() ||
		!isCompactBeforeHandleOnly(localHook as any) ||
		!isCompactBeforeHandleOnly(flatAppHook as any)
	)
		return

	const prefix = compactBeforeHandlePrefix(inheritedChain)
	return prefix &&
		!named &&
		!compactBeforeHandleConflicts(localHook as any) &&
		!compactBeforeHandleConflicts(flatAppHook as any)
		? prefix
		: undefined
}

interface TraceCodegen {
	readonly needsSchedule: boolean
	init(trVar: string, ridVar: string): string
	begin(phase: TraceEvent, total: number, name?: string): string
	end(phase: TraceEvent, errBinding?: string): string
	report(phase: TraceEvent):
		| {
				resolveChild(name: string): {
					begin: string
					end: (errBinding?: string) => string
				}
		  }
		| undefined
	postDrain(): string
	wrapHandle(handler: unknown, body: string): string
	catchBegin(errorCount: number): string
}

function createTraceCodegen(
	traceCount: number,
	tracePhases: ReadonlySet<TraceEvent> | null,
	hasAnyPhase: boolean,
	traceHandleOn: boolean
): TraceCodegen {
	const phaseOn = (phase: TraceEvent) =>
		tracePhases === null || tracePhases.has(phase)

	const each = (fn: (i: number) => string) => {
		let s = ''
		for (let i = 0; i < traceCount; i++) s += fn(i)
		return s
	}

	const begin = (phase: TraceEvent, total: number, name: string = phase) => {
		if (!phaseOn(phase)) return ''

		const index = traceEventIndex[phase]
		const q = JSON.stringify(name)
		const extra = name !== phase ? ',' + q : ''

		return each(
			(i) =>
				`rp${i}=tr${i}.b(${index},${total}${extra})||` +
				`tr${i}.begin(${index},{` +
				`id:c.rid,event:'${phase}',name:${q},` +
				`begin:performance.now(),total:${total}` +
				`})\n`
		)
	}

	const end = (phase: TraceEvent, errBinding?: string) =>
		phaseOn(phase)
			? each(
					(i) =>
						`tr${i}.r(rp${i}${errBinding ? ',' + errBinding : ''})\n`
				)
			: ''

	const childEnd = (errBinding?: string) =>
		each((i) =>
			errBinding
				? `if(${errBinding} instanceof Error){if(rpc${i})rpc${i}(${errBinding});else tr${i}.gc(rp${i},${errBinding})}else{rpc${i}?.()}\n`
				: `rpc${i}?.()\n`
		)

	const report = (phase: TraceEvent) => {
		if (!phaseOn(phase)) return

		return {
			resolveChild(name: string) {
				const q = JSON.stringify(name)
				return {
					begin: each(
						(i) =>
							`rpc${i}=rp${i}.shift?.()?.({` +
							`id:c.rid,event:'${phase}',name:${q},` +
							`begin:performance.now()` +
							`})\n`
					),
					end: childEnd
				}
			}
		}
	}

	return {
		needsSchedule: traceHandleOn || phaseOn('afterResponse'),
		init: (trVar, ridVar) =>
			`c.rid??=${ridVar}()\n` +
			each((i) => `let rp${i},rpc${i},_hr${i};\n`) +
			`c.trace??=[${each((i) => `${i ? ',' : ''}${trVar}[${i}](c)`)}]\n` +
			each((i) => `const tr${i}=c.trace[${i}]\n`) +
			`let _trs\n`,
		begin,
		end,
		report,
		postDrain: () =>
			traceHandleOn
				? `let _ser\nif(_trs){try{for await(const v of _trs){}}catch(_te){_ser=_te}}\n` +
					// `r()` takes a fast-path token or a recorder, and `undefined` (`_hr` is
					// only set when the response streamed)
					each((i) => `tr${i}.r(_hr${i},_ser)\n`)
				: '',
		wrapHandle(handler, body) {
			const handleName = traceName(handler)
			const handleChild = report('handle')!.resolveChild(handleName)
			return (
				begin('handle', 1, handleName) +
				handleChild.begin +
				body +
				handleChild.end('_r') +
				`if(_trs){\n${each((i) => `_hr${i}=rp${i};\n`)}}else{\n${end('handle')}}\n`
			)
		},
		catchBegin: (errorCount) =>
			(hasAnyPhase
				? each((i) => `tr${i}.r(rp${i},e);rpc${i}?.(e)\n`)
				: '') + begin('error', errorCount)
	}
}

const awaitValue = (value: string, arm = '') =>
	arm ? `await (_av=(${value}),${arm},_av)` : `await ${value}`

const isThen = (v: string) => `typeof ${v}?.then==='function'`

const emitTee = (guard: string, onIter: string, onStream: string) =>
	`if(${guard}_r&&(_r[Symbol.iterator]||_r[Symbol.asyncIterator])&&typeof _r.next==='function'){const _s=tee(_r)\n${onIter}}\n` +
	`else if(${guard}_r instanceof ReadableStream){const _o=obs(_r)\nif(_o){${onStream}}}\n`

/**
 * @internal one factory per emitted source, each route calls it for its own
 * closure. JSC stops sharing code between identical `new Function` sources
 * once its source cache churns, so without this every route links a copy
 *
 * Keyed by the source's hash, not a second copy of the source: a hit runs
 * only if the factory's own text is that source, so a collision compiles
 * fresh instead of running another route's code
 */
export const factoryCache = new Map<number, Function>()
export const FACTORY_CACHE_LIMIT = 256

/**
 * @internal test hook: receives each route's full emitted source, including
 * the async tail helper that `toString()` of the handler does not show
 */
let onEmit: ((code: string) => void) | undefined
export const setOnEmit = (fn: typeof onEmit) => {
	onEmit = fn
}

/**
 * @internal test hook: `false` compiles sync-first routes on the plain
 * `async` lane (the differential reference), `undefined` restores the default
 */
let asyncTailOn: boolean | undefined
export const setAsyncTail = (on: boolean | undefined) => {
	asyncTailOn = on
}

function builtinParser(
	adapter: ElysiaAdapter['parse'],
	parse: string,
	link: Link,
	arm: string
) {
	if (parse === 'none') return ''

	const alias =
		parse === 'formdata' || parse === FORM_MIME
			? link(adapter.formData, 'pf')
			: parse === 'json' || parse === JSON_MIME
				? link(adapter.json, 'pj')
				: parse === 'urlencoded' || parse === URL_MIME
					? link(adapter.urlencoded, 'pu')
					: parse === 'arrayBuffer' ||
						  parse === 'application/octet-stream'
						? link(adapter.arrayBuffer, 'pa')
						: parse === 'text' || parse === 'text/plain'
							? link(adapter.text, 'pt')
							: undefined
	if (!alias) throw new Error(`Unsupported content type: ${parse}`)

	return `c.body=${awaitValue(`${alias}(c)`, arm)}\n`
}

function parse(
	adapter: ElysiaAdapter['parse'],
	hook: AnyLocalHook | undefined,
	bodyVali: Validator | undefined,
	hasHeaders: boolean,
	link: Link,
	report: TraceReporter | undefined,
	arm: string
) {
	// `compileHandler` already wrapped a bare function parser in an array
	let parsers: ContentType | (ContentType | BodyHandler)[] | undefined =
		hook?.parse

	if (
		isStr(parsers) ||
		// is probably array
		(parsers?.length === 1 && isStr(parsers[0]))
	) {
		if (parsers.length === 1) parsers = parsers[0] as any

		const child = report?.resolveChild(parsers as string)
		return (
			(child?.begin ?? '') +
			builtinParser(adapter, parsers as string, link, arm) +
			(child?.end() ?? '')
		)
	}

	const hasFn = !!parsers?.some(isFn)
	let hasType = false

	// 1 structured/form, 2 scalar, 3 file
	const bodyKind = hasFn
		? undefined
		: (schemaMediaKind ?? getReconstruct()?.schemaMediaKind)?.(
				(bodyVali as any)?.schema
			)

	let code =
		`let ct=((${hasHeaders ? "c.headers['content-type']" : "c.request.headers.get('content-type')"})||'')\n` +
		'let cti=ct.indexOf(";")\n' +
		'if(cti!==-1)ct=ct.slice(0,cti)\n' +
		(hasFn ? 'c.contentType=ct\n' : '')

	if (parsers)
		for (let i = 0; i < parsers.length; i++) {
			const parser = parsers[i]
			const isParserFn = isFn(parser)
			const child = report?.resolveChild(
				isParserFn ? traceName(parser) : (parser as string)
			)

			if (i) code += 'if(c.body===undefined){\n'
			if (child) code += child.begin

			if (isParserFn) {
				link(hook, 'ho')
				code +=
					`_bp=ho.parse[${i}](c)\n` +
					awaitGuard(parser as Function, true, '_bp', arm) +
					'c.body=_bp\n'
			} else {
				hasType = true
				code += builtinParser(adapter, parser as string, link, arm)
			}

			if (child) code += child.end()
			if (i) code += '}\n'
			if (!isParserFn) break
		}

	if (!hasType) {
		const child = report?.resolveChild('default')
		const guard = bodyVali ? 'ct' : 'ct&&hb(c.request)'
		const mediaGuard =
			bodyKind === 1
				? `cj||ce==='${URL_MIME}'||ce==='${FORM_MIME}'`
				: bodyKind === 2
					? "cj||(ce.charCodeAt(0)===116&&ce.startsWith('text/'))"
					: bodyKind === 3
						? `ce==='${FORM_MIME}'||ce==='application/octet-stream'`
						: undefined

		code +=
			'let ce=nc(ct)\n' +
			`let cj=(ce.charCodeAt(12)===106&&ce==='${JSON_MIME}')||ce.endsWith('+json')\n`
		link(normalizeContentType, 'nc')

		if (mediaGuard) {
			code += `if(ct&&!(${mediaGuard}))throw new es(415,'Unsupported Media Type')\n`
			link(ElysiaStatus, 'es')
		}

		const value = `c.body=cj?${awaitValue('pj(c)', arm)}:${awaitValue('pd(c,ce)', arm)}\n`
		code += `if(${hasFn ? 'c.body===undefined&&' : ''}${guard}){${child?.begin ?? ''}${value}${child?.end() ?? ''}}\n`

		if (!bodyVali) link(hasRequestBody, 'hb')
		link(adapter.json, 'pj')
		link(adapter.default, 'pd')
	}

	return hasFn ? 'let _bp\n' + code : code
}

const fromArgs = (type: string, isAsync: boolean) =>
	`'${type}'${isAsync ? ',true' : ''}`

export function compileHandlerJit(
	method: string,
	path: string,
	handler: unknown,
	root: AnyElysia,
	errorRoot: AnyElysia,
	hook: AnyLocalHook | undefined,
	adapter: ElysiaAdapter,
	isHandleFunction: boolean,
	isStaticResponse: boolean,
	/** Non-Error classes a returned value is rethrown for (`returnedErrorClasses`) */
	errorClasses: Function[] | undefined,
	/** Per-route descriptor + compile artifacts from `describeRoute` */
	state: RouteCompileState,
	/** `routeShape`, recorded with the captured code */
	shape: number | undefined,
	// set only when rendering a route's async tail (see `TailMode`)
	tailPass?: TailMode
): CompiledHandler {
	const [
		vali,
		inference,
		cookieConfig,
		needsCookie,
		canSetCookie,
		lightEligible,
		beforeHandlePrefix,
		tracePhases,
		hasAnyPhase,
		traceHandleOn
	] = state.s
	const {
		async: isAsync,
		tail: tailRoute,
		responseMode,
		hasBody,
		bodyValiIsAsync,
		headersValiIsAsync,
		paramsValiIsAsync,
		queryValiIsAsync,
		cookieValiIsAsync,
		responseValiAsync,
		hasCookieSign,
		syncCookieSign,
		asyncCookieSign,
		lazyCookieVerify,
		hasErrorHook,
		hasAfterResponse,
		hasBeforeHandle,
		hasAfterHandle,
		hasMapResponse,
		hasResponseValidator,
		hasTrace,
		traceCount,
		hasLifecycleHook,
		syncErrorHook,
		syncAfterResponse
	} = state.descriptor

	const asyncErrorHook = syncErrorHook && isAsyncLifecycle(hook?.error)

	const hasStaticAfterResponse = !!hook?.afterResponse?.length

	const hasDeriveDispose = !!(hook as { '~deriveEntries'?: unknown[] })?.[
		'~deriveEntries'
	]?.length

	const hasDynamicAfterResponse =
		!!inference.afterResponse || hasDeriveDispose

	const hasStl =
		(hasAfterResponse || hasTrace || hasDeriveDispose) && !syncAfterResponse

	// JSC only: V8 runs these routes faster on the plain `async` lane. An AOT
	// capture follows its declared target, like the header shorthand
	const tail = tailRoute && (asyncTailOn ?? targetsBun())
	const asyncMode: AsyncMode = tail
		? // route-scope locals the sync route hands to its async tail
			(tailPass ?? {
				async: false,
				n: 0,
				live: hasStl ? ',_stl,_sv' : '',
				sites: []
			})
		: isAsync
	// code between await points (see `tailPlain`)
	const plain = (code: string) => tailPlain(asyncMode, code)

	const seenKeys = new Set<string>(['rt', 'fre'])
	const fre = finalizeRouteErrorOf(hook as any)
	const paramValues: unknown[] = [errorRoot, fre]

	const aliasKeys: string[] = []
	function link(v: unknown, key: string) {
		if (!seenKeys.has(key)) {
			seenKeys.add(key)
			paramValues.push(v)
			aliasKeys.push(key)
		}
		return key
	}

	if (errorClasses) link(forwardErrorOf(errorClasses), 'ie')

	const fwd = errorClasses ? 'ie' : 'fe'
	const rethrow = (v: string) =>
		errorClasses ? `ie(${v})\n` : `if(${v} instanceof Error)throw ${v}\n`

	const abortOn = hasLifecycleHook && root['~config']?.abortSignal !== false
	const abortPeek = "c['~sig']?.aborted"
	const arm = abortOn ? "_as??=(c['~sig']??=c.request.signal)" : ''

	// run before an abort's early return, filled in once known
	let abortSchedule = ''
	let abortDiscard = ''
	const abortCheck = () =>
		abortOn
			? plain(
					abortSchedule || abortDiscard
						? `if(${abortPeek}){${abortDiscard}${abortSchedule}return emp.clone()}\n`
						: `if(${abortPeek})return emp.clone()\n`
				)
			: ''

	const abortChainGuard = () => (abortOn ? abortPeek : undefined)

	const tc = hasTrace
		? createTraceCodegen(
				traceCount,
				tracePhases,
				hasAnyPhase,
				traceHandleOn
			)
		: undefined

	const beginTrace = (phase: TraceEvent, total: number) =>
		tc?.begin(phase, total) ?? ''

	const endTrace = (phase: TraceEvent, errBinding?: string) =>
		tc?.end(phase, errBinding) ?? ''

	const buildReport = (phase: TraceEvent) => tc?.report(phase)

	const needsStaticClone =
		!isHandleFunction &&
		!isStaticResponse &&
		(hasAfterHandle || hasMapResponse) &&
		typeof handler === 'object' &&
		handler !== null

	if (needsStaticClone) link(cloneStaticValue, 'scl')

	const staticExpr = isStaticResponse
		? 'cr(h)'
		: needsStaticClone
			? 'scl(h)'
			: 'h'

	// a function: in a sync-first route it numbers its await point on use
	const callHandler = () =>
		isHandleFunction
			? awaitSite('h(c)', handler as Function, asyncMode, '_r', arm)
			: `_r=${staticExpr}\n`

	// an await point that is a stage of its own in the async tail
	const stageSite = (call: string, target: string, fn?: Function, at = '') =>
		asyncTail(asyncMode)
			? tailStage(asyncTail(asyncMode)!) +
				awaitSite(call, fn!, asyncMode, target, at) +
				'}\n'
			: awaitSite(call, fn!, asyncMode, target, at)

	// va,rm,rc,re,pa,pf,pj,pt,pu,er,ar
	let code = `${isAsync && !tail ? 'async ' : ''}function route(c){\n`

	if (abortOn) {
		link(emptyResponse, 'emp')
		link(armEntryAbort, 'ea')
		code += `if(ea(c))return emp.clone()\n`
	}

	if (hasStl) code += 'let _stl,_sv\n'

	// a sync route with an async signer: `_sgt` chains it onto the response
	const thenSign = asyncCookieSign && !isAsync
	if (asyncCookieSign && isAsync) code += 'let _sg\n'

	if (hasTrace) {
		const tracers = Reconstruct.trace(hook!, root)
		link(tracers, 'tr')
		link(requestId, 'rid')

		code += tc!.init('tr', 'rid')
	}

	// set by a statement that links no name, see `isBare`
	let inlineUnsafe = false

	// a static route too: `/a` also answers `/a/`, so `path` isn't the route
	// linked: a literal would give every route its own `factoryCache` entry
	if (hasTrace || inference.route) code += `c.route=${link(path, 'ro')}\n`

	const head = code
	code = ''

	code += 'try{\n'
	if (
		responseMode === 'set-with-default-headers' &&
		(inference.set || hasTrace)
	) {
		link(materializeSetHeaders, 'msh')
		code += plain(`msh(c.set)\n`)
	}

	const hasHeaders = inference.headers || !!vali?.headers

	if (inference.query || vali?.query) {
		const channels = (
			getQueryParseChannels ?? getReconstruct()?.getQueryParseChannels
		)?.((vali?.query as any)?.schema)

		const hasA = !!channels?.array
		const hasO = !!channels?.object
		// a Standard Schema can't tell which keys it takes as an array
		const isMulti = !!vali?.query?.mayReturnPromise
		if (hasA) link(channels.array, 'qa')
		if (hasO) link(channels.object, 'qo')

		const parseArgs =
			hasA || hasO || isMulti
				? (hasA ? ',qa' : ',undefined') +
					(hasO ? ',qo' : isMulti ? ',undefined' : '') +
					(isMulti ? ',true' : '')
				: ''

		code += plain(`c.query=pq(c.request.url,c.qi${parseArgs})\n`)
		link(parseQueryFromURL, 'pq')
	}

	let headerExpr = ''
	if (hasHeaders) {
		const h = 'c.request.headers'
		const toJson = `${h}.toJSON`
		const fromEntries = `Object.fromEntries(${h})`
		const headerShorthand = captureHeaderShorthand

		headerExpr =
			headerShorthand === undefined && inAotBuild()
				? `${toJson}?.()??${fromEntries}`
				: (headerShorthand ?? hasHeaderShorthand)
					? `${toJson}()`
					: fromEntries

		code += plain(`c.headers=${headerExpr}\n`)

		if (!hasHeaderShorthand) inlineUnsafe = true
	}

	if (hasBody) {
		const parseLen = isArray(hook?.parse) ? hook!.parse!.length : 0
		if (hasTrace) code += beginTrace('parse', parseLen)

		const parseCode = parse(
			adapter.parse,
			hook,
			vali?.body,
			hasHeaders,
			link,
			buildReport('parse'),
			arm
		)

		const preserveParseStatus = seenKeys.has('es')
		link(ParseError, 'pe')

		code +=
			'try{\n' +
			parseCode +
			`}catch(e){${preserveParseStatus ? 'if(e instanceof es)throw e\n' : ''}throw new pe(e)}\n`

		if (hasTrace) code += endTrace('parse')
		code += abortCheck()
	} else if (hasTrace) code += beginTrace('parse', 0) + endTrace('parse')

	if (hook?.transform?.length || hasTrace) {
		const transformLen = hook?.transform?.length ?? 0
		code += beginTrace('transform', transformLen)
		if (transformLen) {
			link(hook!.transform!, 'tf')
			if (isAsync) code += 'let _tf\n'
			code += mapTransform(
				hook!.transform!,
				asyncMode,
				buildReport('transform'),
				arm,
				abortChainGuard(),
				asyncTail(asyncMode)
			)
		}
		code += endTrace('transform')
		if (transformLen) code += abortCheck()
	}

	for (const [slot, slotIsAsync] of [
		['body', bodyValiIsAsync],
		['headers', headersValiIsAsync],
		['params', paramsValiIsAsync],
		['query', queryValiIsAsync]
	] as const)
		if (vali?.[slot]) {
			link(vali, 'va')
			const value = `va.${slot}.From(c.${slot},${fromArgs(slot, slotIsAsync)})`
			code +=
				slotIsAsync && typeof asyncMode === 'object'
					? stageSite(value, `c.${slot}`, undefined, arm)
					: plain(
							`c.${slot}=${slotIsAsync ? awaitValue(value, arm) : value}\n`
						)
		}

	const pickCookieParser = (
		lazy: boolean,
		defer: boolean,
		syncUnsigned: boolean,
		syncSigned: boolean
	): [key: string, extraArg: string, jarArgs: string] =>
		lazy
			? [link(parseCookieRawLazy, 'pcrl'), '', ',1']
			: defer
				? [link(parseCookieRawLazy, 'pcrl'), ',1', ',2']
				: syncUnsigned
					? [link(parseCookieRawLazy, 'pcrl'), '', '']
					: syncSigned
						? [link(parseCookieRawSigned, 'pcrsg'), '', '']
						: [link(parseCookieRaw, 'pcr'), '', '']

	// without a jar the config is only the signer's, for `set.cookie` writes
	if (cookieConfig && !needsCookie) link(cookieConfig, 'cc')
	else if (cookieConfig) {
		// `_ck` is local to this section: it runs as one unit between await points
		const cookieStart = code.length
		link(buildCookieJar, 'bcj')
		link(cookieConfig, 'cc')

		const asyncLazyVerify =
			asyncCookieSign && cookieConfig.verify === 'lazy' && !vali?.cookie

		const cookieHeaderExpr =
			hasHeaders && !vali?.headers
				? "c.headers['cookie']"
				: "c.request.headers.get('cookie')"

		// unsigned + unvalidated lane: defer per-cookie decode to first
		// access in the jar (no validator/signing observes the raw record)
		const deferDecode =
			!lazyCookieVerify &&
			!hasCookieSign &&
			!cookieValiIsAsync &&
			!vali?.cookie
		const [key, extraArg, jarArgs] = pickCookieParser(
			lazyCookieVerify,
			deferDecode,
			!hasCookieSign && !cookieValiIsAsync,
			syncCookieSign && !cookieValiIsAsync
		)
		const raw = `${key}(${cookieHeaderExpr},cc${extraArg || (key === 'pcr' && asyncLazyVerify ? ',1' : '')})`
		code += `let _ck=${key === 'pcr' ? awaitValue(raw, arm) : raw}\n`

		if (!lazyCookieVerify && vali?.cookie) {
			link(vali, 'va')

			// the merged schema: a guard may require what the route has optional.
			// t.MaybeEmpty is optional as a property only: an empty root jar is still validated
			const cookieRoot = (vali.cookie as any).schema
			const isMaybeEmpty =
				isMaybeEmptySchema ?? getReconstruct()?.isMaybeEmptySchema
			const cookieIsOptional =
				!!cookieRoot?.['~optional'] && !isMaybeEmpty?.(cookieRoot)
			const value = `va.cookie.From(_ck,${fromArgs('cookie', cookieValiIsAsync)})`
			const validateExpr = `_ck=${cookieValiIsAsync ? awaitValue(value, arm) : value}\n`

			if (cookieIsOptional)
				code += `if(Object.keys(_ck).length){${validateExpr}}\n`
			else code += validateExpr
		}

		code += `c.cookie=bcj(c.set,_ck,cc${jarArgs})\n`
		code = code.slice(0, cookieStart) + plain(code.slice(cookieStart))
	}

	const compactEligible = responseMode === 'compact'
	const res = adapter.response
	const responseMap = res.map
	const responseCompact = compactEligible ? res.compact : undefined
	const portableCompact = compactEligible && inAot()
	const hasSet = !compactEligible || (!responseCompact && !portableCompact)

	if (hasSet) link(responseMap, 'rm')
	else link(responseCompact, 'rc')

	const map = hasSet ? 'rm' : 'rc'
	if (portableCompact) link(responseMap, 'rm')

	const mapValue = (value: string) =>
		portableCompact
			? `(rc?rc(${value},c.request,true):rm(${value},c.set,c.request,true))`
			: `${map}(${value},${hasSet ? 'c.set,' : ''}c.request,true)`

	if (isStaticResponse) link(cloneResponse, 'cr')
	if (hasStaticAfterResponse) link(hook!.afterResponse!, 'ar')

	const tracePostDrain = tc ? tc.postDrain() : ''
	const traceNeedsSchedule = !!tc?.needsSchedule

	if (hasDeriveDispose) link(drainDisposables, 'dds')

	const useDdf =
		hasDynamicAfterResponse || (hasStaticAfterResponse && !hasTrace)
	if (useDdf) link(drainDeferred, 'ddf')

	const deriveDisposeOnly = hasDeriveDispose && !hasAfterResponse && !hasTrace
	const disposeGuard = deriveDisposeOnly ? "c['~dispose']&&" : ''

	const scheduleAfterResponse =
		hasAfterResponse || traceNeedsSchedule || hasDeriveDispose
			? (deriveDisposeOnly ? `if(c['~dispose']){\n` : '') +
				`c._arf=true\n` +
				(hasStaticAfterResponse || hasTrace || hasDeriveDispose
					? ''
					: `if(!_stl)queueMicrotask(()=>ddf(c,${isProduction() ? 0 : 1}))\nelse `) +
				`queueMicrotask(async()=>{` +
				`if(_stl){try{for await(const v of _stl){}}catch{}}\n` +
				tracePostDrain +
				beginTrace('afterResponse', hook?.afterResponse?.length ?? 0) +
				(hasStaticAfterResponse && hasTrace
					? mapAfterResponse(
							hook!.afterResponse!,
							buildReport('afterResponse')
						)
					: '') +
				(useDdf
					? `await ddf(c,${hasDynamicAfterResponse && !isProduction() ? 1 : 0}${hasStaticAfterResponse && !hasTrace ? ',ar' : ''})\n`
					: '') +
				// derive values are released after the user's own callbacks
				(hasDeriveDispose ? `await dds(c)\n` : '') +
				endTrace('afterResponse') +
				`})\n` +
				(deriveDisposeOnly ? `}\n` : '')
			: ''

	// Hoisted error and finalizer helpers cannot call route-scoped `_sc`.
	const dedupSchedule =
		!!scheduleAfterResponse && !syncAfterResponse && !syncErrorHook
	const sharedSchedule =
		dedupSchedule || (syncAfterResponse && !!scheduleAfterResponse)

	// A sync-first route (or sync afterResponse finalizer) shares one hoisted
	// `_sc(c,_stl)` so the helper passes its own `_stl`
	const scheduleArgs = tail || syncAfterResponse ? 'c,_stl' : ''
	const scheduleDecl = sharedSchedule
		? `function _sc(${scheduleArgs}){\n${scheduleAfterResponse}}\n`
		: ''

	const schedule = dedupSchedule
		? `_sc(${scheduleArgs})\n`
		: scheduleAfterResponse

	const catchSchedule = dedupSchedule
		? `_sc(${scheduleArgs})\n`
		: sharedSchedule
			? `_sc(c)\n`
			: ''

	abortSchedule = hasDeriveDispose
		? syncAfterResponse
			? catchSchedule
			: schedule
		: ''

	function freThenSchedule(arg: string) {
		const call = `fre(rt,c,${arg})`
		return catchSchedule
			? `if(c._arf)return ${call}\n` +
					`${deriveDisposeOnly ? `if(c['~dispose'])` : ''}c._arf=true\n` +
					`const _fr=${call}\n` +
					`return ${isThen('_fr')}` +
					`?_fr.then((_v)=>{${catchSchedule}return _v\n})` +
					`:(${catchSchedule.trim()},_fr)\n`
			: `return ${call}\n`
	}

	const returnMapped = (onReject: string) =>
		`return ${isThen('_m')}?Promise.resolve(_m).catch(${onReject}):_m\n`

	const mapThenSchedule = (s: string, onReject: string) =>
		`if(${isThen('_m')})return Promise.resolve(_m).then((_v)=>{\n${s}return _v\n},${onReject})\n` +
		s +
		`return _m\n`

	const awaitSign = `_sg=scv(c.set.cookie,cc,c.set)\nif(_sg){${arm ? `${arm}\n` : ''}await _sg}\n`
	const signPrefix = syncCookieSign
		? `scv(c.set.cookie,cc,c.set)\n`
		: asyncCookieSign && isAsync
			? awaitSign
			: ''
	// no cookie and a settled value: map at once, no Promise
	const signMap = (value: string) =>
		thenSign
			? `(c.set.cookie||${isThen('_r')}?_sgt(c,_r,(_r)=>${value}):${value})`
			: value

	// a sync handler may return a pending value that write on done
	// A settled value signs and maps at once, no Promise
	const settleSign = syncCookieSign && !isAsync && !syncAfterResponse

	if (hasCookieSign) link(signCookieValues, 'scv')

	// A body can write while mapping
	// `handleSet` signs again where serialize cookies
	const streamSign = hasCookieSign ? `c.set['~sign']=_sgn\n` : ''

	let factoryHelpers =
		thenSign || settleSign
			? // a pending value settles first: what it writes is signed too
				`function _sgt(c,_r,m){\n` +
				`if(${isThen('_r')})return Promise.resolve(_r).then((_v)=>_sgt(c,_v,m))\n` +
				streamSign +
				`const _sg=scv(c.set.cookie,cc,c.set)\n` +
				`return _sg?_sg.then(()=>m(_r)):m(_r)\n` +
				`}\n`
			: ''

	// first await point inside the error hooks, `-1` without error hooks
	let tailCatch = -1

	if (
		isHandleFunction ||
		hasBeforeHandle ||
		hasAfterHandle ||
		hasMapResponse ||
		hasAfterResponse ||
		hasResponseValidator ||
		hasCookieSign ||
		hasTrace
	) {
		const needsTmp = hasBeforeHandle || hasAfterHandle || hasMapResponse

		// `_v` holds a derive value between its registration and its assignment
		code += `let _r${asyncTail(asyncMode) ? '=_lr' : ''}${needsTmp ? ',tmp' : ''}${hasDeriveDispose ? ',_v' : ''}\n`
		if (typeof asyncMode === 'object') asyncMode.r = true

		if (hasBeforeHandle || hasTrace) {
			const bfLen =
				(beforeHandlePrefix?.length ?? 0) +
				(hook?.beforeHandle?.length ?? 0)
			code += beginTrace('beforeHandle', bfLen)

			if (hasBeforeHandle) {
				if (beforeHandlePrefix) {
					link(beforeHandlePrefix, 'bp')

					const rbpCall = `rbp(bp,c${abortOn ? ',1' : ''})`
					link(
						isAsync
							? runBeforeHandlePrefixAsync
							: runBeforeHandlePrefix,
						'rbp'
					)

					code += `tmp=${isAsync ? awaitValue(rbpCall, arm) : rbpCall}\nif(tmp!==undefined)_r=tmp\n`
				}

				if (hook?.beforeHandle?.length) {
					link(hook.beforeHandle, 'bf')

					const deriveEntries = (
						hook as { '~deriveEntries'?: any[] }
					)['~deriveEntries']

					const chainGuard = abortChainGuard()
					const mapped = mapBeforeHandle(
						hook.beforeHandle,
						deriveEntries,
						link,
						asyncMode,
						buildReport('beforeHandle'),
						chainGuard,
						arm,
						errorClasses
					)

					code += beforeHandlePrefix
						? `if(${chainGuard ? `!${chainGuard}&&` : ''}_r===undefined){\n${mapped}}\n`
						: mapped
				}
			}

			code += endTrace('beforeHandle')
			if (hasBeforeHandle) code += abortCheck()
		}

		if (hasAfterResponse || traceHandleOn || hasDeriveDispose) {
			link(tee, 'tee')
			link(observeStream, 'obs')
		}

		const teeBlock =
			(hasAfterResponse || traceHandleOn || hasDeriveDispose) &&
			!syncAfterResponse
				? emitTee(
						disposeGuard,
						`_sv=_r=_s[0]\n${traceHandleOn ? '_trs' : '_stl'}=_s[1]\n`,
						'_r=_o[0];_stl=_o[1];_sv=_o[2]'
					)
				: ''

		if (traceHandleOn) {
			const handleBody = hasBeforeHandle
				? `if(_r===undefined){\n${callHandler()}${teeBlock}}\n`
				: callHandler() + teeBlock

			code += tc!.wrapHandle(handler, handleBody)
		} else if (isHandleFunction && asyncTail(asyncMode))
			// the handler's await point, a stage of its own in the async tail
			code +=
				tailStage(
					asyncTail(asyncMode)!,
					hasBeforeHandle ? '_r===undefined' : undefined
				) +
				callHandler() +
				teeBlock +
				'}\n'
		else if (hasBeforeHandle)
			code += plain(`if(_r===undefined){\n${callHandler()}${teeBlock}}\n`)
		else code += plain(callHandler() + teeBlock)

		if (teeBlock) abortDiscard = '_sv?.return()\n'
		code += abortCheck()

		if (syncAfterResponse) {
			if (!errorClasses) link(forwardError, 'fe')

			factoryHelpers +=
				scheduleDecl +
				`function _fin(c,_r){let _stl,_sv\ntry{\n` +
				rethrow('_r') +
				emitTee(
					'',
					`_sv=_r=_s[0];_stl=_s[1]\n`,
					`_r=_o[0];_stl=_o[1];_sv=_o[2]`
				) +
				`c.responseValue=_r\n` +
				signPrefix +
				streamSign +
				`const _m=${signMap(mapValue('_r'))}\n` +
				mapThenSchedule(
					sharedSchedule ? `_sc(c,_stl)\n` : scheduleAfterResponse,
					`(_e)=>{_sv?.return()\n${freThenSchedule('_e')}}`
				) +
				`}catch(_e){_sv?.return();throw _e}}\n`

			// Reject promise runs afterResponse like normal throw
			// `_arf` stops a second schedule when `_fin` already queued it
			code +=
				`if(${isThen('_r')})return Promise.resolve(_r).then(${fwd}).then((_v)=>_fin(c,_v)).catch((_e)=>{${freThenSchedule('_e')}})\n` +
				`return _fin(c,_r)\n`
		} else {
			code += plain(rethrow('_r'))
			if (!isAsync) {
				if (!errorClasses) link(forwardError, 'fe')
				// `ie(_r)` is a statement, no `if` to chain an `else` to
				code += `${errorClasses ? '' : 'else '}if(${isThen('_r')})_r=Promise.resolve(_r).then(${fwd})\n`
			}

			if (
				hasAfterHandle ||
				hasMapResponse ||
				hasAfterResponse ||
				hasTrace
			)
				code += plain(`c.responseValue=_r\n`)

			const emitChainHook = (
				name: 'afterHandle' | 'mapResponse',
				alias: string,
				has: boolean
			) => {
				if (!has && !hasTrace) return ''
				const list = hook?.[name]
				return (
					beginTrace(name, list?.length ?? 0) +
					(has
						? mapChainHook(
								list!,
								alias,
								asyncMode,
								buildReport(name),
								abortChainGuard(),
								arm
							)
						: '') +
					endTrace(name) +
					(has
						? abortCheck() +
							// a returned error is forwarded as the handler's is
							(name === 'afterHandle' ? plain(rethrow('_r')) : '')
						: '')
				)
			}

			code +=
				emitChainHook(
					'afterHandle',
					hasAfterHandle ? link(hook!.afterHandle!, 'af') : '',
					hasAfterHandle
				) +
				emitChainHook(
					'mapResponse',
					hasMapResponse ? link(hook!.mapResponse!, 'mr') : '',
					hasMapResponse
				)

			if (hasResponseValidator) {
				link(ElysiaStatus, 'es')
				link(StatusMap, 'sm')

				let pick = ''
				let i = 0
				for (const [status, v] of vali!.response!) {
					link(status, `vs${i}`)
					link(v, `vr${i}`)
					pick += `_st==vs${i}?vr${i}:`
					i++
				}
				pick += 'undefined'

				if (!tailPass)
					factoryHelpers += `function _pk(_st){return ${pick}}\n`

				const encodeResponse = (expr: string) => {
					const sync = `_vr.EncodeFrom(${expr},'response')`
					return responseValiAsync
						? awaitValue(
								`(_vr.mayReturnPromise?_vr.EncodeFrom(${expr},'response',true):${sync})`,
								arm
							)
						: sync
				}

				// a generator's chunks are cleaned by the stream handler, once
				// the status it sends them with is known
				const streamClean = `c.set['~chunk']=_pk\n`
				const validateTarget = (target: string) =>
					`{\nc['~validated']=_st\n${target}=${encodeResponse(target)}\n}\n`

				code += plain(
					`if(_r instanceof es){\n` +
						`const _st=_r.status,_vr=_pk(_st)\n` +
						// form() with a file is a promise off Bun
						(isAsync && !tail
							? `if(_vr&&_r.response instanceof Promise)_r.response=${awaitValue('_r.response', arm)}\n`
							: '') +
						`if(typeof _r.response?.next==='function')${streamClean}` +
						`else if(_vr)${validateTarget('_r.response')}` +
						`}else if(typeof _r?.next==='function')${streamClean}` +
						`else if(!(_r instanceof Response)` +
						`&&!(_r instanceof ReadableStream)){\n` +
						// a named status ('Created') validates as the code it is sent with
						`const _sr=c.set.status??200,_st=typeof _sr==='string'?(sm[_sr]??_sr):_sr,_vr=_pk(_st)\n` +
						`if(_vr)${validateTarget('_r')}` +
						`}\n`
				)
				code += abortCheck()
			}

			const deferSchedule = !!schedule

			// signing rewrites each value to its wire form: a pending value
			// signs only once it settles, or a continuation that reads a
			// cookie back would extend the signed string
			code += plain((settleSign ? '' : signPrefix) + streamSign)
			const mapped = mapValue('_r')
			const finalMap = settleSign
				? `(${isThen('_r')}?_sgt(c,_r,(_r)=>${mapped}):(${signPrefix.trim()},${mapped}))`
				: signMap(mapped)
			const liveErr = hasStl ? ',_stl,_sv' : ''
			const onMapReject = syncErrorHook
				? `(_e)=>_ce(_e,c${liveErr})`
				: dedupSchedule
					? `(_e)=>{${freThenSchedule('_e')}}`
					: `(_e)=>fre(rt,c,_e)`

			if (tail)
				// suspends only on a thenable map, still inside the route's try
				code +=
					`let _m\n${stageSite(finalMap, '_m')}` +
					(deferSchedule ? schedule : '') +
					`return _m\n`
			else if (isAsync)
				code += deferSchedule
					? `let _m=${finalMap}\nif(!(_m instanceof Response)&&${isThen('_m')})_m=await _m\n${schedule}return _m\n`
					: `const _m=${finalMap}\nreturn _m instanceof Response||!${isThen('_m')}?_m:await _m\n`
			else {
				code += `const _m=${finalMap}\n`
				code += deferSchedule
					? mapThenSchedule(schedule, onMapReject)
					: returnMapped(onMapReject)
			}
		}
	} else {
		code += plain(
			`const _m=${mapValue(staticExpr)}\n` +
				returnMapped('(_e)=>fre(rt,c,_e)')
		)
	}

	if (hasErrorHook || hasTrace) {
		const endErr = endTrace('error')
		let body = ''

		if (hasTrace) body += tc!.catchBegin(hook?.error?.length ?? 0)

		if (hasErrorHook) {
			link(hook!.error!, 'er')
			link(applyErrorStatus, 'aes')

			const allowUnsafeDetail =
				!!root['~config']?.allowUnsafeValidationDetails

			let errorJar = ''
			if (cookieConfig && needsCookie) {
				const [key, extraArg, jarArgs] = pickCookieParser(
					hasCookieSign && syncCookieSign,
					!hasCookieSign,
					false,
					false
				)

				const raw = `${key}(c.request.headers.get('cookie'),cc${extraArg || (asyncCookieSign ? ',1' : '')})`
				errorJar =
					// a forged signed cookie reads as absent: the error stays the client's
					(hasCookieSign ? `c.set['~forgedAbsent']=1\n` : '') +
					`c.cookie??=bcj(c.set,${asyncCookieSign ? awaitValue(raw, arm) : raw},cc${jarArgs})\n`
			}

			const errorHead = plain(
				`c.error=e\n` +
					(allowUnsafeDetail
						? `if(e?.['~verr']===true)e.allowUnsafeValidationDetails=true\n`
						: ``) +
					`aes(c,e)\n` +
					errorJar
			)
			if (typeof asyncMode === 'object') {
				// `e` is live; the catch's own `_r` is only ever an await target
				tailCatch = asyncMode.n
				asyncMode.r = false
				asyncMode.e = true
			}

			// the hooks ran here: `fre` settles what they decided, see
			// `createErrorHandler`. An aborted request ends before it
			const beforeSettle =
				endErr +
				(abortOn
					? `if((${arm}).aborted){${hasDeriveDispose ? schedule : ''}return emp.clone()}\n`
					: '')
			const settle = (result: string) =>
				beforeSettle + freThenSchedule(`e,undefined,${result},1`)

			body +=
				errorHead +
				(abortOn && asyncCookieSign
					? `if(${abortPeek}){${beforeSettle}}\n`
					: '') +
				`let _r\n` +
				mapError(
					hook!.error!,
					asyncErrorHook ? true : asyncMode,
					arm,
					settle('_r'),
					abortChainGuard(),
					asyncTail(asyncMode)
				) +
				settle('undefined')
		} else body += endErr + freThenSchedule('e')

		// a hook that throws, or the head before them: MASKED, no hook runs again
		const hookThrew = `catch(_ee){${endErr}${freThenSchedule(
			hasErrorHook ? '_ee,undefined,undefined,2' : '_ee'
		).trimEnd()}}}\n`
		// a sync-first route hoists its error hooks too: JSC compiles a catch
		// clause in time quadratic in its size
		const syncFirst = typeof asyncMode === 'object' && !asyncMode.async

		if (syncErrorHook || syncFirst) {
			const live = syncFirst
				? (asyncMode as TailMode).live
				: hasStl
					? ',_stl,_sv'
					: ''
			factoryHelpers += `${asyncErrorHook ? 'async ' : ''}function _ce(e,c${live}){${abortOn ? 'let _as\n' : ''}try{\n${body}}${hookThrew}`
			code += `}catch(e){return _ce(e,c${live})}\n`
		} else code += `}catch(e){try{\n${body}}${hookThrew}`
	} else code += `}catch(e){${freThenSchedule('e')}}\n`

	// the async tail's pipeline: `_t` wraps it (see below)
	if (tailPass) return code as unknown as CompiledHandler

	code += '}'

	const decl = (n: string, s: string) =>
		abortOn && s.includes(n) ? `let ${n}\n` : ''
	code =
		head +
		decl('_as', code) +
		decl('_av', code) +
		(tail || syncAfterResponse ? '' : scheduleDecl) +
		code

	if (tail) {
		const { n, live, sites } = asyncMode as TailMode
		const pass: TailMode = { async: true, n: 0, live, sites: [] }
		const pipeline = compileHandlerJit(
			method,
			path,
			handler,
			root,
			errorRoot,
			hook,
			adapter,
			isHandleFunction,
			isStaticResponse,
			errorClasses,
			state,
			shape,
			pass
		) as unknown as string

		if (
			pass.sites.join('\n') !== sites.join('\n') ||
			!pipeline.startsWith('try{\n')
		)
			throw new Error('[elysia] async tail out of step with its route')

		factoryHelpers +=
			scheduleDecl +
			`async function _t(c,_rk,_y,_lr,_le${live}){\n` +
			decl('_as', pipeline) +
			'try{\n' +
			// resuming inside the error hooks: enter the catch with the error
			(tailCatch !== -1 && tailCatch < n
				? `if(_rk>=${tailCatch})throw _le\n`
				: '') +
			pipeline.slice(5) +
			'}\n'
	}

	if (hasCookieSign) {
		const wrapFre = (s: string) => s.replaceAll('fre(rt,c,', '_sfre(rt,c,')
		code = wrapFre(code)
		factoryHelpers =
			wrapFre(factoryHelpers) +
			`function _sgn(s){return scv(s.cookie,cc,s)}\nfunction _sfre(rt,c,e,_s,r,p){return fre(rt,c,e,_sgn,r,p)}\n`
	}

	if (factoryHelpers)
		code = `(function(){\n${factoryHelpers}return ${code}})()`

	const alias = aliasKeys.join(',')
	const isGeneratorHandler =
		isHandleFunction &&
		(handler as Function).constructor.name.endsWith('GeneratorFunction')

	// every other statement links a name, so `alias` tells what the route does
	const isBare =
		isHandleFunction && !isGeneratorHandler && !hasTrace && !inlineUnsafe

	const withLight = (
		compiled: CompiledHandler,
		lean?: boolean,
		settled?: boolean
	) => {
		if (lightEligible) compiled['~light'] = true
		if (!abortOn) compiled['~noAbort'] = true
		if (lean) compiled['~lean'] = true
		// a custom mapper may reject after the route's own catch
		if (settled && adapter.response === defaultAdapter.response)
			compiled['~settled'] = true

		return compiled
	}

	const fullAlias = alias ? `rt,fre,${alias}` : 'rt,fre'
	captureHandler(
		{
			method,
			path,
			alias: fullAlias,
			code,
			k: shape,
			light: lightEligible,
			setCookie: canSetCookie
		},
		isBare && !hasCookieSign ? [headerExpr, mapValue] : undefined
	)
	onEmit?.(code)
	if (vali) vali.response = undefined

	if (isBare) {
		const inline = inlineAlias.exec(alias)
		if (
			inline &&
			(!inline[6] || !isAsync) &&
			(!inline[1] || !!inline[7]) &&
			(!inline[7] || !hasCookieSign)
		) {
			const isDefaultAdapter = res === defaultAdapter.response
			const defaultSet =
				!inAot() &&
				responseMode === 'default-headers' &&
				isBun &&
				isDefaultAdapter
					? ((createContext(errorRoot) as any)['~defaultSet'] as
							| Context['set']
							| undefined)
					: undefined

			const defaultInit = defaultSet
				? ((defaultSet.headers as any)[defaultHeaderInit] as
						| ResponseInit
						| undefined)
				: undefined

			let lane =
				inline[5] === 'rc'
					? createInlineHandler(
							responseCompact!,
							handler as any,
							0,
							!!inline[4],
							undefined,
							undefined,
							isDefaultAdapter
						)
					: createInlineHandler(
							responseMap as any,
							handler as any,
							inline[2] ? 2 : 1,
							!!inline[4],
							defaultSet,
							defaultInit,
							isDefaultAdapter && !!defaultInit
						)

			if (inline[4])
				lane = createBodyHandler(
					lane,
					adapter.parse,
					!!inline[3],
					hasHeaders,
					!!inline[1],
					errorRoot,
					fre,
					isAsync
				)
			else {
				if (inline[3] || hasHeaders)
					lane = createInputHandler(lane, !!inline[3], hasHeaders)
				if (inline[7])
					lane = wrapErrorHandler(
						lane,
						errorRoot,
						fre,
						!!inline[1],
						isAsync
					)
			}

			return withLight(
				lane,
				inline[5] === 'rc' || !!defaultSet,
				!!(inline[4] || inline[7])
			)
		}
	}

	// per route, hit or miss: a fresh isolate still needs `new Function`
	recordJitProbe('handler:new-function')

	const key = fnv1a(code, fnv1a(fullAlias + '\n'))
	let factory = factoryCache.get(key)
	if (
		!factory ||
		factory + '' !==
			`function anonymous(h,${fullAlias}\n) {\nreturn ${code}\n}`
	) {
		if (factoryCache.size >= FACTORY_CACHE_LIMIT)
			evictOldestHalf(factoryCache)

		// eslint-disable-next-line sonarjs/code-eval
		factory = new Function('h', fullAlias, `return ${code}`)
		factoryCache.set(key, factory)
	}

	return withLight(
		factory(handler, ...paramValues),
		!hasSet && !hasCookieSign && !code.includes('c.set'),
		!hasTrace
	)
}
