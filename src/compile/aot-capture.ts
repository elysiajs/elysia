// Build-time only implementation
import { Compile, Build } from 'typebox/schema'
import type { TSchema } from 'typebox/type'
import { Default } from '../type/typebox-value-ops'

import {
	aotActivationError,
	Capture,
	captureImpl,
	CompilerState,
	setCaptureImpl,
	type BareRoute,
	type CaptureImpl,
	type CapturedHandler,
	type CapturedValidator,
	type CheckBuildResult,
	type CompiledSnapshot,
	type CompilerSession,
	type ValidatorSlot
} from './aot'

import { buildCoercedFromPlan, captureCoercePlan } from '../type/coerce'
import {
	buildFrozenCheck,
	captureCustomErrors
} from '../type/validator/frozen-check'
import {
	captureStringCodecEntries,
	compileWithBuild
} from '../type/validator/string-codec-aot'
import {
	applyPrecomputed,
	buildDefaultClonerSource,
	buildObjectDefaultMergeSource,
	stableStringify,
	createMergerFromSource,
	setDefaultProbeImpl,
	verifyPreallocatableDefault
} from '../type/validator/default-precompute'
import {
	isCapturedBridgeFree,
	isCompactWalkable
} from './handler/frozen-validator'
import { isAsyncPredicate } from '../type/elysia/file-type'
import { nullObject } from '../utils'
import { env } from '../universal'
import { collectExternals } from './aot-reconstruct'
import {
	captureMirrorCodecs,
	captureMirrorUnions,
	installReconstructImpl
} from './aot-emit'
import { getExactMirror } from '../type/validator/exact-mirror'

// ─── capture-only default-precompute probes ────────────────────────────────
// Moved out of src/type/validator/default-precompute.ts (runtime graph) and
// injected back via `setDefaultProbeImpl`; only `validate=true` (capturing)
// paths ever reach them.

function emptyContainers(node: any, depth: number): unknown {
	if (depth <= 0 || !node || typeof node !== 'object') return
	const kind = node['~kind']

	if (kind === 'Object' || node.type === 'object') {
		const out: Record<string, unknown> = nullObject()

		const props = node.properties ?? nullObject()
		for (const key in props)
			if (Object.hasOwn(props, key)) {
				const child = emptyContainers(props[key], depth - 1)
				if (child !== undefined) out[key] = child
			}
		return out
	}

	if (
		(kind === 'Array' || node.type === 'array') &&
		node.items &&
		!Array.isArray(node.items)
	) {
		const element = emptyContainers(node.items, depth - 1)
		return element === undefined ? [] : [element]
	}
}

// Build-time probes for `validateMergeSource`: empty containers, a fully-nested
// fill, and a present sentinel at each top-level slot (passthrough must not be
// clobbered by a default).
function* mergeProbes(schema: any): Generator<unknown> {
	yield {}
	yield []

	const filled = emptyContainers(schema, 6)
	if (filled !== undefined) yield filled

	const kind = schema['~kind']
	if (kind === 'Object' || schema.type === 'object') {
		const props = schema.properties ?? nullObject()
		for (const key in props)
			if (Object.hasOwn(props, key)) {
				yield { [key]: PROBE_SENTINEL }
				const child = emptyContainers(props[key], 6)
				if (child !== undefined) yield { [key]: child }
			}
	} else if (
		(kind === 'Array' || schema.type === 'array') &&
		schema.items &&
		!Array.isArray(schema.items)
	) {
		yield [PROBE_SENTINEL]
		const element = emptyContainers(schema.items, 6)
		if (element !== undefined) yield [element, element]
	}
}

function validateMergeSource(schema: TSchema, source: string): boolean {
	const merger = createMergerFromSource(source)
	if (!merger) return false

	for (const probe of mergeProbes(schema)) {
		let expected: unknown
		try {
			expected = Default(schema, structuredClone(probe))
		} catch {
			return false
		}

		let actual: unknown
		try {
			actual = merger(structuredClone(probe))
		} catch {
			return false
		}

		if (stableStringify(expected) !== stableStringify(actual)) return false
	}

	return true
}

