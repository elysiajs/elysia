import { env } from '../universal'
import { assign, freeze, isNotEmpty, nullObject } from '../utils'
import packageJson from '../../package.json'
import type { CoerceNode } from '../type/coerce'
import type { gatherCookieConfig } from '../type/cookie-config'
import type {
	collapseCoercionErrors,
	findSchemaError
} from '../type/validation-error'
import type {
	snapshotHookSchemas,
	snapshotSchema
} from '../schema-snapshot'
import type {
	getQueryParseChannels,
	isMaybeEmptySchema,
	schemaMediaKind
} from '../type/jit-schema'
import type { replayHandler, routeShape } from './handler/route-shape'
import type { resolveHandlerParams } from './handler/params'
import type { buildFrozenRouteValidator } from './handler/frozen-validator'
import type { buildFindCustomError } from '../type/validator/custom-error'
import type { checkFileTypes } from '../type/elysia/file-type'
import type { ValidatorOptions } from '../validator'

export const AOT_MANIFEST_FORMAT = 16

export interface AotFingerprint {
	abi: string
}

// the owning app: an instance's `~programId` getter returns itself
export interface ProgramId {
	readonly '~programId': ProgramId
}

let sharedAotFingerprint: AotFingerprint | undefined

export const createAotFingerprint = () =>
	(sharedAotFingerprint ??= freeze({
		abi: `${packageJson.version}:${AOT_MANIFEST_FORMAT}`
	}))

export interface CompilerSession {
	readonly sucroseCache: Map<number, { content: string; inference: unknown }>
	capture?: Map<string, CapturedValidator>
	handlerCapture?: Map<string, CapturedHandler>
	app?: object
	external?: true
	explicitCapture?: true
}

let activeSession: CompilerSession | undefined

const newCompilerSession = (): CompilerSession => ({
	sucroseCache: new Map()
})

export function beginCompilerSession(app: object): CompilerSession {
	const session = activeSession ?? (activeSession = newCompilerSession())
	if (env.ELYSIA_AOT_BUILD && !session.external) {
		session.external = true
		session.capture = new Map()
	}

	if (session.app && session.app !== app)
		throw new Error('[Elysia] Another compiler session is already active.')

	session.app = app
	;(app as { ['~compilerSession']?: CompilerSession })['~compilerSession'] =
		session

	return session
}

export function endCompilerSession(
	app: object,
	session: CompilerSession,
	failed = false
) {
	const holder = app as { ['~compilerSession']?: CompilerSession }
	if (holder['~compilerSession'] === session)
		delete holder['~compilerSession']

	if (session.app === app) session.app = undefined
	if (session.external && (!failed || session.explicitCapture)) return

	session.sucroseCache.clear()
	session.capture = undefined
	session.handlerCapture = undefined
	if (activeSession === session) activeSession = undefined
}

export const getCompilerSession = () => activeSession

export type ValidatorSlot =
	| 'body'
	| 'query'
	| 'params'
	| 'headers'
	| 'cookie'
	| `response:${number}`

export type FrozenCheckFactory = (
	External: unknown
) => (value: unknown) => boolean

export type FrozenMirrorFactory = (
	deps?: unknown
) => (value: unknown) => unknown

export interface FrozenMirror {
	/**
	 * Without `u` or sanitize: `(v) => cleaned` directly
	 * With either: `({ unions, h0..hN }) => (v) => cleaned`
	 */
	s: FrozenMirrorFactory | ((value: unknown) => unknown)
	// unions (`u[ui][i]`)
	u?: FrozenCheckFactory[][]
}

export type FrozenBothFactory = (
	External: unknown,
	// `d` (`{ unions }` from the entry's `u`, `h0..hN` from sanitize) feeds the mirror
	d: unknown
) => {
	check?: (value: unknown) => boolean
	clean?: (value: unknown) => unknown
}

