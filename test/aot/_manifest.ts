import {
	Compiled,
	createAotFingerprint,
	type CapturedValidator,
	type ProgramId,
	type ValidatorManifest,
	type CapturedHandler,
	type HandlerManifest,
	type CompiledProgramRegistration
} from '../../src/compile/aot'
import { Source, installReconstructImpl } from '../../src/compile/aot-emit'

// Reconstruct in-process manifests through the same table as generated modules.
installReconstructImpl()

import { expect } from 'bun:test'
import type { AnyElysia } from '../../src'
import { CheckContext } from 'typebox/schema'
import { buildCoercedFromPlan } from '../../src/type/coerce-plan'
import {
	buildFindCustomError,
	buildFrozenRouteValidator,
	checkFileTypes,
	resolveHandlerParams,
	routeShape
} from '../../src/compile/handler/route-shape'
import { Guard } from 'typebox/guard'
import { Format } from 'typebox/format'
import { Hashing } from 'typebox/system'

interface TestManifest {
	validators?: ValidatorManifest
	handlers?: HandlerManifest
	lazyGroups?: Array<() => ValidatorManifest>
	lazyGroupOf?: Record<string, Record<string, number>>
}

/**
 * Register a materialised manifest on the program lane, like a generated
 * module would. The next app build claims it through its own `~programId`.
 */
export const registerManifest = (manifest: TestManifest) =>
	Compiled.register({
		fingerprint: createAotFingerprint(),
		planRebuilder: buildCoercedFromPlan,
		...manifest
	})

/**
 * Register + claim under a fresh ProgramId without booting an app. The
 * returned holder threads the id as ValidatorOptions `app` or a frozen root.
 */
export const claimManifest = (
	manifest: TestManifest
): { ['~programId']: ProgramId } => {
	const id = {} as ProgramId
	registerManifest(manifest)
	Compiled.claim(id, createAotFingerprint())
	return { '~programId': id }
}

// same contract as the helper `emitModule` writes into the manifest
export const requireFormat = (name: string) => {
	const check = Format.Get(name)
	if (!check) throw new Error(`format "${name}" is not registered`)
	return check
}

// `new Function` receives the module globals that generated imports normally bind.
const fn = (src: string) =>
	new Function(
		'CheckContext',
		'Guard',
		'requireFormat',
		'Hashing',
		`return ${src}`
	)(CheckContext, Guard, requireFormat, Hashing)

/**
 * Evaluate a generated manifest module (`compileToSource` output) in-process
 * and return the registration it hands to `Compiled.register`, without
 * registering it, so a test can inspect or spy on it before claiming.
 * Imports become parameters; the `Compiled` stub also swallows the
 * `Compiled.reconstruct = Reconstruct` wiring (installed above already).
 *
 * A multi-app module registers one manifest per app `name`: pass `key` to
 * pick one. Without it the module must register exactly one, so a test never
 * reads an arbitrary app's manifest.
 */
export const evalRegistration = (
	src: string,
	key?: string
): CompiledProgramRegistration => {
	const registrations = new Map<string, CompiledProgramRegistration>()
	new Function(
		'Compiled',
		'Reconstruct',
		'buildCoercedFromPlan',
		'routeShape',
		'installReplay',
		'resolveHandlerParams',
		'buildFrozenRouteValidator',
		'buildFindCustomError',
		'checkFileTypes',
		'CheckContext',
		'Guard',
		'Format',
		'Hashing',
		src.replace(/^import .*$/gm, '').replace(/^export const /gm, 'const ')
	)(
		{
			register(m: CompiledProgramRegistration, k = '') {
				if (registrations.has(k))
					throw new Error(`manifest registered "${k}" twice`)

				registrations.set(k, m)
			}
		},
		undefined,
		buildCoercedFromPlan,
		routeShape,
		// the `Compiled` stub is no copy to check, installed above already
		() => {},
		resolveHandlerParams,
		buildFrozenRouteValidator,
		buildFindCustomError,
		checkFileTypes,
		CheckContext,
		Guard,
		Format,
		Hashing
	)
	if (key === undefined && registrations.size > 1)
		throw new Error(
			`manifest registers ${[...registrations.keys()].join(', ')}, pass the key to read`
		)

	const registration =
		key === undefined
			? registrations.values().next().value
			: registrations.get(key)
	if (!registration)
		throw new Error(
			`manifest did not call Compiled.register${key === undefined ? '' : ` for "${key}"`}`
		)

	return registration
}

