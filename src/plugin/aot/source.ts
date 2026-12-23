import type { AnyElysia } from '../../base'
import {
	Compiled,
	CompilerState,
	type CapturedValidator,
	type CapturedHandler,
	type HandlerManifest,
	createAotFingerprint,
	type AotFingerprint
} from '../../compile/aot'
// importing `aot-capture` also installs the capture impl (module side effect)
import {
	beginValidatorCapture,
	endValidatorCapture,
	endHandlerCapture,
	abortCapture,
	snapshotCompiled,
	restoreCompiled
} from '../../compile/aot-capture'
import { Source } from '../../compile/aot-emit'
import { env } from '../../universal'
import { nullObject } from '../../utils'

import {
	setCaptureHeaderShorthand,
	compileHandler
} from '../../compile/handler'
import { JITProbe, type JITProbeResult } from '../../compile/jit-probe'
import { Validator } from '../../validator'
import type { ElysiaAotOptions } from './core'

export type AotTarget = 'bun' | 'node' | 'workerd'
export type AotModuleCondition = 'esm' | 'cjs'

export interface CompileToSourceOptions extends Pick<
	ElysiaAotOptions,
	'registerFrom' | 'reconstructFrom' | 'routeShapeFrom' | 'lazy' | 'target'
> {
	/** @internal Package condition used by the entry that owns this manifest. */
	moduleCondition?: AotModuleCondition
}

export const autoGroupSize = (routes: number): number =>
	routes < 64
		? 1
		: routes < 256
			? 2
			: routes < 2048
				? 4
				: routes < 8192
					? 16
					: 64

export async function compileToSource(
	app: AnyElysia,
	options?: CompileToSourceOptions
): Promise<string> {
	return (await captureArtifacts(app, options)).source
}

/** An app claims the manifest registered under its `name`, see `base.ts` */
export const manifestKey = (app: AnyElysia) => app['~config']?.name || ''

export interface CapturedArtifacts {
	source: string
	key: string
	validators: CapturedValidator[]
	handlers: CapturedHandler[]
	fingerprint: AotFingerprint
}

export async function captureArtifacts(
	app: AnyElysia,
	options?: CompileToSourceOptions
): Promise<CapturedArtifacts> {
	const previousAotBuild = env.ELYSIA_AOT_BUILD
	env.ELYSIA_AOT_BUILD = '1'

	try {
		beginValidatorCapture()

		await app.modules
		// a router another app built while modules settled (an async `.use()`
		// or `.mount(path, sub.fetch)` sub-app) captured into this session, and
		// `app.compile()` below recaptures all of `app`
		const session = CompilerState.session
		session?.capture?.clear()
		session?.handlerCapture?.clear()

		if (options?.target !== undefined)
			setCaptureHeaderShorthand(options.target === 'bun')
		app.compile()
		const captured = endValidatorCapture()
		const handlers = endHandlerCapture()
		const fingerprint = app['~aotFingerprint'] ?? createAotFingerprint()
		const key = manifestKey(app)

		return {
			source: emitModule(
				[{ key, validators: captured, handlers }],
				fingerprint,
				options
			),
			key,
			validators: captured,
			handlers,
			fingerprint
		}
	} finally {
		setCaptureHeaderShorthand(undefined)
		abortCapture()

		if (previousAotBuild === undefined) delete env.ELYSIA_AOT_BUILD
		else env.ELYSIA_AOT_BUILD = previousAotBuild
	}
}

const materialiseHandlersForReplay = (
	captured: CapturedHandler[]
): HandlerManifest => {
	const manifest: HandlerManifest = {}
	for (const h of captured) {
		// WS records have no handler
		if (!h.code) continue
		;(manifest[h.method] ??= {})[h.path] = {
			a: h.alias ? h.alias.split(',') : [],
			// eslint-disable-next-line sonarjs/code-eval
			f: new Function(
				`return ${Source.handlerFactory(h.alias, h.code)}`
			)(),
			k: h.k
		}
	}

	return manifest
}