export interface FrozenValidator {
	/** The check factory. Absent → the check JITs (only the mirror was frozen). */
	c?: FrozenCheckFactory
	// exact-mirror clean
	m?: FrozenMirror
	// decode mirror
	// `{ unions, codecs }`: codecs rebuilt from the live schema's `~codec.decode`
	dm?: FrozenMirror
	// encode mirror
	em?: FrozenMirror
	/** Merged check + clean (present iff a slot froze BOTH; supersedes `c`/`m`). */
	cm?: FrozenBothFactory
	/** Union branch checks for the merged mirror (entry-level `m.u`). */
	u?: FrozenCheckFactory[][]
	// TypeBox Externals, eg. Refine
	e?: 1
	// isAsync
	a?: 1
	// hasDefault
	d?: 1
	// hasCodec
	k?: 1
	// hasRef
	r?: 1
	// precompute-safe
	ps?: 1
	// precomputed default for absent input (`Default(schema, undefined)`)
	pd?: unknown
	// precomputed default also applies to explicit `null`
	pn?: 1
	// precomputed object-default template (`Default(schema, {})`)
	pod?: Record<string, unknown>
	// generated cloner for `pd`
	dc?: () => unknown
	// generated merger for `pod`
	pm?: (value: Record<string, unknown>) => Record<string, unknown>
	// custom error checks in `customErrorSchemas` order, 0 = not frozen
	ce?: Array<{ c: FrozenCheckFactory; e?: 1 } | 0>
	// inner codec
	ic?: Array<{
		o: number
		c: FrozenCheckFactory
		e?: 1
		// `x:1` → decode `s` is a (d)=>(v) factory (inner has codecs/unions);
		// otherwise `s` is a plain (v)=>cleaned cleaner called directly
		d: FrozenMirror & { x?: 1 }
	}>
	cp?: CoerceNode
}

export interface ValidatorManifest {
	[method: string]: {
		[path: string]: Partial<Record<ValidatorSlot, FrozenValidator>>
	}
}

// compiled handler
//
// @see `src/compile/handler/index.ts`
export interface FrozenHandler {
	// positional parameter eg. pf,pj
	a?: string[]
	// Handler factory: `(h, ...params) => composedHandler`
	f?: (...deps: unknown[]) => unknown
	// `routeShape` at capture: replay only on match
	k?: number
	// WS only: a hook reads `cookie`. Never re-inferred on replay, a build
	// without function source would infer that every hook reads everything
	c?: boolean
	// `~light` of the compiled handler, never re-inferred for the same reason
	l?: boolean
}

export interface HandlerManifest {
	[method: string]: {
		[path: string]: FrozenHandler
	}
}

export interface CompiledSnapshot {
	registered:
		| Record<string, CompiledProgramRegistration | undefined>
		| undefined
	claimed: Record<string, WeakRef<ProgramId> | undefined> | undefined
	programs: WeakMap<ProgramId, CompiledProgram>
}

export interface CompiledProgramRegistration {
	fingerprint: AotFingerprint
	validators?: ValidatorManifest
	handlers?: HandlerManifest
	lazyGroups?: Array<() => ValidatorManifest>
	lazyGroupOf?: Record<string, Record<string, number>>
	planRebuilder?: (original: unknown, plan: CoerceNode) => any
}

interface CompiledProgram extends CompiledProgramRegistration {
	builtGroups: Set<number>
}

/**
 * Frozen-manifest reconstruction table (implemented in `aot-reconstruct.ts`).
 *
 * Runtime frozen paths reach it through `reconstruct()` instead of importing
 * the impls, so apps that never register a manifest tree-shake them
 *
 * The generated manifest module installs it (`Compiled.reconstruct = Reconstruct`)
 * before any frozen entry can be observed.
 */