/** Materialise captured handlers into a frozen `{ a, f }` manifest. */
export const materialiseHandlers = (
	captured: CapturedHandler[]
): HandlerManifest => {
	const m: HandlerManifest = {}
	for (const h of captured) {
		;(m[h.method] ??= {})[h.path] = {
			a: h.alias ? h.alias.split(',') : [],
			f: h.code
				? (fn(Source.handlerFactory(h.alias, h.code)) as any)
				: undefined,
			k: h.k,
			...(h.light && { l: h.light })
		}
	}
	return m
}

/**
 * Build once under AOT capture, register the single captured handler as a
 * frozen manifest, then build again and compile from it. Throws unless the
 * rebuild ran the frozen factory exactly once, so a test can't pass on JIT.
 */
export const compileFromFrozenHandler = async <
	App extends { compile(): unknown }
>(
	build: () => App
): Promise<App> => {
	// loaded on call, keeping the capture module out of the bridge-free
	// fixtures that import this file
	const { endHandlerCapture, endValidatorCapture } = await import(
		'../../src/compile/aot-capture'
	)

	let factoryCalls = 0
	process.env.ELYSIA_AOT_BUILD = '1'
	try {
		endValidatorCapture()
		endHandlerCapture()
		build().compile()
		const handlers = endHandlerCapture()
		endValidatorCapture()
		if (handlers.length !== 1)
			throw new Error(`captured ${handlers.length} handlers, expected 1`)

		const manifest = materialiseHandlers(handlers)
		const entry = manifest[handlers[0]!.method]![handlers[0]!.path]!
		const factory = entry.f!
		entry.f = (...deps) => {
			factoryCalls++
			return factory(...deps)
		}
		registerManifest({ handlers: manifest })
	} finally {
		delete process.env.ELYSIA_AOT_BUILD
	}

	const app = build()
	app.compile()
	if (factoryCalls !== 1)
		throw new Error(`frozen factory ran ${factoryCalls} times, expected 1`)

	return app
}

/**
 * lazy: compiled on first request; eager: `.compile()`; frozen: the code
 * captured by an AOT build, replayed with its parameters resolved by name
 */
export const buildMode = <App extends AnyElysia>(
	mode: string,
	build: () => App
): App => {
	if (mode === 'lazy') return build()
	if (mode === 'eager') return build().compile()

	// loaded on call, keeping the capture module and the validator out of the
	// bridge-free fixtures that import this file
	const { endHandlerCapture, endValidatorCapture } =
		require('../../src/compile/aot-capture') as typeof import('../../src/compile/aot-capture')
	const { Validator } =
		require('../../src/validator') as typeof import('../../src/validator')

	const previous = process.env.ELYSIA_AOT_BUILD
	try {
		process.env.ELYSIA_AOT_BUILD = '1'
		endHandlerCapture()
		endValidatorCapture()
		build().compile()
		const handlers = endHandlerCapture()
		const validators = endValidatorCapture()
		expect(handlers.length).toBeGreaterThan(0)
		delete process.env.ELYSIA_AOT_BUILD
		Validator.clear()
		registerManifest({
			handlers: materialiseHandlers(handlers),
			validators: materialise(validators)
		})
		return build().compile()
	} finally {
		if (previous === undefined) delete process.env.ELYSIA_AOT_BUILD
		else process.env.ELYSIA_AOT_BUILD = previous
		endHandlerCapture()
		endValidatorCapture()
	}
}