const PROBE_SENTINEL = '__elysia_default_probe__'

function* defaultProbes(
	pod: Record<string, unknown>
): Generator<Record<string, unknown>> {
	yield {}

	for (const k in pod) {
		yield { [k]: PROBE_SENTINEL }

		const d = pod[k]
		if (d && typeof d === 'object' && !Array.isArray(d)) {
			yield { [k]: {} }

			for (const k2 in d as Record<string, unknown>) {
				yield { [k]: { [k2]: PROBE_SENTINEL } }
				break
			}
		}
	}
}

function validateObjectDefault(
	schema: TSchema,
	pod: Record<string, unknown>
): boolean {
	for (const probe of defaultProbes(pod)) {
		let expected: unknown
		try {
			expected = Default(schema, structuredClone(probe))
		} catch {
			return false
		}

		const actual = applyPrecomputed(pod, structuredClone(probe))
		if (stableStringify(expected) !== stableStringify(actual)) return false
	}

	return true
}

setDefaultProbeImpl({ validateMergeSource, validateObjectDefault })

// ───────────────────────────────────────────────────────────────────────────

function externalsShape(schema: unknown) {
	let out = ''
	for (const e of collectExternals(schema))
		out += e instanceof RegExp ? 'r' : typeof e === 'function' ? 'f' : 'v'

	return out
}

function sourceOnlyValidator(schema: TSchema) {
	const buildResult = Build(schema)
	let full: any | undefined

	return new Proxy({} as any, {
		get(_, prop) {
			if (prop === 'buildResult') return buildResult

			const f = (full ??= Compile(schema))
			const value = (f as any)[prop]

			return typeof value === 'function' ? value.bind(f) : value
		}
	})
}

function maybeCapture(args: {
	aot: { method: string; path: string }
	slot: ValidatorSlot
	hasRef: boolean
	originalSchema: any
	schema: any
	hasCodec: boolean
	hasDefault: boolean
	coerces: unknown
	normalize: boolean | 'exactMirror' | 'typebox' | undefined
	buildResult: CheckBuildResult
}) {
	const {
		aot,
		slot,
		hasRef,
		originalSchema,
		schema,
		hasCodec,
		hasDefault,
		coerces,
		normalize,
		buildResult
	} = args
	const loc = { method: aot.method, path: aot.path, slot }

	if (
		hasCodec &&
		!hasRef &&
		coerces &&
		normalize !== false &&
		normalize !== 'typebox'
	) {
		const plan = captureCoercePlan(originalSchema, schema)
		if (
			plan &&
			externalsShape(buildCoercedFromPlan(originalSchema, plan)) ===
				externalsShape(schema)
		)
			Capture.set(loc, { coercePlan: plan })
	}

	const defaultFastPathCapture: Partial<CapturedValidator> = {
		precomputeSafe: undefined,
		precomputedDefault: undefined,
		precomputeNull: undefined,
		precomputedObjectDefault: undefined,
		defaultCloner: undefined,
		objectDefaultMerger: undefined
	}

	if (hasDefault) {
		const defaults = verifyPreallocatableDefault(schema as TSchema)
		if (defaults) {
			defaultFastPathCapture.precomputeSafe = true
			defaultFastPathCapture.precomputedDefault = defaults.pd
			defaultFastPathCapture.precomputeNull = defaults.pn
			defaultFastPathCapture.precomputedObjectDefault = defaults.pod
			defaultFastPathCapture.defaultCloner =
				defaults.pd !== undefined
					? buildDefaultClonerSource(defaults.pd)
					: undefined

			defaultFastPathCapture.objectDefaultMerger =
				defaults.ms ??
				(defaults.pod !== undefined
					? buildObjectDefaultMergeSource(defaults.pod)
					: undefined)
		}
	}

	Capture.set(loc, defaultFastPathCapture)

	const customErrors = captureCustomErrors(schema)
	if (customErrors) Capture.set(loc, { customErrors })

	const innerCodecs = captureStringCodecEntries(schema as TSchema)
	if (innerCodecs) Capture.set(loc, { innerCodecs })

	const cf = buildFrozenCheck(buildResult, schema)
	if (!cf) return

	Capture.set(loc, {
		...cf,
		async: buildResult.external.variables.some(isAsyncPredicate),
		hasDefault,
		hasCodec,
		hasRef
	})
}