export function replayStubbability(
	app: AnyElysia,
	handlers: CapturedHandler[],
	target?: AotTarget
): JITProbeResult {
	const previousCompiled = snapshotCompiled()
	const previousAotBuild = env.ELYSIA_AOT_BUILD

	if (previousAotBuild !== undefined) delete env.ELYSIA_AOT_BUILD

	try {
		// replay as the target runs, not as the build runtime
		if (target !== undefined) setCaptureHeaderShorthand(target === 'bun')
		Compiled.clear()

		const fingerprint = createAotFingerprint()
		Compiled.register({
			fingerprint,
			handlers: materialiseHandlersForReplay(handlers)
		})
		Compiled.claim(app['~programId'], fingerprint)
		Validator.clear()

		const history = app['~routes']

		JITProbe.begin()
		const seen = new Set<string>()
		for (const route of history) {
			if (route[0] === 'WS') continue

			const key = `${route[0]}\0${route[1]}`
			if (seen.has(key)) JITProbe.record('handler:indexed-duplicate')
			else seen.add(key)
		}

		for (let i = 0; i < history.length; i++) {
			const route = history[i]
			try {
				if ((route[0] as unknown) === 'WS') continue
				app['~withRouteCookie'](i, compileHandler, route, app)
			} catch {
				JITProbe.record('handler:new-function')

				return JITProbe.end()
			}
		}

		return JITProbe.end()
	} finally {
		setCaptureHeaderShorthand(undefined)
		restoreCompiled(previousCompiled)

		Validator.clear()
		if (previousAotBuild !== undefined)
			env.ELYSIA_AOT_BUILD = previousAotBuild
	}
}

type EntryEncoder = ReturnType<typeof createEntryEncoder>

function createEntryEncoder() {
	// Codec branch-checks (`u`) are universal boilerplate, hoist to shared `_b`
	const branchRef = new Map<string, string>()

	const checkRef = (src: string) => {
		let ref = branchRef.get(src)
		if (ref === undefined) {
			ref = `_b${branchRef.size}`
			branchRef.set(src, ref)
			enc.branchDecls += `const ${ref} = ${src}\n`
		}

		return ref
	}

	const branchTable = (u: { identifier: string; code: string }[][]) =>
		'[' +
		u
			.map(
				(branch) =>
					'[' +
					branch
						.map((b) =>
							checkRef(Source.checkFactory(b.identifier, b.code))
						)
						.join(', ') +
					']'
			)
			.join(', ') +
		']'

	// Dedup the whole `u` array (`[[_b0,_b1],…]`) into a shared `_uN` const
	const unionRef = new Map<string, string>()

	const enc = {
		branchDecls: '',
		unionDecls: '',
		// any emitted `cp:` needs the coerce-plan rebuilder registered at runtime
		hasCoercePlan: false,
		checkRef,
		unionTable(u: { identifier: string; code: string }[][]) {
			const str = branchTable(u)
			let ref = unionRef.get(str)
			if (ref === undefined) {
				ref = `_u${unionRef.size}`
				unionRef.set(str, ref)
				enc.unionDecls += `const ${ref} = ${str}\n`
			}
			return ref
		}
	}

	return enc
}

