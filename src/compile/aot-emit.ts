/**
 * Build-only source emitters + capture-time verifiers for the AOT manifest.
 *
 * Kept out of `aot-reconstruct.ts` (the runtime-shipped `elysia/reconstruct`
 * module) so sealed bundles don't carry them
 */
import { Format } from 'typebox/format'

import { Compiled, type CheckBuildResult } from './aot'
import {
	collectExternals,
	collectMirrorCodecs,
	collectMirrorUnions,
	Reconstruct
} from './aot-reconstruct'
import {
	buildFindCustomError,
	buildFrozenRouteValidator,
	checkFileTypes,
	replayHandler,
	resolveHandlerParams,
	routeShape
} from './handler/route-shape'

export function reconstructCheck(build: CheckBuildResult): {
	defs: string
	value: string
} {
	const defs = build.functions.join(';\n')

	if (!build.useUnevaluated) {
		const single = /^([A-Za-z_$][\w$]*)\(value\)$/.exec(build.entry.trim())
		if (single) return { defs, value: single[1] }
	}

	const statements =
		(build.useUnevaluated
			? 'const context = new CheckContext({}, {});\n'
			: '') + `return ${build.entry}`

	return { defs, value: `(value) => { ${statements} }` }
}

const checkCode = (defs: string, value: string) => `${defs}; return ${value}`

function reconstructCheckCode(build: CheckBuildResult) {
	const { defs, value } = reconstructCheck(build)
	return checkCode(defs, value)
}

// emit into bundle for frozen check
const checkFactorySource = (identifier: string, code: string) =>
	`(${identifier})=>{${code}}`

const handlerFactorySource = (alias: string, code: string) =>
	`function(h${alias ? ',' + alias : ''}){return ${code}}`

function externalMatches(x: any, y: any) {
	if (x === y) return true
	if (x instanceof RegExp && y instanceof RegExp)
		return x.source === y.source && x.flags === y.flags

	// `findIndex` (not `every`) also compares holes
	return (
		Array.isArray(x) &&
		Array.isArray(y) &&
		x.length === y.length &&
		x.findIndex((v: unknown, j: number) => v !== y[j]) === -1
	)
}

// the function TypeBox passes for a format is the registry's own. Names sharing
// one function may be registered apart at runtime, so that is no match
function formatName(check: unknown) {
	const matches = Format.Entries().filter((entry) => entry[1] === check)

	return matches.length === 1 ? matches[0]![0] : undefined
}

/**
 * Align a TypeBox build's externals with the layout the runtime rebuilds from
 * the schema (`collectExternals`). Returns the build as is when they already
 * match, a copy with a prepended remap when TypeBox >= 1.3.31 passed a lone
 * refinement instead of its `~refine` array or a registered format function
 * (`requireFormat` in the manifest looks it up again), or undefined (don't
 * freeze) when a slot can't be proven equal
 */
export function alignBuildExternals(
	build: CheckBuildResult,
	schema: unknown
): CheckBuildResult | undefined {
	const variables = build.external.variables
	const expected = collectExternals(schema)
	const id = build.external.identifier
	// spliced into the emitted code as a reassignment, so only a bare
	// identifier is safe. TypeBox 1.3.x always uses 'External'
	if (!/^[A-Za-z_$][\w$]*$/.test(id)) return

	const slots: string[] = []

	let j = 0
	let same = variables.length === expected.length
	for (const v of variables) {
		const c = expected[j]

		if (j < expected.length && externalMatches(c, v))
			slots.push(`${id}[${j++}]`)
		else if (Array.isArray(c) && c.length === 1 && c[0] === v) {
			slots.push(`${id}[${j++}][0]`)
			same = false
		} else if (v instanceof RegExp) {
			// TypeBox's own, e.g. the allowed keys of a closed object
			slots.push(
				`new RegExp(${JSON.stringify(v.source)},${JSON.stringify(v.flags)})`
			)
			same = false
		} else {
			const name = formatName(v)
			if (name === undefined) return

			slots.push(`requireFormat(${JSON.stringify(name)})`)
			same = false
		}
	}

	if (j !== expected.length) return
	if (same) return build

	return {
		...build,
		functions: [`${id}=[${slots.join(',')}]`, ...build.functions],
		external: { identifier: id, variables: expected }
	}
}

const mirrorFactorySource = (source: string, hasExternals: boolean) =>
	hasExternals
		? // union: a factory `(d) => (v) => cleaned`. `d` injects the branch checks
			`function(d){${source}}`
		: // plain: the cleaner `(v) => cleaned` directly (no unused-`d` factory)
			`function(v){${source}}`

// Merged check + mirror factory (cm)
const bothFactorySource = (
	identifier: string,
	checkDefs: string,
	checkValue: string,
	mirrorSource: string,
	mirrorHasExternals: boolean
) =>
	`function(${identifier},d){${checkDefs}; return{check:${checkValue},clean:${
		mirrorHasExternals
			? `(function(d){${mirrorSource}})(d)`
			: `function(v){${mirrorSource}}`
	}}}`

// ? Build-only: these source emitters are imported solely by `plugin/aot/source.ts`
export const Source = {
	checkFactory: checkFactorySource,
	checkCode: checkCode,
	handlerFactory: handlerFactorySource,
	mirrorFactory: mirrorFactorySource,
	bothFactory: bothFactorySource
} as const

export function captureMirrorUnions(schema: unknown, truthUnions: any[][]) {
	const branchSchemas = collectMirrorUnions(schema)
	if (branchSchemas.length !== truthUnions.length) return

	const u: { identifier: string; code: string }[][] = []

	for (let ui = 0; ui < truthUnions.length; ui++) {
		if (
			!branchSchemas[ui] ||
			branchSchemas[ui]!.length !== truthUnions[ui]!.length
		)
			return

		const branch: { identifier: string; code: string }[] = []

		for (let i = 0; i < truthUnions[ui]!.length; i++) {
			const raw = truthUnions[ui]![i]?.buildResult as
				| CheckBuildResult
				| undefined

			if (!raw?.functions?.length || !raw.entry) return

			// the live branch schema must reproduce this branch's externals
			const build = alignBuildExternals(raw, branchSchemas[ui]![i])
			if (!build) return

			branch.push({
				identifier: build.external.identifier,
				code: reconstructCheckCode(build)
			})
		}

		u.push(branch)
	}
	return u
}

export function captureMirrorCodecs(
	schema: unknown,
	truthCodecs: Function[],
	dir: 'decode' | 'encode' = 'decode'
) {
	const codecs = collectMirrorCodecs(schema, [], dir)
	if (codecs.length !== truthCodecs.length) return false

	for (let i = 0; i < codecs.length; i++)
		if (codecs[i] !== truthCodecs[i]) return false

	return true
}

export function installReconstructImpl() {
	Compiled.reconstruct = Reconstruct
	Compiled.routeShape = routeShape
	Compiled.replay = {
		resolveHandlerParams,
		buildFrozenRouteValidator,
		buildFindCustomError,
		checkFileTypes,
		replayHandler
	}
}