export interface ReconstructImpl {
	collectExternals(schema: any, out?: unknown[]): unknown[]
	collectMirrorUnions(schema: any, out?: unknown[][]): unknown[][]
	collectStringCodecNodes(
		schema: any,
		out?: StringCodecNode[]
	): StringCodecNode[]
	instantiateFrozenMirror(
		frozen: FrozenMirror,
		schema: unknown,
		sanitize?: ValidatorOptions['sanitize']
	): (value: unknown) => unknown
	instantiateFrozenDecodeMirror(
		frozen: FrozenMirror,
		schema: unknown,
		sanitize?: ValidatorOptions['sanitize'],
		dir?: 'decode' | 'encode'
	): (value: unknown) => unknown
	instantiateFrozenBoth(
		frozen: FrozenValidator,
		checkSchema: unknown,
		mirrorSchema: unknown,
		sanitize?: ValidatorOptions['sanitize']
	): {
		check?: (value: unknown) => boolean
		clean?: (value: unknown) => unknown
	}
	reconstructInnerCodecs(
		ic: NonNullable<FrozenValidator['ic']>,
		schema: any
	): void
	gatherCookieConfig: typeof gatherCookieConfig
	findSchemaError: typeof findSchemaError
	collapseCoercionErrors: typeof collapseCoercionErrors
	snapshotSchema: typeof snapshotSchema
	snapshotHookSchemas: typeof snapshotHookSchemas
	getQueryParseChannels: typeof getQueryParseChannels
	schemaMediaKind: typeof schemaMediaKind
	isMaybeEmptySchema: typeof isMaybeEmptySchema
}

export interface ReplayImpl {
	// left out by a manifest with no handler
	resolveHandlerParams?: typeof resolveHandlerParams
	// left out by a manifest with no frozen validator
	buildFrozenRouteValidator?: typeof buildFrozenRouteValidator
	// only with a sealed validator that has a custom `error`
	buildFindCustomError?: typeof buildFindCustomError
	// only with a sealed validator that has an async refinement
	checkFileTypes?: typeof checkFileTypes
	// attached by `installReplay` when `resolveHandlerParams` is installed
	replayHandler?: typeof replayHandler
}

let reconstructImpl: ReconstructImpl | undefined
let formatImpl: ((name: string, value: string) => boolean) | undefined
let routeShapeImpl: typeof routeShape | undefined
let replayImpl: ReplayImpl | undefined

export const getReconstruct = () => reconstructImpl
export const getReplay = () => replayImpl

export function reconstruct() {
	if (reconstructImpl === undefined)
		throw new Error('Elysia AOT reconstruct module is not activated')

	return reconstructImpl
}

let drifted: Set<string> | undefined

export const aotDriftMessage = (method: string, path: string) =>
	`[elysia-aot] ${method} ${path} differs from the AOT build`

const markDrifted = (method: string, path: string) => {
	const key = method + ' ' + path
	if (drifted?.has(key)) return false
	;(drifted ??= new Set()).add(key)
	return true
}

export function warnAotDrift(method: string, path: string) {
	if (markDrifted(method, path))
		console.warn(aotDriftMessage(method, path) + ', compiled at runtime')
}

export function reportAotDrift(method: string, path: string, cause: unknown) {
	reportAotFailure(
		method,
		path,
		cause,
		aotDriftMessage(method, path) +
			', it answers 500. Register the same hooks and handler at build and at runtime, branch inside one function. '
	)
}

export function reportAotFailure(
	method: string,
	path: string,
	cause: unknown,
	reason = `[elysia-aot] ${method} ${path} failed to compile, it answers 500. `
) {
	if (markDrifted(method, path))
		console.error(reason + ((cause as Error | undefined)?.message ?? cause))
}