function captureMirror(
	schema: any,
	aot: { method: string; path: string },
	slot: ValidatorSlot,
	sanitize: unknown
) {
	const createMirror = getExactMirror()
	if (!createMirror) return

	try {
		const emitted = createMirror(schema, {
			Compile: compileWithBuild,
			sanitize: sanitize as any,
			emit: true
		}) as { source?: string; externals?: any }

		if (typeof emitted?.source === 'string') {
			const ext = emitted.externals

			const loc = { method: aot.method, path: aot.path, slot }

			// `ext.hof` comes back from the live config, not the manifest
			const u = ext?.unions.length
				? captureMirrorUnions(schema, ext.unions)
				: undefined

			if (u || !ext?.unions.length)
				Capture.set(loc, {
					mirror: { source: emitted.source, hasExternals: !!ext, u }
				})
		}
	} catch {}
}

function captureCodecMirror(
	schema: any,
	aot: { method: string; path: string },
	slot: ValidatorSlot,
	sanitize: unknown,
	dir: 'decode' | 'encode'
) {
	const createMirror = getExactMirror()
	if (!createMirror) return

	const dirOpt = dir === 'decode' ? { decode: true } : { encode: true }

	try {
		const emitted = createMirror(schema, {
			Compile: compileWithBuild,
			sanitize: sanitize as any,
			...dirOpt,
			emit: true
		}) as { source?: string; externals?: any }

		if (typeof emitted?.source === 'string') {
			const ext = emitted.externals

			if (ext?.codecs && captureMirrorCodecs(schema, ext.codecs, dir)) {
				let u: { identifier: string; code: string }[][] | undefined

				if (ext.unions?.length) {
					u = captureMirrorUnions(schema, ext.unions)
					if (!u) return
				}

				const mirror = { source: emitted.source, hasExternals: true, u }
				Capture.set(
					{ method: aot.method, path: aot.path, slot },
					dir === 'decode'
						? { decodeMirror: mirror }
						: { encodeMirror: mirror }
				)
			}
		}
	} catch {}
}

// sealed slots whose schema carries a coercion/codec node
const compactErrorWarned = new Set<string>()

const isVerboseAotWarnings = () => !!env.ELYSIA_AOT_VERBOSE

function warnCompactErrorLoss(
	aot: { method: string; path: string },
	slot: ValidatorSlot
) {
	const key = `${aot.method}\0${aot.path}\0${slot}`
	if (compactErrorWarned.has(key)) return

	compactErrorWarned.add(key)

	if (isVerboseAotWarnings())
		console.warn(
			`[elysia-aot]: sealed validator for ${aot.method} ${aot.path} (${slot}) ` +
				`carries a coercion/codec schema; its 422 error detail will name the ` +
				`offending field coarsely (best-effort) instead.`
		)
}

// @internal flush the aggregated compact-error summary at capture end
function flushCompactErrorWarnings() {
	const total = compactErrorWarned.size
	if (total > 0 && !isVerboseAotWarnings()) {
		const plural = total === 1 ? '' : 's'
		const verb = total === 1 ? 'carries' : 'carry'
		console.warn(
			`[elysia-aot]: ${total} sealed validator slot${plural} ` +
				`${verb} a coercion/codec schema; 422 error details will be coarse ` +
				`(best-effort). Set ELYSIA_AOT_VERBOSE=1 for per-route detail.`
		)
	}

	compactErrorWarned.clear()
}