/** Materialise captured validators into the frozen manifest emitted by builds. */
export const materialise = (
	captured: CapturedValidator[]
): ValidatorManifest => {
	const m: ValidatorManifest = {}
	for (const c of captured) {
		const entry: any = {}

		const setFlags = () => {
			if (c.external) entry.e = 1
			if (c.async) entry.a = 1
			if (c.hasDefault) entry.d = 1
			if (c.hasCodec) entry.k = 1
			if (c.hasRef) entry.r = 1
		}
		const branchTable = (u: NonNullable<typeof c.mirror>['u'] & {}) =>
			u.map((branch) =>
				branch.map((b) => fn(Source.checkFactory(b.identifier, b.code)))
			)

		if (c.checkValue && c.mirror) {
			// One factory provides both check and clean operations.
			entry.cm = fn(
				Source.bothFactory(
					c.identifier!,
					c.checkDefs!,
					c.checkValue,
					c.mirror.source,
					c.mirror.hasExternals
				)
			)
			setFlags()
			if (c.mirror.u) entry.u = branchTable(c.mirror.u)
		} else if (c.checkValue) {
			entry.c = fn(
				Source.checkFactory(
					c.identifier!,
					Source.checkCode(c.checkDefs!, c.checkValue)
				)
			)
			setFlags()
		} else if (c.mirror) {
			const mir: any = {
				s: fn(
					Source.mirrorFactory(c.mirror.source, c.mirror.hasExternals)
				)
			}
			if (c.mirror.u) mir.u = branchTable(c.mirror.u)
			entry.m = mir
		}

		// Request-side decode mirror.
		if (c.decodeMirror) {
			const dm: any = {
				s: fn(Source.mirrorFactory(c.decodeMirror.source, true))
			}
			if (c.decodeMirror.u) dm.u = branchTable(c.decodeMirror.u)
			entry.dm = dm
		}

		// Response-side encode mirror.
		if (c.encodeMirror) {
			const em: any = {
				s: fn(Source.mirrorFactory(c.encodeMirror.source, true))
			}
			if (c.encodeMirror.u) em.u = branchTable(c.encodeMirror.u)
			entry.em = em
		}

		// Preallocated defaults use the same JSON round-trip as generated output.
		if (c.precomputeSafe) {
			entry.ps = 1
			if (c.precomputedDefault !== undefined)
				entry.pd = JSON.parse(JSON.stringify(c.precomputedDefault))
			if (c.precomputeNull) entry.pn = 1
			if (c.precomputedObjectDefault !== undefined)
				entry.pod = JSON.parse(
					JSON.stringify(c.precomputedObjectDefault)
				)
			if (c.defaultCloner) entry.dc = fn(c.defaultCloner)
			if (c.objectDefaultMerger) entry.pm = fn(c.objectDefaultMerger)
		}

		// Per-field custom error checks.
		if (c.customErrors?.length)
			entry.ce = c.customErrors.map(
				(e) =>
					e && {
						c: fn(
							Source.checkFactory(
								e.identifier,
								Source.checkCode(e.checkDefs, e.checkValue)
							)
						),
						...(e.external ? { e: 1 } : {})
					}
			)

		// Inner ObjectString and ArrayString codec nodes.
		if (c.innerCodecs?.length)
			entry.ic = c.innerCodecs.map((e) => {
				const d: any = {
					s: fn(
						Source.mirrorFactory(
							e.decode.source,
							e.decode.hasExternals
						)
					)
				}

				if (e.decode.u) d.u = branchTable(e.decode.u)
				if (e.decode.hasExternals) d.x = 1

				return {
					o: e.open,
					c: fn(
						Source.checkFactory(
							e.identifier,
							Source.checkCode(e.checkDefs, e.checkValue)
						)
					),
					...(e.external ? { e: 1 } : {}),
					d
				}
			})

		// Coercion plans rely on the rebuilder `registerManifest` registers.
		if (c.coercePlan) entry.cp = JSON.parse(JSON.stringify(c.coercePlan))

		const bySlot = ((m[c.method] ??= {})[c.path] ??= {})
		bySlot[c.slot] = entry
	}
	return m
}