interface CompiledOps {
	register(manifest: CompiledProgramRegistration, key?: string): void
	claim(
		id: ProgramId,
		fingerprint?: AotFingerprint,
		key?: string
	): boolean
	lookupHandler(
		id: ProgramId | undefined,
		method: string,
		path: string
	): FrozenHandler | undefined
	getHandler(
		id: ProgramId | undefined,
		method: string,
		path: string
	): FrozenHandler | undefined
	hasProgram(id: ProgramId | undefined): boolean
	getValidator(
		method: string,
		path: string,
		slot: ValidatorSlot,
		id?: ProgramId
	): FrozenValidator | undefined
	hasValidator(
		method: string,
		path: string,
		slot: ValidatorSlot,
		id?: ProgramId
	): boolean
	getPlanRebuilder(
		id?: ProgramId
	): CompiledProgramRegistration['planRebuilder']
	release(id: ProgramId): void
	hasFrozenValidators(id?: ProgramId): boolean
	getRegistry(): CompiledSnapshot
	setRegistry(snapshot: CompiledSnapshot): void
}

let compiledOps: CompiledOps | undefined

const replayMissing = () =>
	new Error('[elysia-aot] Replay module is not installed; rebuild')

function createCompiledOps(): CompiledOps {
	// build registry by instance name
	let registered:
		| Record<string, CompiledProgramRegistration | undefined>
		| undefined
	let claimed: Record<string, WeakRef<ProgramId> | undefined> | undefined
	let programs = new WeakMap<ProgramId, CompiledProgram>()

	const programFor = (id?: ProgramId) => (id ? programs.get(id) : undefined)

	return {
		register(manifest, key = '') {
			;(registered ??= nullObject())[key] = manifest
			claimed ??= nullObject()
		},
		claim(id, fingerprint = createAotFingerprint(), key = '') {
			const manifest = registered?.[key]
			if (!manifest) {
				// the same app rebuilding keeps its claim
				if (claimed && claimed[key]?.deref() !== id && !isAotBuildEnv())
					throw new Error(
						`[elysia-aot] App "${key}" has no AOT manifest. Name and export it, .mount() ones too`
					)

				return false
			}

			if (manifest.fingerprint.abi !== fingerprint.abi)
				throw new Error(
					`[elysia-aot] Mismatch fingerprint: the manifest was built for elysia ${manifest.fingerprint.abi}, this is ${fingerprint.abi} (version:format). Rebuild the app`
				)

			claimed![key] = new WeakRef(id)
			registered![key] = undefined
			programs.set(id, {
				...manifest,
				builtGroups: new Set()
			})

			return true
		},
		lookupHandler: (id, method, path) =>
			Compiled.getHandler(id, method, path),
		getHandler: (id, method, path) =>
			programFor(id)?.handlers?.[method]?.[path],
		hasProgram: (id) => programFor(id) !== undefined,
		getValidator(method, path, slot, id) {
			const program = programFor(id)
			if (!program) return undefined

			let programValidators = program.validators
			let e = programValidators?.[method]?.[path]?.[slot]
			if (e !== undefined || !program.lazyGroupOf) return e

			const g = program.lazyGroupOf[method]?.[path]
			if (g !== undefined && !program.builtGroups.has(g)) {
				program.builtGroups.add(g)
				const slice = program.lazyGroups![g]!()
				// free the thunk, its slice is merged into `program.validators` below
				program.lazyGroups![g] = undefined as any

				programValidators ??= program.validators =
					nullObject() as ValidatorManifest

				for (const m in slice) {
					const into = (programValidators[m] ??= nullObject() as any)
					assign(into, slice[m])
				}

				e = programValidators?.[method]?.[path]?.[slot]
			}

			return e
		},
		hasValidator(method, path, slot, id) {
			const program = programFor(id)
			if (!program) return false

			return (
				program.validators?.[method]?.[path]?.[slot] !== undefined ||
				program.lazyGroupOf?.[method]?.[path] !== undefined
			)
		},
		getPlanRebuilder: (id) => programFor(id)?.planRebuilder,
		release(id) {
			programs.delete(id)
		},
		hasFrozenValidators(id) {
			const program = programFor(id)
			return !!(
				program &&
				(program.lazyGroups?.length || isNotEmpty(program.validators))
			)
		},
		getRegistry: () => ({ registered, claimed, programs }),
		setRegistry(snapshot) {
			registered = snapshot.registered
			claimed = snapshot.claimed
			programs = snapshot.programs
		}
	}
}

