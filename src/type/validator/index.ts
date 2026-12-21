import { Evaluate, Module, mutableTypes } from '../typebox-type'
import { Intersect } from '../elysia/intersect'
import type { Validator as BaseTypeBoxValidator } from 'typebox/schema'
import type {
	Static,
	StaticDecode,
	StaticEncode,
	TAny,
	TSchema
} from 'typebox/type'
import {
	Check,
	Clean,
	Decode,
	DecodeUnsafe,
	Default,
	Encode,
	EncodeUnsafe,
	Errors,
	HasCodec,
	SchemaCompile as Compile,
	Build
} from '../typebox-value'
import type { TLocalizedValidationError } from 'typebox/error'

import { applyCoercions, nonAdditionalProperties } from '../coerce'

import { ELYSIA_TYPES } from '../constants'
import {
	cloneNode,
	dropCompiledSource,
	escapePointerSegment,
	isPureRefinement,
	replaceFunction
} from '../shared'
import { Validator, type ValidatorOptions } from '../../validator'

import {
	Compiled,
	reconstruct,
	EMPTY_EXTERNALS,
	inAotBuild,
	captureImpl,
	type FrozenValidator
} from '../../compile/aot'

import { hasProperty } from '../utils'
import {
	ASYNC_REFINE,
	collectFileTypeChecks,
	isAsyncPredicate,
	takeFileTypeChecks,
	type PendingFileTypeCheck
} from '../elysia/file-type'
import { ELYSIA_FORM_PROTOTYPE, EmptyObject, nullObject } from '../../utils'
import { ValidationError } from '../../error'
import {
	applyPrecomputed,
	createDefaultCloner,
	createMergerFromSource,
	createObjectDefaultMerger,
	precomputeCompileFailures,
	verifyPreallocatableDefault
} from './default-precompute'
import { buildFindCustomError } from './custom-error'
import { exactMirrorRequired, getExactMirror } from './exact-mirror'
import { ownSchema, snapshotSchema } from '../../schema-snapshot'
export { TypeBoxValidatorCache, mayHaveFileType } from './validator-cache'
import {
	hasClosedObject,
	isFullyClosedObject,
	schemaHasDangerousProperties,
	schemaSome,
	stripRejected
} from './clean-safe'

import type { MaybePromise } from '../../types'

const moduleCache = new WeakMap<
	Record<string, TSchema>,
	Record<string, TSchema>
>()

function planHasObjStr(node: any): boolean {
	if (!node || typeof node !== 'object') return false
	if (node.os !== undefined) return true
	if (node.i && planHasObjStr(node.i)) return true
	if (node.p)
		for (const k in node.p) if (planHasObjStr(node.p[k])) return true
	if (Array.isArray(node.u))
		for (const b of node.u) if (planHasObjStr(b)) return true
	return false
}

interface Refinement {
	check: (value: unknown) => unknown
}

interface RefinementGroup {
	checks: Array<(value: unknown) => unknown>

	/**
	 * Every member is a framework-owned predicate tagged by `pureRefine`
	 * (the Numeric / IntegerString / BooleanString coercion grammars). Those are
	 * pure and stateless, so the recording pool exists only for user refinement
	 * single-evaluated across the check pass and the failure path `Errors()` walk
	 *
	 * `Errors()` is guaranteed to return the same verdict
	 * A pure group installs no wrapper and is left out of `#refinements`,
	 * so a schema whose only refinements are pure keeps `#validate`'s no-pool fast path
	 *
	 * A group with ANY non-pure member (including a user `t.Refine` stacked on
	 * top of a framework one, which yields a mixed `~refine` array) is `false`
	 * and keeps the recording behaviour verbatim.
	 */
	pure: boolean
}

interface RefineSlot {
	// bumped once per #validate
	epoch: number
	// bumped again before the failure-path Errors() walk
	replayEpoch: number
	occurrences: number
	// How many occurrence rows were recorded during this validation's recording pass
	recorded: number
	verdicts: boolean[][]
}

interface RefineValidation {
	slots: Map<RefinementGroup, RefineSlot>
	epoch: number
	replayEpoch: number
	replay: boolean
	active: boolean
	checking: boolean
}

let activeRefineValidation: RefineValidation | undefined
const refinementGroups = new WeakMap<object, RefinementGroup>()

// Slots seed at epoch 0 so the first #validate call (epoch 1) resets them.
const freshRefineValidation = (
	groups: Set<RefinementGroup>
): RefineValidation => {
	const slots = new Map<RefinementGroup, RefineSlot>()
	for (const group of groups)
		slots.set(group, {
			epoch: 0,
			replayEpoch: 0,
			occurrences: 0,
			recorded: 0,
			verdicts: []
		})

	return {
		slots,
		epoch: 0,
		replayEpoch: 0,
		replay: false,
		active: false,
		checking: false
	}
}

const UNAWAITED_REFINE = '[Elysia] t.Refine check must be synchronous'
const FROZEN_REFINE =
	'[Elysia] t.Refine entry is frozen (TypeBox immutableTypes) and the schema could not be snapshotted: use a plain-object schema'