function entryParts(c: CapturedValidator, enc: EntryEncoder) {
	const parts: string[] = []
	const flags: string[] = []

	if (c.checkValue) {
		if (c.external) flags.push('e:1')
		if (c.async) flags.push('a:1')
		if (c.hasDefault) flags.push('d:1')
		if (c.hasCodec) flags.push('k:1')
		if (c.hasRef) flags.push('r:1')
	}

	if (c.checkValue && c.mirror) {
		const m = c.mirror
		parts.push(
			`cm: ${Source.bothFactory(c.identifier!, c.checkDefs!, c.checkValue, m.source, m.hasExternals)}`,
			...flags
		)
		if (m.u) parts.push(`u: ${enc.unionTable(m.u)}`)
	} else if (c.checkValue) {
		parts.push(
			`c: ${Source.checkFactory(c.identifier!, Source.checkCode(c.checkDefs!, c.checkValue))}`,
			...flags
		)
	} else if (c.mirror) {
		const m = c.mirror
		let ms = `s: ${Source.mirrorFactory(m.source, m.hasExternals)}`
		if (m.u) ms += `, u: ${enc.unionTable(m.u)}`
		parts.push(`m: { ${ms} }`)
	}

	if (c.decodeMirror) {
		const dm = c.decodeMirror
		let dms = `s: ${Source.mirrorFactory(dm.source, true)}`
		if (dm.u) dms += `, u: ${enc.unionTable(dm.u)}`
		parts.push(`dm: { ${dms} }`)
	}

	if (c.encodeMirror) {
		const em = c.encodeMirror
		let ems = `s: ${Source.mirrorFactory(em.source, true)}`
		if (em.u) ems += `, u: ${enc.unionTable(em.u)}`
		parts.push(`em: { ${ems} }`)
	}

	if (c.precomputeSafe) {
		parts.push('ps: 1')
		if (c.precomputedDefault !== undefined)
			parts.push(`pd: ${JSON.stringify(c.precomputedDefault)}`)
		if (c.precomputeNull) parts.push('pn: 1')
		if (c.precomputedObjectDefault !== undefined)
			parts.push(`pod: ${JSON.stringify(c.precomputedObjectDefault)}`)
		if (c.defaultCloner) parts.push(`dc: ${c.defaultCloner}`)
		if (c.objectDefaultMerger) parts.push(`pm: ${c.objectDefaultMerger}`)
	}

	if (c.customErrors?.length) {
		const ce = c.customErrors
			.map((e) =>
				e
					? `{ c: ${enc.checkRef(
							Source.checkFactory(
								e.identifier,
								Source.checkCode(e.checkDefs, e.checkValue)
							)
						)}${e.external ? ', e: 1' : ''} }`
					: '0'
			)
			.join(', ')

		parts.push(`ce: [${ce}]`)
	}

	if (c.innerCodecs?.length) {
		const ic = c.innerCodecs
			.map((e) => {
				let s = `o: ${e.open}, c: ${Source.checkFactory(
					e.identifier,
					Source.checkCode(e.checkDefs, e.checkValue)
				)}`
				if (e.external) s += ', e: 1'
				let ds = `s: ${Source.mirrorFactory(
					e.decode.source,
					e.decode.hasExternals
				)}`
				if (e.decode.u) ds += `, u: ${enc.unionTable(e.decode.u)}`
				if (e.decode.hasExternals) ds += ', x: 1'
				s += `, d: { ${ds} }`
				return `{ ${s} }`
			})
			.join(', ')

		parts.push(`ic: [${ic}]`)
	}

	if (c.coercePlan) {
		enc.hasCoercePlan = true
		parts.push(`cp: ${JSON.stringify(c.coercePlan)}`)
	}

	return parts
}