export function replayHandlerParams(
	...args: Parameters<typeof resolveHandlerParams>
) {
	const resolve = replayImpl?.resolveHandlerParams
	if (!resolve) throw replayMissing()

	return resolve(...args)
}

export function replayCompiledHandler(
	...args: Parameters<typeof replayHandler>
) {
	const replay = replayImpl?.replayHandler
	if (!replay) throw replayMissing()

	return replay(...args)
}

/**
 * Without a frozen validator there is nothing to rebuild: undefined, the
 * caller builds a live `RouteValidator`. A program with one and no builder
 * throws, a route the build froze must never fall through to a live validator
 */
export function frozenRouteValidator(
	hook: Parameters<typeof buildFrozenRouteValidator>[0],
	root: Parameters<typeof buildFrozenRouteValidator>[1],
	method: Parameters<typeof buildFrozenRouteValidator>[2],
	path: Parameters<typeof buildFrozenRouteValidator>[3]
): ReturnType<typeof buildFrozenRouteValidator> {
	// forwarding `...args` retains 32 B per route under bun compile --aot for some reason
	const build = replayImpl?.buildFrozenRouteValidator
	if (build) return build(hook, root, method, path)

	if (compiledOps?.hasFrozenValidators(root['~programId']))
		throw replayMissing()
}

export const claimProgram = (
	id: ProgramId,
	fingerprint?: AotFingerprint,
	key = ''
) => compiledOps?.claim(id, fingerprint, key) ?? false

export const getHandler = (
	id: ProgramId | undefined,
	method: string,
	path: string
): FrozenHandler | undefined => compiledOps?.lookupHandler(id, method, path)

export const hasProgram = (id: ProgramId | undefined) =>
	compiledOps?.hasProgram(id) ?? false

export const hasValidator = (
	method: string,
	path: string,
	slot: ValidatorSlot,
	id?: ProgramId
) => compiledOps?.hasValidator(method, path, slot, id) ?? false

export const releaseProgram = (id: ProgramId) => {
	compiledOps?.release(id)
}

export const getRouteShape = () => routeShapeImpl

/**
 * @internal AOT manifest registry, written by the module a build plugin
 * generates. Not for hand registration: its contract follows the plugin and
 * can change in any release
 */
export abstract class Compiled {
	static register(manifest: CompiledProgramRegistration, key = '') {
		;(compiledOps ??= createCompiledOps()).register(manifest, key)
	}

	static claim(id: ProgramId, fingerprint?: AotFingerprint, key = '') {
		return claimProgram(id, fingerprint, key)
	}

	static set reconstruct(impl: ReconstructImpl | undefined) {
		reconstructImpl = impl
	}

	/** TypeBox `Format.Test`, set by a manifest that froze a format check */
	static get format(): typeof formatImpl {
		return formatImpl
	}

	static set format(impl: typeof formatImpl) {
		formatImpl = impl
	}

	/**
	 * Route checksum walker, installed by the generated manifest (and the
	 * capture side) so a plain bundle never carries it. Absent: every replay
	 * is unprovable and `compileHandler` compiles live
	 */
	static get routeShape(): typeof routeShape | undefined {
		return routeShapeImpl
	}

	static set routeShape(impl: typeof routeShape | undefined) {
		routeShapeImpl = impl
	}

	/** Frozen validator + handler param replay, installed by the generated manifest */
	static set replay(impl: ReplayImpl | undefined) {
		replayImpl = impl
	}