const guardedChecks = new WeakSet<Function>()

// TypeBox never awaits a check and reads its result as truthy or not, so an
// async check (or one returning a Promise) passed every value. Throw instead
function guardRefinement(refinement: Refinement) {
	const check = refinement.check as Function

	if (
		guardedChecks.has(check) ||
		(check as any)[ASYNC_REFINE] === true ||
		isPureRefinement(refinement)
	)
		return

	if (Object.isFrozen(refinement)) throw new Error(FROZEN_REFINE)

	const guarded = function (this: unknown, value: unknown) {
		const result = check.call(this, value)
		if (typeof result?.then === 'function')
			throw new Error(UNAWAITED_REFINE)

		return result
	}

	guardedChecks.add(guarded)
	refinement.check = replaceFunction(guarded, check)
}

function collectRefinements(
	schema: any,
	out = new Set<RefinementGroup>(),
	seen = new WeakSet<object>()
) {
	// TypeBox takes what is not a schema as "anything", so a model name left
	// inside a schema would validate nothing
	if (typeof schema === 'string')
		throw new Error(
			`[Elysia] "${schema}" is used as a schema, use t.Ref("${schema}")`
		)

	if (!schema || typeof schema !== 'object' || seen.has(schema)) return out
	seen.add(schema)

	const refinements = schema['~refine']
	if (Array.isArray(refinements)) {
		let group = refinementGroups.get(refinements)
		if (!group) {
			const members = refinements.filter(
				(refinement): refinement is Refinement =>
					refinement &&
					typeof refinement === 'object' &&
					typeof refinement.check === 'function'
			)

			for (const refinement of members) guardRefinement(refinement)

			if (members.length && !isAsyncPredicate(members)) {
				group = {
					checks: members.map((refinement) => refinement.check),
					pure: members.every(isPureRefinement)
				}
				refinementGroups.set(refinements, group)

				if (!group.pure)
					for (let index = 0; index < members.length; index++) {
						const refinement = members[index]
						if (Object.isFrozen(refinement))
							throw new Error(FROZEN_REFINE)
						refinement.check = replaceFunction(function (
							this: unknown,
							value: unknown
						) {
							const v = activeRefineValidation
							const slot = v?.slots.get(group!)
							if (!slot) return group!.checks[index].call(this, value)

							if (!v!.replay) {
								if (slot.epoch !== v!.epoch) {
									slot.epoch = v!.epoch
									slot.occurrences = slot.recorded = 0
								}

								if (!index) {
									const occ = slot.occurrences++
									slot.recorded = slot.occurrences
									const results = (slot.verdicts[occ] ??= [])
									const checks = group!.checks
									for (let i = 0; i < checks.length; i++)
										results[i] = Boolean(
											checks[i].call(this, value)
										)
								}

								return slot.verdicts[slot.occurrences - 1]![
									index
								]
							}

							if (slot.replayEpoch !== v!.replayEpoch) {
								slot.replayEpoch = v!.replayEpoch
								slot.occurrences = 0
							}

							if (!index) slot.occurrences++

							return slot.occurrences > slot.recorded
								? true
								: slot.verdicts[slot.occurrences - 1][index]
						}, group.checks[index])
						guardedChecks.add(refinement.check)
					}
			}
		}

		if (group && !group.pure) out.add(group)
	}

	for (const key of [
		'properties',
		'patternProperties',
		'dependentSchemas',
		'dependencies',
		'$defs',
		'definitions'
	]) {
		const map = schema[key]
		if (map && typeof map === 'object' && !Array.isArray(map))
			for (const k of Object.keys(map))
				collectRefinements(map[k], out, seen)
	}

	for (const key of [
		'items',
		'prefixItems',
		'allOf',
		'anyOf',
		'oneOf',
		'additionalItems',
		'additionalProperties',
		'unevaluatedProperties',
		'propertyNames',
		'contains',
		'unevaluatedItems',
		'not',
		'if',
		'then',
		'else'
	]) {
		const child = schema[key]
		if (Array.isArray(child))
			for (const item of child) collectRefinements(item, out, seen)
		else collectRefinements(child, out, seen)
	}

	return out
}

// Fast path for `schema: 'merge'` when every member is a plain object
function divergesFromEvaluate(node: any, seen: WeakSet<object>) {
	if (!node || typeof node !== 'object' || seen.has(node)) return false
	seen.add(node)

	for (const k in node) {
		if (!Object.hasOwn(node, k)) return true
		const v = (node as any)[k]
		if (typeof v === 'object' && v && divergesFromEvaluate(v, seen))
			return true
	}

	return false
}