function captureBridgeFree(
	aot: { method: string; path: string },
	slot: ValidatorSlot,
	rawSchema: unknown
) {
	const loc = { method: aot.method, path: aot.path, slot }
	const captured = Capture.get(loc)

	if (captured) {
		const coerced =
			captured.coercePlan && typeof rawSchema !== 'string'
				? buildCoercedFromPlan(rawSchema as any, captured.coercePlan)
				: rawSchema

		const bridgeFree = isCapturedBridgeFree(captured, rawSchema, coerced)

		Capture.set(loc, { bridgeFree })

		if (bridgeFree && !isCompactWalkable(coerced))
			warnCompactErrorLoss(aot, slot)
	}
}

export function beginValidatorCapture() {
	if (captureImpl === undefined) throw aotActivationError()

	const active = CompilerState.session
	if (active?.capture !== undefined) {
		if (active.explicitCapture)
			throw new Error(
				'[elysia-aot]: A capture session is already active.'
			)

		active.explicitCapture = true
		return
	}

	if (active && !active.external)
		throw new Error('[elysia-aot]: A compiler session is already active.')

	const session =
		active ?? (CompilerState.session = CompilerState.newSession())
	session.external = true
	session.explicitCapture = true
	session.capture = new Map()
}

export function abortCapture() {
	const session = CompilerState.session
	if (!session?.external) return

	session.capture = undefined
	session.handlerCapture = undefined
	session.sucroseCache.clear()
	CompilerState.session = undefined

	flushCompactErrorWarnings()
}

function endCaptureSession(session: CompilerSession) {
	if (
		session.external &&
		!session.app &&
		!session.capture &&
		!session.handlerCapture
	) {
		session.sucroseCache.clear()
		CompilerState.session = undefined
	}
}

export function endValidatorCapture() {
	const session = CompilerState.session
	const captured = session?.capture ? [...session.capture.values()] : []
	if (session) {
		session.capture = undefined
		endCaptureSession(session)
	}

	flushCompactErrorWarnings()

	return captured
}

export function endHandlerCapture(): CapturedHandler[] {
	const session = CompilerState.session
	const captured = session?.handlerCapture
		? [...session.handlerCapture.values()]
		: []

	if (session) {
		session.handlerCapture = undefined
		endCaptureSession(session)
	}

	return captured
}

/** @internal preserve registry around in-process AOT analysis */
export const snapshotCompiled = (): CompiledSnapshot => CompilerState.registry

/** @internal restore registry after in-process AOT analysis */
export function restoreCompiled(snapshot: CompiledSnapshot) {
	CompilerState.registry = snapshot
}

function captureHandler(v: CapturedHandler, bare?: BareRoute) {
	const session = CompilerState.session
	if (!session) return
	// the same object: a WebSocket route sets `cookie` on it later
	;(session.handlerCapture ??= new Map()).set(
		`${v.method}\0${v.path}`,
		Object.assign(v, bare && emitBareBody(v.alias, ...bare))
	)
}

function captureSet(
	loc: { method: string; path: string; slot: ValidatorSlot },
	partial: Partial<CapturedValidator>
) {
	const capture = CompilerState.session?.capture
	if (!capture) return

	const { method, path, slot } = loc
	const k = `${method}_${path}_${slot}`

	let e = capture.get(k)
	if (!e) capture.set(k, (e = { method, path, slot }))

	Object.assign(e, partial)
}

const aotBareBodyAlias =
	/^rt,fre,(emp,ea,)?(msh,)?(pq,)?nc,hb,pj,pd,pe,(rc,rm|rc|rm)(,er,aes)?$/