/** One app's `Compiled.register` argument, and what the header imports for it */
function emitRegistration(
	captured: CapturedValidator[],
	handlers: CapturedHandler[],
	options: CompileToSourceOptions | undefined
) {
	const enc = createEntryEncoder()

	const treeToSource = (
		tree: Record<string, Record<string, Record<string, string>>>
	): string => {
		const slotRef = new Map<string, string>()
		const methods: string[] = []
		for (const method in tree) {
			const paths: string[] = []
			for (const path in tree[method]) {
				const slotObj =
					'{' +
					Object.entries(tree[method]![path]!)
						.map(([slot, ref]) => `${JSON.stringify(slot)}:${ref}`)
						.join(',') +
					'}'

				let ref = slotRef.get(slotObj)
				if (ref === undefined) {
					ref = `_s${slotRef.size}`
					slotRef.set(slotObj, ref)
					validatorDecls += `const ${ref} = ${slotObj}\n`
				}

				paths.push(`${JSON.stringify(path)}:${ref}`)
			}

			methods.push(`${JSON.stringify(method)}:{${paths.join(',')}}`)
		}

		return `{${methods.join(',')}}`
	}

	let validatorDecls = ''
	let validatorExport = ''

	// bucket captured entries by route (all slots of a route share a group)
	const order: string[] = []
	const byRoute = new Map<string, CapturedValidator[]>()

	for (const c of captured) {
		const key = `${c.method}\0${c.path}`
		let arr = byRoute.get(key)
		if (!arr) {
			byRoute.set(key, (arr = []))
			order.push(key)
		}
		arr.push(c)
	}

	const autoSize = autoGroupSize(order.length)
	const lazy = options?.lazy ?? Math.ceil(order.length / autoSize) > 128

	if (lazy) {
		const groupSize = typeof lazy === 'number' ? lazy : autoSize
		const groupCount = Math.ceil(order.length / groupSize)
		const groupOf = nullObject() as Record<string, Record<string, number>>
		const groupOfRoute = new Map<string, number>()

		for (let i = 0; i < order.length; i++) {
			const key = order[i]!
			const g = Math.floor(i / groupSize)

			groupOfRoute.set(key, g)

			const sep = key.indexOf('\0')
			;(groupOf[key.slice(0, sep)] ??= nullObject() as any)[
				key.slice(sep + 1)
			] = g
		}

		// Dedup entries globally + track which groups reference each
		const entries = new Map<string, { ref: string; groups: Set<number> }>()
		const routeSlots = new Map<string, Array<[string, string]>>()

		for (const [key, cs] of byRoute) {
			const g = groupOfRoute.get(key)!
			const slots: Array<[string, string]> = []

			for (const c of cs) {
				const parts = entryParts(c, enc)
				if (!parts.length) continue

				const entrySrc = `{ ${parts.join(', ')} }`
				let e = entries.get(entrySrc)
				if (!e) {
					e = { ref: `_c${entries.size}`, groups: new Set() }
					entries.set(entrySrc, e)
				}

				e.groups.add(g)
				slots.push([c.slot, entrySrc])
			}

			routeSlots.set(key, slots)
		}

		for (const [src, e] of entries)
			if (e.groups.size > 1) validatorDecls += `const ${e.ref} = ${src}\n`

		// `_groups`
		//
		// Cross-group slot-object hoist: identical slot objects (e.g. `{"body":_c0}`)
		// recur across many lazy-group thunks whenever routes in different groups share a schema
		//
		// Dedup them the same way entries are deduped above, a slot object used by
		// >1 group is hoisted to a shared top-level `_sN` const
		//
		// one used by a single group stays thunk-local. A slot may only be hoisted if every entry
		// ref it closes over is itself top-level (an entry that's still thunk-local can't be
		// referenced from outside its own thunk)
		let slotCounter = 0
		const groupRouteKeys: string[][] = []
		const keySlotSrc = new Map<string, string>()
		const slotStat = new Map<
			string,
			{ groups: Set<number>; safe: boolean }
		>()

		for (let g = 0; g < groupCount; g++) {
			const keys: string[] = []
			const end = Math.min((g + 1) * groupSize, order.length)

			for (let i = g * groupSize; i < end; i++) {
				const key = order[i]!
				const slots = routeSlots.get(key)!
				if (!slots.length) continue

				keys.push(key)

				let safe = true
				const slotSrc =
					'{' +
					slots
						.map(([slot, entrySrc]) => {
							const e = entries.get(entrySrc)!
							if (e.groups.size === 1) safe = false
							return `${JSON.stringify(slot)}:${e.ref}`
						})
						.join(',') +
					'}'

				keySlotSrc.set(key, slotSrc)

				let stat = slotStat.get(slotSrc)
				if (!stat) {
					stat = { groups: new Set(), safe }
					slotStat.set(slotSrc, stat)
				}
				stat.groups.add(g)
				if (!safe) stat.safe = false
			}

			groupRouteKeys.push(keys)
		}

		const hoistedSlotRef = new Map<string, string>()
		for (const [src, stat] of slotStat)
			if (stat.groups.size > 1 && stat.safe) {
				const ref = `_s${slotCounter++}`
				hoistedSlotRef.set(src, ref)
				validatorDecls += `const ${ref} = ${src}\n`
			}

		const thunks: string[] = []
		for (let g = 0; g < groupCount; g++) {
			let localDecls = ''
			const emitted = new Set<string>()
			const localSlotRef = new Map<string, string>()
			const byMethod = new Map<string, string[]>()

			for (const key of groupRouteKeys[g]!) {
				const sep = key.indexOf('\0')
				const method = key.slice(0, sep)
				const path = key.slice(sep + 1)

				for (const [, entrySrc] of routeSlots.get(key)!) {
					const e = entries.get(entrySrc)!
					if (e.groups.size === 1 && !emitted.has(entrySrc)) {
						emitted.add(entrySrc)
						localDecls += `const ${e.ref} = ${entrySrc}\n`
					}
				}

				const slotSrc = keySlotSrc.get(key)!
				let ref = hoistedSlotRef.get(slotSrc)
				if (ref === undefined) {
					ref = localSlotRef.get(slotSrc)
					if (ref === undefined) {
						ref = `_s${slotCounter++}`
						localSlotRef.set(slotSrc, ref)
						localDecls += `const ${ref} = ${slotSrc}\n`
					}
				}

				let paths = byMethod.get(method)
				if (!paths) byMethod.set(method, (paths = []))
				paths.push(`${JSON.stringify(path)}:${ref}`)
			}

			const sliceStr =
				'{' +
				[...byMethod.entries()]
					.map(
						([method, paths]) =>
							`${JSON.stringify(method)}:{${paths.join(',')}}`
					)
					.join(',') +
				'}'

			thunks.push(`() => {\n${localDecls}return ${sliceStr}\n}`)
		}

		validatorDecls += `const _groups = [${thunks.join(', ')}]\n`
		validatorDecls += `const _groupOf = ${JSON.stringify(groupOf)}\n`
	} else {
		const factoryRef = new Map<string, string>()
		const tree = nullObject() as Record<
			string,
			Record<string, Record<string, string>>
		>
		for (const c of captured) {
			const parts = entryParts(c, enc)
			if (!parts.length) continue

			const entrySrc = `{ ${parts.join(', ')} }`

			let ref = factoryRef.get(entrySrc)
			if (ref === undefined) {
				ref = `_c${factoryRef.size}`
				factoryRef.set(entrySrc, ref)
				validatorDecls += `const ${ref} = ${entrySrc}\n`
			}

			const byPath = (tree[c.method] ??= nullObject() as any)
			;(byPath[c.path] ??= nullObject() as any)[c.slot] = ref
		}

		// global slot-object dedup (`_s` consts appended after the `_c`)
		const treeStr = treeToSource(tree)

		validatorExport = `const validators = ${treeStr}\n`
	}

	const aliasRef = new Map<string, string>()
	const factoryRef = new Map<string, string>()
	const handlerRef = new Map<string, string>()

	let handlerDecls = ''
	const handlerTree = nullObject() as Record<string, Record<string, string>>

	for (const h of handlers) {
		// without a shape the route never replays
		const k = h.k === undefined ? '' : `k: ${JSON.stringify(h.k)}`

		// a WS route has no code to replay
		if (!h.code) {
			;(handlerTree[h.method] ??= {})[h.path] =
				`{ ${[k, h.readsCookie && 'c: true'].filter(Boolean).join(', ')} }`
			continue
		}

		const meta = [k, h.light && `l: ${h.light}`].filter(Boolean).join(', ')
		const src = Source.handlerFactory(h.alias, h.code)

		let fref = factoryRef.get(src)
		if (fref === undefined) {
			fref = `_h${factoryRef.size}`
			factoryRef.set(src, fref)
			handlerDecls += `const ${fref} = ${src}\n`
		}

		let wref = handlerRef.get(fref + meta)
		if (wref === undefined) {
			let aref = aliasRef.get(h.alias)
			if (aref === undefined) {
				aref = `_a${aliasRef.size}`
				aliasRef.set(h.alias, aref)
				handlerDecls += `const ${aref} = ${JSON.stringify(
					h.alias ? h.alias.split(',') : []
				)}\n`
			}

			wref = `_w${handlerRef.size}`
			handlerRef.set(fref + meta, wref)
			handlerDecls += `const ${wref} = { a: ${aref}, f: ${fref}, ${meta} }\n`
		}

		;(handlerTree[h.method] ??= {})[h.path] = wref
	}

	let handlerExport = 'const handlers = {\n'
	for (const method in handlerTree) {
		handlerExport += `\t${JSON.stringify(method)}: {\n`
		for (const path in handlerTree[method])
			handlerExport += `\t\t${JSON.stringify(path)}: ${handlerTree[method]![path]},\n`
		handlerExport += '\t},\n'
	}

	handlerExport += '}\n'

	return {
		hasCoercePlan: enc.hasCoercePlan,
		generated:
			enc.branchDecls + enc.unionDecls + validatorDecls + handlerDecls,
		// every decl lives inside the registration IIFE: after
		// `Compiled.release` the module retains nothing but the fingerprint
		iife:
			'(() => {\n' +
			enc.branchDecls +
			(enc.branchDecls && '\n') +
			enc.unionDecls +
			(enc.unionDecls && '\n') +
			validatorDecls +
			handlerDecls +
			'\n' +
			validatorExport +
			'\n' +
			handlerExport +
			'\n' +
			'return { fingerprint, ' +
			(lazy
				? 'lazyGroups: _groups, lazyGroupOf: _groupOf, '
				: 'validators, ') +
			`handlers${enc.hasCoercePlan ? ', planRebuilder: buildCoercedFromPlan' : ''} }\n` +
			'})()'
	}
}