const SIMPLE_OBJECT_KEYS = new Set(['type', 'properties', 'required'])
export function shallowMergeObjects(members: any[]): TSchema | null {
	const properties: Record<string, unknown> = {}
	let required: string[] | undefined

	for (const m of members) {
		if (
			!m ||
			m['~kind'] !== 'Object' ||
			m['~elyTyp'] !== undefined ||
			!m.properties ||
			divergesFromEvaluate(m, new WeakSet())
		)
			return null

		for (const k of Object.keys(m))
			if (!SIMPLE_OBJECT_KEYS.has(k)) return null

		for (const k in m.properties) {
			if (k in properties) return null // Evaluate intersects overlaps
			properties[k] = m.properties[k]
		}

		if (Array.isArray(m.required) && m.required.length)
			(required ??= []).push(...m.required)
	}

	const out: any = { type: 'object', properties }
	if (required) out.required = required

	return Object.defineProperty(out, '~kind', {
		value: 'Object',
		enumerable: false
	}) as TSchema
}

let inlineRefId = 0

// TypeBox Module() rebuilds Object/Array/Union/Record nodes from enumerable
// keys only, dropping hidden `~codec`/`~refine` (eg. t.Date, t.Codec(t.Object))
function restoreHidden(src: any, dst: any, models: Record<string, any>) {
	if (!dst || typeof dst !== 'object' || dst['~kind'] === 'Cyclic') return

	while (src?.['~kind'] === 'Ref' && dst['~kind'] !== 'Ref')
		src = models[src.$ref]

	if (!src || src === dst || src['~kind'] !== dst['~kind']) return

	if (src['~kind'])
		for (const key of Object.getOwnPropertyNames(src)) {
			const descriptor = Object.getOwnPropertyDescriptor(src, key)!
			if (!descriptor.enumerable && !(key in dst))
				Object.defineProperty(dst, key, descriptor)
		}

	for (const key in dst) restoreHidden(src[key], dst[key], models)
}

function collectReachableModels(
	root: unknown,
	source: Record<string, TSchema>
): Record<string, TSchema> {
	const subset: Record<string, TSchema> = nullObject()
	const seen = new WeakSet<object>()
	const walk = (n: any) => {
		if (!n || typeof n !== 'object' || seen.has(n)) return
		seen.add(n)
		if (
			typeof n.$ref === 'string' &&
			Object.hasOwn(source, n.$ref) &&
			!(n.$ref in subset)
		)
			walk((subset[n.$ref] = snapshotSchema(source[n.$ref] as TSchema)))
		for (const k in n) walk(n[k])
	}
	walk(root)
	return subset
}

function module(models: Record<string, TSchema>) {
	const instantiated: any = mutableTypes(() => Module(models))

	for (const key in models)
		restoreHidden(models[key], instantiated[key], models)

	return instantiated
}

function opaqueCodecs(node: any, memo = new Map<object, any>()): any {
	if (!node || typeof node !== 'object') return node
	if (node['~codec']) return {}

	let out = memo.get(node)
	if (out) return out

	memo.set(node, (out = node))

	for (const key in node) {
		const next = opaqueCodecs(node[key], memo)
		if (next === node[key]) continue

		if (out === node)
			out = Array.isArray(node) ? node.slice() : cloneNode(node, node)

		out[key] = next
	}

	memo.set(node, out)
	return out
}

const LAZY_JIT_THRESHOLD = 16

export function schemaMayHaveAsyncRefine(
	node: any,
	seen: WeakSet<object> = new WeakSet()
) {
	if (!node || typeof node !== 'object' || seen.has(node)) return false
	seen.add(node)

	if (isAsyncPredicate(node['~refine'])) return true

	for (const key of Object.keys(node)) {
		const value = node[key]
		if (
			isAsyncPredicate(value) ||
			(value &&
				typeof value === 'object' &&
				schemaMayHaveAsyncRefine(value, seen))
		)
			return true
	}

	return false
}

async function enforceFileTypeChecks(
	pending: PendingFileTypeCheck[],
	type: string | undefined,
	value: unknown,
	schema: unknown
): Promise<void> {
	const results = await Promise.all(pending.map((x) => x.check))

	for (let i = 0; i < results.length; i++)
		if (results[i] !== true)
			throw new ValidationError(
				type,
				value,
				[
					{
						instancePath:
							findInstancePath(value, pending[i].file) ?? '',
						message: results[i]
					}
				],
				schema
			)
}

function findInstancePath(
	value: unknown,
	target: unknown,
	path = ''
): string | undefined {
	if (value === target) return path
	if (!value || typeof value !== 'object') return

	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			const found = findInstancePath(value[i], target, `${path}/${i}`)
			if (found !== undefined) return found
		}

		return
	}

	for (const key in value) {
		const found = findInstancePath(
			(value as Record<string, unknown>)[key],
			target,
			`${path}/${escapePointerSegment(key)}`
		)
		if (found !== undefined) return found
	}
}

function warnMirrorFailure(schema: unknown, error: unknown) {
	console.warn(
		'Failed to create exactMirror. Please report the following to https://github.com/elysiajs/elysia/issues'
	)

	let report: string
	try {
		report = JSON.stringify(schema, (key, value) =>
			key === 'secrets' ? '[redacted]' : value
		)
	} catch {
		report = '[unserializable schema]'
	}
	console.warn(report)
	console.warn(error)
}