	static getHandler(
		id: ProgramId | undefined,
		method: string,
		path: string
	): FrozenHandler | undefined {
		return compiledOps?.getHandler(id, method, path)
	}

	static hasProgram(id: ProgramId | undefined) {
		return hasProgram(id)
	}

	static getValidator(
		method: string,
		path: string,
		slot: ValidatorSlot,
		id?: ProgramId
	): FrozenValidator | undefined {
		return compiledOps?.getValidator(method, path, slot, id)
	}

	static hasValidator(
		method: string,
		path: string,
		slot: ValidatorSlot,
		id?: ProgramId
	) {
		return hasValidator(method, path, slot, id)
	}

	static getPlanRebuilder(id?: ProgramId) {
		return compiledOps?.getPlanRebuilder(id)
	}

	static release(id: ProgramId) {
		releaseProgram(id)
	}

	/** @internal test isolation */
	static clear() {
		compiledOps = undefined
		drifted?.clear()
	}
}

/**
 * @internal build/test-only state access for the capture module
 * (`aot-capture.ts`): session teardown/reentrancy + registry snapshot.
 */
export const CompilerState = {
	get session() {
		return activeSession
	},
	set session(session: CompilerSession | undefined) {
		activeSession = session
	},
	newSession: newCompilerSession,
	get registry(): CompiledSnapshot {
		return compiledOps
			? compiledOps.getRegistry()
			: {
					registered: undefined,
					claimed: undefined,
					programs: new WeakMap()
				}
	},
	set registry(snapshot: CompiledSnapshot) {
		;(compiledOps ??= createCompiledOps()).setRegistry(snapshot)
	}
}

// mirrors TypeBox's internal CreateCode
export interface CheckBuildResult {
	functions: string[]
	entry: string
	useUnevaluated: boolean
	external: { identifier: string; variables: unknown[] }
}

export const EMPTY_EXTERNALS = /* @__PURE__ */ freeze(
	[]
) as unknown as unknown[]

// `ic[i]` in a frozen validator aligns 1:1 with the ObjectString/ArrayString
// nodes `collectStringCodecNodes` (aot-reconstruct.ts) walks off the schema
export interface StringCodecNode {
	inner: any
	codec: any
	open: number
}

export interface CapturedMirror {
	source: string
	hasExternals: boolean
	// unions
	u?: { identifier: string; code: string }[][]
}

export interface CapturedValidator {
	method: string
	path: string
	slot: ValidatorSlot
	// Check: `External` identifier + `reconstructCheck(buildResult)` (defs/value
	identifier?: string
	checkDefs?: string
	checkValue?: string
	// from `collectExternals`
	external?: boolean
	async?: boolean
	hasDefault?: boolean
	hasCodec?: boolean
	hasRef?: boolean
	mirror?: CapturedMirror
	// request-side decode mirror (codec `~decode`), frozen to `dm`
	decodeMirror?: CapturedMirror
	// response-side encode mirror (codec `~encode`), frozen to `em`
	encodeMirror?: CapturedMirror
	// preallocated defaults (build-verified), frozen to `ps`/`pd`/`pod`
	precomputeSafe?: boolean
	precomputedDefault?: unknown
	precomputeNull?: boolean
	precomputedObjectDefault?: Record<string, unknown>
	defaultCloner?: string
	objectDefaultMerger?: string
	// custom-error checks, frozen to `ce`. undefined = could not be frozen
	customErrors?: Array<
		| {
				identifier: string
				checkDefs: string
				checkValue: string
				external: boolean
		  }
		| undefined
	>
	// inner codecs (t.ObjectString / t.ArrayString) frozen to `ic`
	innerCodecs?: Array<{
		open: number
		identifier: string
		checkDefs: string
		checkValue: string
		external: boolean
		decode: CapturedMirror
	}>
	// coercion plan (primitive coercions)
	coercePlan?: CoerceNode
	// Use to gate a `setupTypebox` stub.
	// Set at capture time by `frozen-validator.isCapturedBridgeFree`.
	bridgeFree?: boolean
}