/** The manifest module: shared imports, then one registration per app key */
export function emitModule(
	apps: Pick<CapturedArtifacts, 'key' | 'validators' | 'handlers'>[],
	fingerprint: AotFingerprint,
	options: CompileToSourceOptions | undefined
): string {
	const parts = apps.map((app) =>
		emitRegistration(app.validators, app.handlers, options)
	)
	const hasCaptured = apps.some((app) => app.validators.length)
	const hasHandlers = apps.some((app) => app.handlers.length)

	let body = '// Generated by Elysia build plugin. Do not edit.\n'
	const moduleCondition = options?.moduleCondition ?? 'esm'
	const importNamed = (name: string, specifier: string) =>
		moduleCondition === 'cjs'
			? `const { ${name} } = require(${JSON.stringify(specifier)})\n`
			: `import { ${name} } from ${JSON.stringify(specifier)}\n`

	body += importNamed('Compiled', options?.registerFrom ?? 'elysia')

	if (parts.some((part) => part.hasCoercePlan))
		body += importNamed('buildCoercedFromPlan', 'elysia/coerce-plan')

	if (hasCaptured)
		body += importNamed(
			'Reconstruct',
			options?.reconstructFrom ?? 'elysia/reconstruct'
		)

	// a route compiled live on a cold bridge still reads its frozen validator,
	// so the builder follows the captured validators, not the handlers
	const sealed = apps.flatMap((app) =>
		app.validators.filter((c) => c.bridgeFree)
	)
	const replayMembers = [
		hasHandlers && 'resolveHandlerParams',
		hasCaptured && 'buildFrozenRouteValidator',
		sealed.some((c) => c.customErrors?.length) && 'buildFindCustomError',
		sealed.some((c) => c.async) && 'checkFileTypes'
	].filter(Boolean) as string[]

	for (const name of [
		hasHandlers && 'routeShape',
		replayMembers.length && 'installReplay',
		...replayMembers
	].filter(Boolean) as string[])
		body += importNamed(
			name,
			options?.routeShapeFrom ?? 'elysia/route-shape'
		)

	const needs = (symbol: string) => {
		const pattern = new RegExp(`\\b${symbol}\\b`)

		return parts.some((part) => pattern.test(part.generated))
	}

	if (needs('CheckContext'))
		body += importNamed('CheckContext', 'typebox/schema')
	if (needs('Guard')) body += importNamed('Guard', 'typebox/guard')
	// runs when a validator is built, after the app registered its formats:
	// `Format.Test` would accept everything for a missing one
	if (needs('requireFormat'))
		body +=
			importNamed('Format', 'typebox/format') +
			'const requireFormat = (name) => {\n' +
			'\tconst check = Format.Get(name)\n' +
			'\tif (!check) throw new Error(`[elysia-aot] format "${name}" is not registered. Register it before the first request, and check that only one copy of typebox is installed.`)\n' +
			'\treturn check\n' +
			'}\n' +
			'Compiled.format = Format.Test\n'
	if (needs('Hashing')) body += importNamed('Hashing', 'typebox/system')

	body += '\n'

	// install the reconstruction table before `register`, ahead of any frozen entry
	if (hasCaptured) body += 'Compiled.reconstruct = Reconstruct\n'
	// replay compares each route's `k` against this walker: without it the
	// runtime compiles every route live
	if (hasHandlers) body += 'Compiled.routeShape = routeShape\n'
	// before `register`: a frozen route claimed without it fails closed.
	// Throws when `Compiled` is another copy's, see `installReplay`
	if (replayMembers.length)
		body += `installReplay(Compiled, { ${replayMembers.join(', ')} })\n`

	body += `export const fingerprint = ${JSON.stringify(fingerprint)}\n`
	for (let i = 0; i < parts.length; i++)
		body += `Compiled.register(${parts[i]!.iife}${apps[i]!.key ? ', ' + JSON.stringify(apps[i]!.key) : ''})\n`

	return body
}