let warnedMissingMirror = false
const NO_BYPASS = Symbol()

interface DefaultFastPath {
	/** `Default(schema, undefined)`; cloned when object-like. */
	value: unknown
	appliesToNull: boolean

	/** `Default(schema, {})`, used to merge child defaults into partial objects. */
	objectTemplate: Record<string, unknown> | undefined

	clone?: () => unknown
	merge?: (value: any) => any
}

export class TypeBoxValidator<
	const in out T extends TSchema = TAny
> extends Validator {
	// MultiValidator compiles its members itself, the caller's included
	static readonly own = ownSchema
	// also guards the member's refinements so an async refine fails closed
	static isAsyncMember(schema: TSchema, compiled: any): boolean {
		const isAsync = (
			compiled.buildResult ?? Build(schema)
		).external.variables.some(isAsyncPredicate)
		collectRefinements(schema)

		return isAsync
	}

	tb?: BaseTypeBoxValidator

	// build time check, bound eagerly from the frozen manifest at construction
	reconstructedCheck?: (value: unknown) => boolean

	schema!: T

	hasCodec!: boolean
	// `declare`: the base initializes it, a redeclared field is a strict-mode error under Bun's AOT checker
	declare isAsync: boolean
	hasDefault!: boolean

	#decodeMirror?: (value: unknown) => unknown
	#encodeMirror?: (value: unknown) => unknown
	#refinements?: Set<RefinementGroup>

	// Pooled once per validator; #validate resets it via an epoch counter rather than re-allocating
	// Safe because #validate is synchronous and nesting only ever interleaves different validator
	#refineScratch?: RefineValidation
	#findCustomError?: (
		value: unknown
	) => { instancePath: string; error: unknown } | undefined

	// Default fast path (AOT-baked when available)
	precomputeSafe = false
	#defaultFastPath?: DefaultFastPath

	#noValidate!: boolean
	#isForm = false
	#hasOptional = false
	#cleanRedundant = false
	#stripClean?: (value: unknown) => unknown

	// Lazy-JIT deferral state
	#deferred = false
	#hits = 0

	constructor(
		schema: T,
		options?: ValidatorOptions,
		name?: string,
		isIntersectable?: boolean
	) {
		super()

		const aot = options?.aot
		const slot = options?.slot
		const norm = options?.normalize
		const sanitize = options?.sanitize

		const merge = (s: T) => {
			const members = [s, ...options!.schemas!.map(ownSchema)]
			// fast path because Evaluate(Intersect(...)) is deep clone
			return (shallowMergeObjects(members) ??
				mutableTypes(() =>
					Evaluate(Intersect(members as any))
				)) as unknown as T
		}

		if (!name) schema = ownSchema(schema)
		if (isIntersectable) schema = merge(schema)

		const originalElyTyp = (schema as any)?.['~elyTyp']
		// raw (uncoerced) schema, retained for the bridge-free marker
		const rawSchema: unknown = schema

		const frozen =
			aot && slot
				? Compiled.getValidator(
						aot.method,
						aot.path,
						slot,
						options.app?.['~programId']
					)
				: undefined

		let schemaHasRef = false
		if (name && options?.models) {
			// WeakMap#getOrInsertComputed is Bun-only, Node 24 lacks it
			let modelModule = moduleCache.get(options.models)
			if (modelModule === undefined) {
				const models = options.models as Record<string, TSchema>
				const out: Record<string, TSchema> = {}

				for (const modelName in models) {
					// a direct validator's models are the caller's, own them like `.model()`
					const value: Record<string, unknown> = {}
					for (
						let source: any = snapshotSchema(models[modelName]);
						source && source !== Object.prototype;
						source = Object.getPrototypeOf(source)
					)
						for (const key of Object.getOwnPropertyNames(source))
							if (key !== '$id' && !Object.hasOwn(value, key))
								Object.defineProperty(
									value,
									key,
									Object.getOwnPropertyDescriptor(
										source,
										key
									)!
								)

					out[modelName] = value as TSchema
				}

				moduleCache.set(options.models, (modelModule = module(out)))
			}
			schema = (modelModule as any)[name]
			if (isIntersectable) schema = merge(schema)
		} else if (options?.models && typeof name !== 'string') {
			schemaHasRef = frozen
				? frozen.r === 1
				: schemaSome(schema, (n) => !!n.$ref)
			if (schemaHasRef) {
				const id = `inline@${++inlineRefId}`
				const models = collectReachableModels(
					schema,
					options.models as Record<string, TSchema>
				)
				models[id] = schema as TSchema
				schema = module(models)[id]
			}
		}

		const isFrozen = !!(
			aot &&
			slot &&
			norm !== 'typebox' &&
			(frozen?.c || frozen?.cm)
		)
		if (isFrozen) {
			this.isAsync = frozen!.a === 1
			this.hasDefault = frozen!.d === 1
			this.hasCodec = frozen!.k === 1
		}

		const plan = isFrozen ? frozen!.cp : undefined
		const rebuild = plan
			? Compiled.getPlanRebuilder(options?.app?.['~programId'])
			: undefined

		this.schema = (
			plan && rebuild && !planHasObjStr(plan)
				? rebuild(schema as any, plan)
				: isFrozen && !plan && !this.hasCodec
					? schema
					: applyCoercions(schema as any, options?.coerces)
		) as T

		if (norm === false && slot !== 'headers' && slot !== 'cookie')
			this.schema = nonAdditionalProperties(this.schema as any) as T

		const capturing = inAotBuild()
		let hasCustomError: boolean | undefined
		if (!isFrozen) {
			this.hasCodec = HasCodec(this.schema)
			this.hasDefault = hasProperty('default', this.schema as any)

			const mayHaveAsync = schemaMayHaveAsyncRefine(this.schema as any)
			hasCustomError = schemaSome(
				this.schema as any,
				(node) => node.error !== undefined
			)

			const deferrable =
				!capturing &&
				!options?.eager &&
				!mayHaveAsync &&
				!hasCustomError

			if (deferrable) {
				this.#deferred = true
				this.isAsync = false
			} else {
				this.tb =
					capturing && captureImpl
						? captureImpl.sourceOnlyValidator(
								this.schema as TSchema
							)
						: Compile(this.schema as TSchema)

				if (!capturing && !mayHaveAsync) {
					this.isAsync = false
					dropCompiledSource(this.tb)
				} else {
					// TypeBox >= 1.3.24 no longer keeps `buildResult` on the
					// Validator (sinclairzx81/typebox#1680): rebuild for externals
					const build: any =
						(this.tb as any).buildResult ??
						Build(this.schema as TSchema)

					this.isAsync =
						build.external.variables.some(isAsyncPredicate)

					if (capturing && captureImpl && aot && slot)
						captureImpl.maybeCapture({
							aot,
							slot,
							hasRef: schemaHasRef,
							originalSchema: schema,
							schema: this.schema,
							hasCodec: this.hasCodec,
							hasDefault: this.hasDefault,
							coerces: options!.coerces,
							normalize: norm,
							buildResult: build
						})
					else if (!capturing) dropCompiledSource(this.tb)
				}
			}
		}

		// every validator guards its refinements, only a sync one replays them
		const refinements = collectRefinements(this.schema)
		if (!this.isAsync && refinements.size) this.#refinements = refinements

		const def =
			frozen?.ps === 1
				? frozen
				: this.hasDefault
					? verifyPreallocatableDefault(
							this.schema as TSchema,
							capturing
						)
					: undefined

		if (def) {
			const fromFrozen = def === frozen
			const objectTemplate =
				def.pod !== undefined
					? (Object.freeze(def.pod) as Record<string, unknown>)
					: undefined
			// Snapshot rather than a resettable flag: `verifyPreallocatableDefault`
			// above already compiles and discards a merge source during AOT
			// capture, so only failures from the calls below are ours.
			const failures = fromFrozen ? 0 : precomputeCompileFailures()

			this.precomputeSafe = true
			this.#defaultFastPath = {
				value: def.pd,
				appliesToNull: fromFrozen ? def.pn === 1 : !!(def as any).pn,
				objectTemplate,
				clone: fromFrozen
					? (def as FrozenValidator).dc
					: def.pd !== null && typeof def.pd === 'object'
						? createDefaultCloner(def.pd)
						: undefined,
				merge: fromFrozen
					? (def as FrozenValidator).pm
					: (def as any).ms
						? createMergerFromSource((def as any).ms)
						: objectTemplate !== undefined
							? createObjectDefaultMerger(objectTemplate)
							: undefined
			}

			// A source was emitted but did not compile: the JIT fast path is
			// gone and we fell back to `applyPrecomputed`. Declining to emit
			// keeps `precomputeSafe` true, as before.
			if (!fromFrozen && precomputeCompileFailures() !== failures)
				this.precomputeSafe = false
		}

		this.#noValidate = originalElyTyp === ELYSIA_TYPES.NoValidate
		this.#isForm = originalElyTyp === ELYSIA_TYPES.Form
		// t.MaybeEmpty is optional as a property only: its own check (and any
		// refine on it) still runs on an empty root
		this.#hasOptional =
			!!(this.schema as any)?.['~optional'] &&
			(this.schema as any)['~elyTyp'] !== ELYSIA_TYPES.MaybeEmpty

		if (frozen?.ic)
			reconstruct().reconstructInnerCodecs(frozen.ic, this.schema)

		// TypeBox Clean, over the schema with each codec opaque (`opaqueCodecs`)
		let typeboxSchema: TSchema | undefined
		const typeboxClean = (value: unknown) =>
			Clean(
				(typeboxSchema ??= this.hasCodec
					? opaqueCodecs(this.schema)
					: this.schema),
				value
			)

		const useMirror = norm !== false && norm !== 'typebox'
		const dangerous =
			norm !== false && schemaHasDangerousProperties(this.schema)

		const cloneClean = (v: unknown) => typeboxClean(structuredClone(v))
		let resolveMirror: (() => (value: unknown) => unknown) | undefined

		if (isFrozen && frozen!.cm) {
			const both = reconstruct().instantiateFrozenBoth(
				frozen!,
				this.schema,
				schema,
				sanitize
			)
			this.reconstructedCheck = both.check
			this.Clean =
				norm === false ? undefined : dangerous ? typeboxClean : both.clean
		} else {
			if (isFrozen)
				this.reconstructedCheck = frozen!.c!(
					frozen!.e
						? reconstruct().collectExternals(this.schema)
						: EMPTY_EXTERNALS
				)

			const wantMirror = useMirror && !dangerous && !frozen?.m
			const createMirror = wantMirror ? getExactMirror() : undefined

			if (wantMirror && !createMirror) {
				// A named implementation or sanitize is a hard requirement,
				// `normalize: true` only asks for normalization
				if (norm === 'exactMirror' || sanitize)
					throw exactMirrorRequired()

				if (norm === true && !warnedMissingMirror) {
					warnedMissingMirror = true

					console.warn(
						"exact-mirror is unavailable, normalization degraded to TypeBox. Install exact-mirror, or bundle it statically with the AOT build plugin ('elysia/plugin/aot/<bundler>', e.g. /bun or /vite) to restore the fast path. Use normalize: 'typebox' to silence this."
					)
				}
			}

			try {
				if (norm === false) this.Clean = undefined
				else if (norm === 'typebox' || dangerous)
					this.Clean = typeboxClean
				else if (aot && slot && frozen?.m) {
					const m = frozen.m
					let clean: ((value: unknown) => unknown) | undefined

					this.Clean = (value: unknown) => {
						if (clean === undefined)
							try {
								clean = reconstruct().instantiateFrozenMirror(
									m,
									schema,
									sanitize
								)
							} catch (error) {
								if (sanitize) throw error

								warnMirrorFailure(schema, error)
								clean = (v) => v
							}

						return clean(value)
					}
				} else {
					if (aot && slot && capturing && captureImpl)
						captureImpl.captureMirror(schema, aot, slot, sanitize)

					if (!createMirror) this.Clean = typeboxClean
					else {
						const build = () =>
							createMirror(schema, {
								Compile,
								sanitize
							}) as (value: unknown) => unknown

						if (sanitize || capturing) this.Clean = build()
						else {
							let fn: ((value: unknown) => unknown) | undefined
							resolveMirror = () => {
								if (!fn)
									try {
										fn = build()
										this.Clean = fn
										if (this.#stripClean)
											this.#stripClean = fn
									} catch (error) {
										warnMirrorFailure(schema, error)
										this.Clean = fn = typeboxClean
										if (this.#stripClean)
											this.#stripClean = cloneClean
									}

								return fn
							}

							this.Clean = (v) => resolveMirror!()(v)
						}
					}
				}
			} catch (error) {
				// TypeBox Clean can't sanitize, like `exactMirrorRequired` above
				if (sanitize) throw error

				warnMirrorFailure(schema, error)

				if (norm !== false) this.Clean = typeboxClean
			}
		}

		this.#cleanRedundant =
			!!this.Clean &&
			!sanitize &&
			norm !== 'typebox' &&
			isFullyClosedObject(this.schema)

		// TypeBox Clean works in place: a rejected value must stay as it is
		if (!this.#isForm && hasClosedObject(this.schema))
			this.#stripClean = resolveMirror
				? (v) => {
						const fn = resolveMirror!()
						return fn === typeboxClean ? cloneClean(v) : fn(v)
					}
				: this.Clean === typeboxClean
					? cloneClean
					: this.Clean

		if (
			this.hasCodec &&
			!dangerous &&
			!this.#isForm &&
			!this.#noValidate &&
			useMirror
		) {
			const isResp = !!slot?.startsWith('r')
			const dir = isResp ? 'encode' : 'decode'
			const frozenMirror = isResp ? frozen?.em : frozen?.dm
			const codecSchema = this.schema as TSchema
			const codecFallback = (v: unknown) => {
				const out = isResp
					? Encode(codecSchema, v as any)
					: DecodeUnsafe(nullObject(), codecSchema, v)
				return this.Clean ? this.Clean(out) : out
			}

			let mirror: ((value: unknown) => unknown) | undefined
			if (aot && slot && frozenMirror) {
				let run: ((value: unknown) => unknown) | undefined
				mirror = (value: unknown) => {
					if (run === undefined)
						try {
							run = reconstruct().instantiateFrozenDecodeMirror(
								frozenMirror,
								codecSchema,
								sanitize,
								dir
							)
						} catch {
							run = codecFallback
						}

					return run(value)
				}
			} else {
				if (aot && slot && capturing && captureImpl)
					captureImpl.captureCodecMirror(
						codecSchema,
						aot,
						slot,
						sanitize,
						dir
					)

				const createMirror = getExactMirror()
				if (createMirror) {
					const build = () =>
						createMirror(codecSchema, {
							Compile,
							sanitize,
							[dir]: true
						}) as (value: unknown) => unknown

					if (!isFrozen && !capturing && !sanitize)
						mirror = (value: unknown) => {
							let fn: (value: unknown) => unknown
							try {
								fn = build()
							} catch {
								fn = codecFallback
							}

							if (isResp) this.#encodeMirror = fn
							else this.#decodeMirror = fn

							return fn(value)
						}
					else
						try {
							mirror = build()
						} catch {}
				}
			}

			if (isResp) this.#encodeMirror = mirror
			else this.#decodeMirror = mirror
		}

		if (!this.#noValidate && hasCustomError !== false)
			this.#findCustomError = buildFindCustomError(this.schema, frozen)

		if (aot && slot && capturing && captureImpl)
			captureImpl.captureBridgeFree(aot, slot, rawSchema)
	}

	#error(
		value: unknown,
		type?: string,
		errors?: TLocalizedValidationError[]
	): ValidationError {
		return new ValidationError(
			type,
			value,
			errors ?? (() => this.Errors(value)),
			this.schema,
			this.#findCustomError
		)
	}

	#validate(
		value: unknown,
		countHit = true
	): TLocalizedValidationError[] | undefined {
		if (!this.#refinements) {
			const valid = countHit
				? this.Check(value as Static<T>)
				: this.#check(value as Static<T>, false)

			return valid ? undefined : []
		}

		const pool = (this.#refineScratch ??= freshRefineValidation(
			this.#refinements
		))

		const usingPool = !pool.active
		const validation = usingPool
			? pool
			: freshRefineValidation(this.#refinements)

		const previous = activeRefineValidation
		if (usingPool) pool.active = true
		validation.epoch++
		validation.replay = false
		activeRefineValidation = validation

		try {
			const valid = countHit
				? this.Check(value as Static<T>)
				: this.#check(value as Static<T>, false)
			if (valid) return

			validation.replay = true
			// Replay re-walks occurrences from zero without re-invoking
			// refines and without wiping the recorded verdict rows.
			validation.replayEpoch++
			return this.Errors(value)
		} finally {
			activeRefineValidation = previous
			if (usingPool) pool.active = false
		}
	}

	Check(value: Static<T>): boolean {
		return this.#check(value, true)
	}

	#check(value: Static<T>, countHit: boolean): boolean {
		if (countHit) this.#tick()

		const pool = this.#refineScratch
		if (!pool?.active || !this.#refinements) return this.#rawCheck(value)

		const prev = activeRefineValidation
		const nested = pool.checking
		if (nested) activeRefineValidation = undefined
		else pool.checking = true
		try {
			return this.#rawCheck(value)
		} finally {
			if (nested) activeRefineValidation = prev
			else pool.checking = false
		}
	}

	#rawCheck(value: Static<T>): boolean {
		if (this.reconstructedCheck) return this.reconstructedCheck(value)
		if (this.#deferred) return Check(this.schema as TSchema, value)

		return this.tb!.Check(value)
	}

	// Increment the hit counter and materialize once the threshold is crossed
	// A no-op after materialization (`#deferred` is false)
	#tick() {
		if (this.#deferred && ++this.#hits >= LAZY_JIT_THRESHOLD) {
			const tb = Compile(this.schema as TSchema)
			this.tb = tb
			dropCompiledSource(tb)
			this.#deferred = false
		}
	}

	Errors(value: unknown): TLocalizedValidationError[] {
		return Errors(this.schema, value)
	}

	Decode(value: Static<T>): StaticDecode<T> {
		return Decode(this.schema, value)
	}

	Encode(value: Static<T>): StaticEncode<T> {
		return this.hasCodec ? Encode(this.schema, value) : (value as any)
	}

	#strip(
		value: Static<T>,
		type: string | undefined,
		errors: TLocalizedValidationError[]
	) {
		if (this.#stripClean) {
			const stripped = stripRejected(this.#stripClean, value) as Static<T>

			if (stripped !== undefined) {
				const remaining = this.#validate(stripped, false)
				if (!remaining) return stripped

				value = stripped
				errors = remaining
			}
		}

		throw this.#error(value, type, errors.length ? errors : undefined)
	}

	EncodeFrom(value: Static<T>, type?: string): StaticEncode<T> {
		// EncodeFrom owns its hit; internal validation intentionally avoids a
		// second public Check dispatch and tick
		this.#tick()

		if (this.#isForm || !this.hasCodec) {
			const errors = this.#noValidate
				? undefined
				: this.#validate(value, false)

			if (errors) value = this.#strip(value, type, errors)

			// Form values are returned as-is (never cleaned)
			if (this.Clean && !this.#isForm)
				value = this.Clean(value) as Static<T>

			return value as any
		}

		try {
			if (this.#encodeMirror) {
				const out = this.#encodeMirror(value)

				const errors = this.#noValidate
					? undefined
					: this.#validate(out as any, false)
				if (errors)
					throw new ValidationError(
						type,
						out,
						errors.length ? errors : () => this.Errors(out),
						this.schema
					)

				return out as any
			}

			const out = this.#noValidate
				? (EncodeUnsafe(nullObject(), this.schema, value) as any)
				: Encode(this.schema, value)

			return this.Clean ? (this.Clean(out) as any) : out
		} catch (e) {
			if (this.#noValidate)
				return this.Clean ? (this.Clean(value) as any) : (value as any)

			this.#rethrow(e, value, type)
		}
	}

	#rethrow(e: any, value: unknown, type?: string): never {
		if (e instanceof ValidationError) throw e
		if (e?.error) throw e.error
		if (e?.status) throw e

		throw new ValidationError(
			type,
			value,
			() => this.Errors(value),
			this.schema
		)
	}

	#markForm(value: unknown) {
		if (value !== null && typeof value === 'object') {
			const previous = Object.getPrototypeOf(value)
			if (previous === ELYSIA_FORM_PROTOTYPE) return

			Object.setPrototypeOf(value, ELYSIA_FORM_PROTOTYPE)
			return previous as object | null
		}
	}

	#unmarkForm(value: unknown, previous: object | null) {
		if (
			value !== null &&
			typeof value === 'object' &&
			Object.getPrototypeOf(value) === ELYSIA_FORM_PROTOTYPE
		)
			Object.setPrototypeOf(value, previous)
	}

	From(value: Static<T>, type?: string): MaybePromise<Static<T>> {
		return this.isAsync
			? this.FromAsync(value, type)
			: this.FromSync(value, type)
	}

	#applyDefault(value: Static<T>): Static<T> {
		const defaults = this.#defaultFastPath
		if (!defaults) return Default(this.schema, value) as any

		if (
			value === undefined ||
			(value === null && defaults.appliesToNull)
		) {
			const v = defaults.value
			return (
				v === null || typeof v !== 'object'
					? v
					: defaults.clone
						? defaults.clone()
						: structuredClone(v)
			) as any
		}

		if (value !== null && typeof value === 'object') {
			if (defaults.merge) return defaults.merge(value)
			if (defaults.objectTemplate && !Array.isArray(value))
				return applyPrecomputed(
					defaults.objectTemplate,
					value as any
				) as any
		}

		return value
	}

	#optionalBypass(value: Static<T>): Static<T> | typeof NO_BYPASS {
		const schema = this.schema as any
		if (!schema?.['~optional']) return NO_BYPASS

		const isObj = schema['~kind'] === 'Object'
		if (value === undefined || value === null)
			return (isObj ? new EmptyObject() : value) as Static<T>

		if (
			isObj &&
			typeof value === 'object' &&
			!Array.isArray(value) &&
			!Object.keys(value as object).length
		)
			return new EmptyObject() as Static<T>

		return NO_BYPASS
	}

	#decodeAndClean(value: Static<T>, type?: string): Static<T> {
		if (this.hasCodec)
			if (this.#decodeMirror)
				value = this.#decodeMirror(value) as Static<T>
			else
				try {
					value = DecodeUnsafe(
						nullObject() as {},
						this.schema,
						value
					) as Static<T>
				} catch (e) {
					this.#rethrow(e, value, type)
				}

		return this.Clean && !this.#decodeMirror && !this.#cleanRedundant
			? (this.Clean(value) as Static<T>)
			: value
	}

	async FromAsync(value: Static<T>, type?: string): Promise<Static<T>> {
		if (this.hasDefault) value = this.#applyDefault(value)

		if (this.#hasOptional) {
			const bypass = this.#optionalBypass(value)
			if (bypass !== NO_BYPASS) return bypass
		}

		const markedValue = value
		const marked = this.#isForm ? this.#markForm(value) : undefined
		try {
			if (!this.#noValidate) {
				// take() MUST run even if Check throws (type-elysia-2)
				collectFileTypeChecks()

				let errors: TLocalizedValidationError[] | undefined
				let pendingFile: ReturnType<typeof takeFileTypeChecks>
				try {
					errors = this.#validate(value)
				} finally {
					pendingFile = takeFileTypeChecks()
				}

				if (errors) {
					collectFileTypeChecks()
					try {
						value = this.#strip(value, type, errors)
					} finally {
						pendingFile = takeFileTypeChecks()
					}
				}
				if (pendingFile)
					await enforceFileTypeChecks(
						pendingFile,
						type,
						value,
						this.schema
					)
			}

			return this.#decodeAndClean(value, type)
		} finally {
			if (marked !== undefined) this.#unmarkForm(markedValue, marked)
		}
	}

	FromSync(value: Static<T>, type?: string): Static<T> {
		if (this.hasDefault) value = this.#applyDefault(value)

		if (this.#hasOptional) {
			const bypass = this.#optionalBypass(value)
			if (bypass !== NO_BYPASS) return bypass
		}

		const markedValue = value
		const marked = this.#isForm ? this.#markForm(value) : undefined
		try {
			const errors = this.#noValidate ? undefined : this.#validate(value)
			if (errors) value = this.#strip(value, type, errors)

			return this.#decodeAndClean(value, type)
		} finally {
			if (marked !== undefined) this.#unmarkForm(markedValue, marked)
		}
	}
}