/** The same route as a plain function that settles its promises with `.then()` */
function emitBareBody(
	alias: string,
	headerExpr: string,
	mapExpr: (value: string) => string
) {
	const m = aotBareBodyAlias.exec(alias)
	if (!m || (m[1] && !m[5])) return

	const abortOn = !!m[1]
	const hasMsh = !!m[2]
	const hasQuery = !!m[3]
	const mapGroup = m[4]!
	const abortCheck = abortOn ? "if(c['~sig']?.aborted)return emp.clone()\n" : ''
	const mapReturn = (expr: string, arm: boolean) => {
		const mapped = mapExpr(expr)
		const syncRet = abortOn ? "c['~sig']?.aborted?emp.clone():_m" : '_m'
		const onFulfill = abortOn
			? "(_x)=>c['~sig']?.aborted?emp.clone():_x"
			: 'undefined'
		return (
			`const _m=${mapped}\n` +
			`if(_m instanceof Response||typeof _m?.then!=='function')return ${syncRet}\n` +
			(arm && abortOn ? "c['~sig']??=c.request.signal\n" : '') +
			`return Promise.resolve(_m).then(${onFulfill},(_e)=>fre(rt,c,_e))\n`
		)
	}

	const code =
		'(function(){\n' +
		'function _fin(c){\n' +
		'try{\n' +
		(hasMsh ? 'msh(c.set)\n' : '') +
		'const _r=h(c)\n' +
		"if(_r instanceof Error&&typeof _r?.then!=='function')throw _r\n" +
		"if(typeof _r?.then==='function'){\n" +
		(abortOn ? "c['~sig']??=c.request.signal\n" : '') +
		'return Promise.resolve(_r).then((_v)=>{\n' +
		abortCheck +
		'if(_v instanceof Error)return fre(rt,c,_v)\n' +
		'try{\n' +
		mapReturn('_v', false) +
		'}catch(_e){return fre(rt,c,_e)}\n' +
		'},(_e)=>fre(rt,c,_e))\n' +
		'}\n' +
		mapReturn('_r', true) +
		'}catch(_e){return fre(rt,c,_e)}\n' +
		'}\n' +
		'return function route(c){\n' +
		(abortOn ? 'if(ea(c))return emp.clone()\n' : '') +
		'try{\n' +
		'const _req=c.request\n' +
		(hasQuery ? 'c.query=pq(_req.url,c.qi)\n' : '') +
		(headerExpr
			? `c.headers=${headerExpr}\nconst _ct=c.headers['content-type']||''\n`
			: "const _rh=_req.headers,_ct=_rh.get('content-type')||''\n") +
		'if(_ct){\n' +
		"const _ce=_ct==='application/json'?'application/json':nc(_ct)\n" +
		'if(_ce){\n' +
		(headerExpr ? 'const _rh=_req.headers\n' : '') +
		"const _cl=_rh.get('content-length')\n" +
		"if(_cl!==null?_cl!=='0':_rh.get('transfer-encoding')!==null||_req.body!=null){\n" +
		'let _p\n' +
		"try{_p=(_ce==='application/json'||_ce.endsWith('+json'))?pj(c):pd(c,_ce)}catch(_e){return fre(rt,c,new pe(_e))}\n" +
		"if(_p instanceof Promise||typeof _p?.then==='function'){\n" +
		(abortOn ? "c['~sig']??=_req.signal\n" : '') +
		'return (_p instanceof Promise?_p:Promise.resolve(_p)).then((_b)=>{\n' +
		abortCheck +
		'c.body=_b\n' +
		'return _fin(c)\n' +
		'},(_e)=>fre(rt,c,new pe(_e)))\n' +
		'}\n' +
		'c.body=_p\n' +
		'}\n' +
		'}\n' +
		'}\n' +
		'return _fin(c)\n' +
		'}catch(_e){return fre(rt,c,_e)}\n' +
		'}\n' +
		'})()'

	return {
		alias:
			'rt,fre,' +
			(abortOn ? 'emp,ea,' : '') +
			(hasMsh ? 'msh,' : '') +
			(hasQuery ? 'pq,' : '') +
			'nc,pj,pd,pe,' +
			mapGroup,
		code
	}
}

setCaptureImpl({
	handler: captureHandler,
	set: captureSet,
	sourceOnlyValidator,
	maybeCapture,
	captureMirror,
	captureCodecMirror,
	captureBridgeFree
} satisfies CaptureImpl)

installReconstructImpl()