/** @internal shared with `aot-capture.ts` (`beginValidatorCapture`). */
export const aotActivationError = () =>
	new Error('Elysia AOT capture module is not activated.')

export interface CapturedHandler {
	method: string
	path: string
	alias: string
	// empty on a WS route
	code: string
	k: number | undefined
	light?: boolean
	// WS only: the route built a cookie config, see `planFromReport`
	cookie?: boolean
	// WS only: a hook reads `cookie`, see `FrozenHandler.c`
	readsCookie?: boolean
	// HTTP only: a handler or hook can write `set.cookie`, see `StubPlan.cookieJar`
	setCookie?: boolean
}

const captureGet = (loc: {
	method: string
	path: string
	slot: ValidatorSlot
}) => activeSession?.capture?.get(`${loc.method}_${loc.path}_${loc.slot}`)

export const isAotBuildEnv = () => !!env.ELYSIA_AOT_BUILD

export function captureHandler(v: CapturedHandler, bare?: BareRoute) {
	if (inAotBuild()) captureImpl!.handler(v, bare)
}

/**
 * `vs<i>` / `vr<i>`: status and validator of the route's i-th declared response
 */
export const isResponseParam = (name: string) => /^v[rs]\d+$/.test(name)

export const isBridgeNotInitialized = (error: unknown) =>
	error instanceof Error &&
	error.message.startsWith("Typebox module isn't initialized")

export function inAotBuild() {
	if (activeSession?.capture === undefined && !isAotBuildEnv()) return false
	if (captureImpl === undefined) throw aotActivationError()

	return true
}

export const Capture = {
	// the bodies live in the capture module: `inAotBuild()` throws without it
	set(
		loc: { method: string; path: string; slot: ValidatorSlot },
		partial: Partial<CapturedValidator>
	) {
		if (inAotBuild()) captureImpl!.set(loc, partial)
	},
	get: captureGet,
	handler: captureHandler,
	isAotBuildEnv: isAotBuildEnv
} as const

/** A route without hooks of its own: how it reads headers and maps a value */
export type BareRoute = [headers: string, map: (value: string) => string]

// build-only capture logic
export interface CaptureImpl {
	/** `Capture.handler` once `inAotBuild()` holds */
	handler(v: CapturedHandler, bare?: BareRoute): void

	/** `Capture.set` once `inAotBuild()` holds */
	set(
		loc: { method: string; path: string; slot: ValidatorSlot },
		partial: Partial<CapturedValidator>
	): void

	/** Source-only TypeBox validator (retains codegen source for the manifest). */
	sourceOnlyValidator(schema: any): any

	/**
	 * Capture the frozen check + defaults + custom-errors + inner-codecs + coerce
	 * plan for a validator slot. Mirrors the former `#maybeCapture`.
	 */
	maybeCapture(args: {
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
	}): void

	/** Capture the exact-mirror clean emit for a slot (former `#setupMirror`). */
	captureMirror(
		schema: any,
		aot: { method: string; path: string },
		slot: ValidatorSlot,
		sanitize: unknown
	): void

	/** Capture the codec decode/encode mirror emit (former `#setupCodecMirror`). */
	captureCodecMirror(
		schema: any,
		aot: { method: string; path: string },
		slot: ValidatorSlot,
		sanitize: unknown,
		dir: 'decode' | 'encode'
	): void

	/** Derive + store the bridge-free marker once every channel is captured. */
	captureBridgeFree(
		aot: { method: string; path: string },
		slot: ValidatorSlot,
		rawSchema: unknown
	): void
}

/** Installed by the AOT build plugin; undefined at runtime. */
export let captureImpl: CaptureImpl | undefined

export function setCaptureImpl(impl: CaptureImpl | undefined) {
	captureImpl = impl
}
