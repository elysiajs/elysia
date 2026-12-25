import { loadTypeNamespace, mutableTypes } from '../typebox-type'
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
	Clone,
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
	defineHidden,
	dropCompiledSource,
	guardCheck,
	guardedChecks,
	isFrozen as isFrozenObj,
	isObj as isObjVal,
	isPureRefinement,
	ownNames,
	replaceFunction,
	copyNonEnumerable,
	replaceNodes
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
import { checkFileTypes, isAsyncPredicate } from '../elysia/file-type'
import {
	ELYSIA_FORM_PROTOTYPE,
	EmptyObject,
	defineProperty,
	freeze,
	getOwnPropertyDescriptor,
	getPrototypeOf,
	hasOwn,
	isArray,
	isEmpty,
	isFn,
	isStr,
	keys as keysOf,
	nullObject
} from '../../utils'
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
	needsTypeboxClean,
	schemaSome,
	isRecursiveUnion,
	stripRejected
} from './clean-safe'
import { sanitizeValue } from './sanitize'
import { mergeSchemas, narrowKeyword } from './merge'
import { ownModels } from './references'

import type { MaybePromise } from '../../types'

const moduleCache = new WeakMap<
	Record<string, TSchema>,
	(name: string) => TSchema | undefined
>()

function planHasObjStr(node: any): boolean {
	if (!isObjVal(node)) return false
	if (node.os !== undefined) return true
	if (node.i && planHasObjStr(node.i)) return true
	if (node.p)
		for (const k in node.p) if (planHasObjStr(node.p[k])) return true
	if (isArray(node.u))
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

const FROZEN_REFINE =
	'[Elysia] t.Refine entry is frozen (TypeBox immutableTypes) and the schema could not be snapshotted: use a plain-object schema'

function guardRefinement(refinement: Refinement) {
	const guarded = guardCheck(refinement)
	if (!guarded) return

	if (isFrozenObj(refinement)) throw new Error(FROZEN_REFINE)

	refinement.check = guarded
}

function collectRefinements(
	schema: any,
	out = new Set<RefinementGroup>(),
	seen = new WeakSet<object>()
) {
	// TypeBox takes what is not a schema as "anything", so a model name left
	// inside a schema would validate nothing
	if (isStr(schema))
		throw new Error(
			`[Elysia] "${schema}" is used as a schema, use t.Ref("${schema}")`
		)

	if (!isObjVal(schema) || seen.has(schema)) return out
	seen.add(schema)

	// the same for a `t.Partial`, `t.Pick`, ... whose model is not known
	if (schema['~kind'] === 'Deferred')
		throw new Error(
			`[Elysia] t.${schema.action} can't find the model of its t.Ref`
		)

	const refinements = schema['~refine']
	if (isArray(refinements)) {
		let group = refinementGroups.get(refinements)
		if (!group) {
			const members = refinements.filter(
				(refinement): refinement is Refinement =>
					isObjVal(refinement) && isFn(refinement.check)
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
						if (isFrozenObj(refinement))
							throw new Error(FROZEN_REFINE)
						refinement.check = replaceFunction(function (
							this: unknown,
							value: unknown
						) {
							const v = activeRefineValidation
							const slot = v?.slots.get(group!)
							if (!slot)
								return group!.checks[index].call(this, value)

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
		if (isObjVal(map) && !isArray(map))
			for (const k of keysOf(map)) collectRefinements(map[k], out, seen)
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
		if (isArray(child))
			for (const item of child) collectRefinements(item, out, seen)
		else collectRefinements(child, out, seen)
	}

	return out
}

// a name for a generated model, which an app's own model may already have
function freeName(name: string, models: Record<string, unknown>) {
	while (hasOwn(models, name)) name += '@'

	return name
}

// a reference to a model, not a `t.Cyclic` that holds its own definitions
const isModelRef = (node: any) => isStr(node.$ref) && node.$defs === undefined

function collectReachableModels(
	root: unknown,
	source: Record<string, TSchema>
): Record<string, TSchema> {
	const subset: Record<string, TSchema> = nullObject()
	const seen = new WeakSet<object>()
	const walk = (n: any) => {
		if (!isObjVal(n) || seen.has(n)) return
		seen.add(n)
		if (isStr(n.$ref) && n.$defs) return
		if (isModelRef(n) && hasOwn(source, n.$ref) && !(n.$ref in subset))
			walk((subset[n.$ref] = snapshotSchema(source[n.$ref] as TSchema)))
		for (const k in n) walk(n[k])
	}
	walk(root)
	return subset
}

const pointerKeys = new Set(['$ref', 'action', 'parameters', 'options'])

// what is written on a `t.Ref` or a waiting `t.Partial` applies to its model
function carryOver(from: any, to: any) {
	const keywords = keysOf(from).filter(
		(key) =>
			!pointerKeys.has(key) &&
			!(key === 'type' && from.type === 'deferred')
	)
	const refine = from['~refine']
	const outer = from['~codec']
	const inner = to['~codec']

	if (!keywords.length && !refine && !outer && !('~optional' in from))
		return to

	const node = cloneNode(to, to) as any
	const others: Record<string, unknown> = {}
	for (const key of keywords) {
		// cleaning a union reads its `type` as an object without fields
		const narrowed =
			key === 'type' && to.type === undefined
				? undefined
				: narrowKeyword(key, to[key], from[key])

		if (narrowed === undefined) others[key] = from[key]
		else node[key] = narrowed
	}

	const refinements = [...(to['~refine'] ?? []), ...(refine ?? [])]
	// one node holds a keyword once, both the model's and this one apply
	if (keysOf(others).length)
		refinements.push({
			check: (value: unknown) => Check(others as TSchema, value),
			error: (value: unknown) =>
				Errors(others as TSchema, value)[0]?.message
		})

	if ('~optional' in from) defineHidden(node, '~optional', from['~optional'])

	if (refinements.length) defineHidden(node, '~refine', refinements)

	if (outer)
		defineHidden(
			node,
			'~codec',
			inner
				? {
						decode: (value: unknown) =>
							outer.decode(inner.decode(value)),
						encode: (value: unknown) =>
							inner.encode(outer.encode(value))
					}
				: outer
		)

	return node
}

/**
 * Resolves every `t.Ref` of a model
 *
 * Not with `t.Module`: it drops hidden codecs and refinements, and accepts any
 * value for a reference it leaves in place, which is one given as a keyword
 * (`additionalProperties`, `not`) or to `t.Pick` inside a recursive model
 */
function module(source: Record<string, TSchema>) {
	const type = loadTypeNamespace().type as any
	const models: Record<string, TSchema> = nullObject()
	const resolved: Record<string, TSchema> = nullObject()

	// a `t.Partial`, `t.Pick`, ... of a reference waits for the model. Undefined
	// when there is no such model
	const evaluate = (node: any, path: string[] = []) => {
		const operands =
			node.action === 'Mapped'
				? mappedOperands(node.parameters, path)
				: operand(node.parameters, path)

		return operands && type[node.action](...operands, node.options)
	}

	// only the keys are needed up front, and `identifier` is a name for each key
	const mappedOperands = (
		[identifier, keys, ...rest]: any[],
		path: string[]
	) => {
		const known = operand(keys, path)

		return (
			known && [
				identifier,
				known,
				...rest.map((part) =>
					replaceNodes(part, (node) => {
						if (node.$defs) return node
						if (!isModelRef(node) || node.$ref === identifier.name)
							return

						const known = operand(node, path)
						return known && carryOver(node, known)
					})
				)
			]
		)
	}

	const operand = (node: any, path: string[]): any => {
		if (isArray(node)) {
			const members = node.map((member) => operand(member, path))

			return members.includes(undefined) ? undefined : members
		}

		if (node['~kind'] === 'Deferred') return evaluate(node, path)

		if (isModelRef(node))
			return hasOwn(source, node.$ref) && !path.includes(node.$ref)
				? operand(source[node.$ref], [...path, node.$ref])
				: undefined

		const members = node.allOf ?? node.anyOf
		if (!members) return node

		const operands = operand(members, path)
		if (!operands) return

		const copy: any = cloneNode(node, node)
		copy[node.allOf ? 'allOf' : 'anyOf'] = operands

		return copy
	}

	// each becomes a model of its own, which one inside itself can refer to
	const names = new Map<unknown, string>()
	const nameDeferred = (node: any) => {
		if (node.$defs) return node
		if (node['~kind'] !== 'Deferred') return

		let name = names.get(node.parameters)
		if (!name) {
			const evaluated = evaluate(node)
			if (!evaluated) return

			name = freeName(`${node.action}@${names.size}`, source)
			names.set(node.parameters, name)
			models[name] = replaceNodes(evaluated, nameDeferred)
		}

		return carryOver(node, type.Ref(name))
	}

	mutableTypes(() => {
		for (const name in source) {
			const model = source[name] as any
			const evaluated =
				model['~kind'] === 'Deferred' ? evaluate(model) : undefined

			models[name] = replaceNodes(
				evaluated ? carryOver(model, evaluated) : model,
				nameDeferred
			)
		}
	})

	const inlineModel = (node: any) => {
		if (node.$defs) return node

		const model = isModelRef(node) && resolveModel(node.$ref)
		if (!model) return

		// its keywords may refer to a model too
		const { $ref, ...keywords } = node
		copyNonEnumerable(node, keywords)

		return carryOver(replaceNodes(keywords, inlineModel), model)
	}

	const resolveModel = (name: string): TSchema | undefined => {
		if (resolved[name] || !hasOwn(models, name)) return resolved[name]

		const reachable = collectReachableModels(models[name], models)

		return (resolved[name] =
			name in reachable
				? mutableTypes(() => type.Cyclic(reachable, name))
				: replaceNodes(models[name], inlineModel))
	}

	return resolveModel
}

const LAZY_JIT_THRESHOLD = 16

export function schemaMayHaveAsyncRefine(
	node: any,
	seen: WeakSet<object> = new WeakSet()
) {
	if (!isObjVal(node) || seen.has(node)) return false
	seen.add(node)

	if (isAsyncPredicate(node['~refine'])) return true

	for (const key of keysOf(node)) {
		const value = node[key]
		if (
			isAsyncPredicate(value) ||
			(isObjVal(value) && schemaMayHaveAsyncRefine(value, seen))
		)
			return true
	}

	return false
}

function warnMirrorFailure(schema: unknown, error: unknown) {
	console.warn(
		'Failed to create exactMirror (report at github.com/elysiajs/elysia/issues)'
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

// Caches 1-arg sub-branch `Compile(branch)` calls made by `exact-mirror`
// (mostly shared frozen Numeric/BooleanString/IntegerString coercion branches).
let mirrorCompileCache: WeakMap<object, BaseTypeBoxValidator> | undefined

function cachedMirrorCompile(schema: TSchema) {
	if (schema && typeof schema === 'object') {
		let compiled = mirrorCompileCache?.get(schema)
		if (compiled) return compiled

		compiled = Compile(schema)
		dropCompiledSource(compiled)
		;(mirrorCompileCache ??= new WeakMap()).set(schema, compiled)

		return compiled
	}
	return Compile(schema)
}

export function clearMirrorCompileCache() {
	mirrorCompileCache = undefined
}

function compileCustomErrorCheck(node: TSchema) {
	const compiled = Compile(node)
	dropCompiledSource(compiled)

	return (v: unknown) => compiled.Check(v)
}

const makeSanitize =
	(schema: TSchema, escape: (value: string) => string) =>
	(value: unknown, wire?: unknown) =>
		sanitizeValue([[schema, {}]], value, escape, wire)

const makeTypeboxClean =
	(schema: TSchema, sanitize?: (value: unknown, wire?: unknown) => unknown) =>
	(value: unknown, encodeContext = {}) => {
		const cleaned = Clean(encodeContext, schema, value)
		return sanitize ? sanitize(cleaned, value) : cleaned
	}

const makeCloneClean =
	(typeboxClean: (value: unknown, encodeContext?: {}) => unknown) =>
	(v: unknown) =>
		typeboxClean(structuredClone(v))

function makeFrozenMirror(
	m: any,
	schema: TSchema,
	sanitize: ValidatorOptions['sanitize']
) {
	let clean: ((value: unknown) => unknown) | undefined

	return (value: unknown) => {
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
}

function makeFrozenCodecMirror(
	frozenMirror: any,
	schema: TSchema,
	sanitize: ValidatorOptions['sanitize'],
	dir: 'decode' | 'encode',
	fallback: (value: unknown) => unknown
) {
	let run: ((value: unknown) => unknown) | undefined

	return (value: unknown) => {
		if (run === undefined)
			try {
				run = reconstruct().instantiateFrozenDecodeMirror(
					frozenMirror,
					schema,
					sanitize,
					dir
				)
			} catch {
				run = fallback
			}

		return run(value)
	}
}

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
	#sanitize?: (value: unknown, wire?: unknown) => unknown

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
		const escape = isArray(sanitize)
			? (value: string) => sanitize.reduce((v, fn) => fn(v), value)
			: sanitize

		const merge = (s: T) =>
			mergeSchemas([s, ...options!.schemas!.map(ownSchema)]) as T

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
		const hasFrozenCheck = !!(frozen?.c || frozen?.cm)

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
						source = getPrototypeOf(source)
					)
						for (const key of ownNames(source))
							if (key !== '$id' && !hasOwn(value, key))
								defineProperty(
									value,
									key,
									getOwnPropertyDescriptor(source, key)!
								)

					out[modelName] = value as TSchema
				}

				moduleCache.set(options.models, (modelModule = module(out)))
			}
			schema = modelModule(name) as T
			if (isIntersectable) schema = merge(schema)
		} else if (options?.models && !isStr(name)) {
			const models =
				!hasFrozenCheck || frozen!.r === 1
					? collectReachableModels(
							schema,
							options.models as Record<string, TSchema>
						)
					: {}
			schemaHasRef = !isEmpty(models)
			if (schemaHasRef) {
				const inline = freeName('inline@', models)
				models[inline] = schema as TSchema
				schema = module(models)(inline) as T
			}
		}

		if (!hasFrozenCheck || frozen!.r === 1) {
			const models = ownModels(schema, 'own@')
			if (models) {
				schemaHasRef = true
				schema = module(models)('own@') as T
			}
		}

		const isFrozen = hasFrozenCheck && norm !== 'typebox'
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
		const isResp = !!slot?.startsWith('r')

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

				// interpreted, TypeBox checks every member at every level
				if (isRecursiveUnion(this.schema))
					this.#hits = LAZY_JIT_THRESHOLD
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
					? (freeze(def.pod) as Record<string, unknown>)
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

		if (escape && norm !== false)
			this.#sanitize = makeSanitize(this.schema as TSchema, escape)

		const typeboxClean = makeTypeboxClean(
			this.schema as TSchema,
			this.#sanitize
		)

		const useMirror = norm !== false && norm !== 'typebox'
		const mirrorUnsafe =
			norm !== false && needsTypeboxClean(this.schema, sanitize, isResp)

		const cloneClean = makeCloneClean(typeboxClean)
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
				norm === false
					? undefined
					: mirrorUnsafe
						? typeboxClean
						: both.clean
		} else {
			if (isFrozen)
				this.reconstructedCheck = frozen!.c!(
					frozen!.e
						? reconstruct().collectExternals(this.schema)
						: EMPTY_EXTERNALS
				)

			const wantMirror = useMirror && !mirrorUnsafe && !frozen?.m
			const createMirror = wantMirror ? getExactMirror() : undefined

			if (wantMirror && !createMirror) {
				// A named implementation or sanitize is a hard requirement,
				// `normalize: true` only asks for normalization
				if (norm === 'exactMirror' || sanitize)
					throw exactMirrorRequired()

				if (norm === true && !warnedMissingMirror) {
					warnedMissingMirror = true

					console.warn(
						"exact-mirror is unavailable, using TypeBox clean. Install exact-mirror, use AOT, or set normalize: 'typebox'."
					)
				}
			}

			try {
				if (norm === false) this.Clean = undefined
				else if (norm === 'typebox' || mirrorUnsafe)
					this.Clean = typeboxClean
				else if (aot && slot && frozen?.m) {
					this.Clean = makeFrozenMirror(
						frozen.m,
						schema as TSchema,
						sanitize
					)
				} else {
					if (aot && slot && capturing && captureImpl)
						captureImpl.captureMirror(schema, aot, slot, sanitize)

					if (!createMirror) this.Clean = typeboxClean
					else if (sanitize || capturing)
						this.Clean = createMirror(schema, {
							Compile: cachedMirrorCompile,
							sanitize
						}) as (value: unknown) => unknown
					else {
						resolveMirror = TypeBoxValidator.#makeLazyMirror(
							this,
							schema as TSchema,
							createMirror,
							sanitize,
							typeboxClean,
							cloneClean
						)
						this.Clean =
							TypeBoxValidator.#callResolver(resolveMirror)
					}
				}
			} catch (error) {
				// `sanitize` requires exact-mirror, like `exactMirrorRequired` above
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
				? TypeBoxValidator.#makeLazyStripClean(
						resolveMirror,
						typeboxClean,
						cloneClean
					)
				: this.Clean === typeboxClean
					? cloneClean
					: this.Clean

		if (
			this.hasCodec &&
			!mirrorUnsafe &&
			!this.#isForm &&
			!this.#noValidate &&
			useMirror
		) {
			const dir = isResp ? 'encode' : 'decode'
			const frozenMirror = isResp ? frozen?.em : frozen?.dm
			const codecFallback = TypeBoxValidator.#makeCodecFallback(
				this,
				isResp
			)

			let mirror: ((value: unknown) => unknown) | undefined
			if (aot && slot && frozenMirror) {
				mirror = makeFrozenCodecMirror(
					frozenMirror,
					this.schema as TSchema,
					sanitize,
					dir,
					codecFallback
				)
			} else {
				if (aot && slot && capturing && captureImpl)
					captureImpl.captureCodecMirror(
						this.schema,
						aot,
						slot,
						sanitize,
						dir
					)

				const createMirror = getExactMirror()
				if (createMirror) {
					if (!isFrozen && !capturing && !sanitize)
						mirror = TypeBoxValidator.#makeLazyCodecMirror(
							this,
							this.schema as TSchema,
							createMirror,
							sanitize,
							dir,
							codecFallback
						)
					else
						try {
							mirror = createMirror(this.schema, {
								Compile: cachedMirrorCompile,
								sanitize,
								[dir]: true
							}) as (value: unknown) => unknown
						} catch {}
				}
			}

			if (isResp) this.#encodeMirror = mirror
			else this.#decodeMirror = mirror
		}

		if (!this.#noValidate && hasCustomError !== false)
			this.#findCustomError = buildFindCustomError(
				this.schema,
				frozen,
				compileCustomErrorCheck
			)

		if (aot && slot && capturing && captureImpl)
			captureImpl.captureBridgeFree(aot, slot, rawSchema)
	}

	static #makeLazyMirror(
		self: TypeBoxValidator<any>,
		schema: TSchema,
		createMirror: any,
		sanitize: ValidatorOptions['sanitize'],
		typeboxClean: (value: unknown, encodeContext?: {}) => unknown,
		cloneClean: (value: unknown) => unknown
	) {
		let fn: ((value: unknown) => unknown) | undefined
		return () => {
			if (!fn)
				try {
					fn = createMirror(schema, {
						Compile: cachedMirrorCompile,
						sanitize
					}) as (value: unknown) => unknown
					self.Clean = fn
					if (self.#stripClean) self.#stripClean = fn
				} catch (error) {
					warnMirrorFailure(schema, error)
					self.Clean = fn = typeboxClean
					if (self.#stripClean) self.#stripClean = cloneClean
				}

			return fn
		}
	}

	static #makeLazyCodecMirror(
		self: TypeBoxValidator<any>,
		schema: TSchema,
		createMirror: any,
		sanitize: ValidatorOptions['sanitize'],
		dir: 'decode' | 'encode',
		fallback: (value: unknown) => unknown
	) {
		let fn: ((value: unknown) => unknown) | undefined
		return (value: unknown) => {
			if (fn === undefined) {
				try {
					fn = createMirror(schema, {
						Compile: cachedMirrorCompile,
						sanitize,
						[dir]: true
					}) as (value: unknown) => unknown
				} catch {
					fn = fallback
				}
				if (dir === 'encode') self.#encodeMirror = fn
				else self.#decodeMirror = fn
			}

			return fn(value)
		}
	}

	static #callResolver(resolve: () => (value: unknown) => unknown) {
		return (v: unknown) => resolve()(v)
	}

	static #makeLazyStripClean(
		resolve: () => (value: unknown) => unknown,
		typeboxClean: (value: unknown, encodeContext?: {}) => unknown,
		cloneClean: (value: unknown) => unknown
	) {
		return (v: unknown) => {
			const fn = resolve()
			return fn === typeboxClean ? cloneClean(v) : fn(v)
		}
	}

	static #makeCodecFallback(self: TypeBoxValidator<any>, isResp: boolean) {
		return (value: unknown) => {
			if (!isResp) return self.#decode(value)

			const encoded = self.#encode(value)
			return self.Clean ? self.Clean(encoded) : encoded
		}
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
		errors: TLocalizedValidationError[],
		restart?: () => void
	) {
		if (this.#stripClean) {
			const stripped = stripRejected(this.#stripClean, value) as Static<T>

			if (stripped !== undefined) {
				restart?.()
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

			const encodeContext = nullObject() as {}
			let out = this.#encode(value, encodeContext) as Static<T>
			const errors = this.#noValidate
				? undefined
				: this.#validate(out, false)
			if (errors) out = this.#strip(out, type, errors)

			return (this.Clean ? this.Clean(out, encodeContext) : out) as any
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

		const error = new ValidationError(
			type,
			value,
			() => this.Errors(value),
			this.schema
		)
		// what a codec threw is lost to an error hook otherwise
		defineProperty(error, 'cause', { value: e })

		throw error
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

		if (value === undefined || (value === null && defaults.appliesToNull)) {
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

	// EncodeUnsafe writes to its value, the handler's own object
	#encode(value: unknown, encodeContext = nullObject() as {}) {
		return EncodeUnsafe(encodeContext, this.schema, Clone(value))
	}

	// cleaned before, a decoded value has another shape than the schema
	#decode(value: unknown) {
		const cleaned = this.Clean ? Clean(this.schema, value) : value
		const decoded = (DecodeUnsafe as Function)(
			nullObject(),
			this.schema,
			this.#sanitize ? Clone(cleaned) : cleaned,
			value
		)

		return this.#sanitize ? this.#sanitize(decoded, value) : decoded
	}

	#decodeAndClean(value: Static<T>, type?: string): Static<T> {
		if (this.hasCodec)
			try {
				return (
					this.#decodeMirror
						? this.#decodeMirror(value)
						: this.#decode(value)
				) as Static<T>
			} catch (e) {
				this.#rethrow(e, value, type)
			}

		return this.Clean && !this.#cleanRedundant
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
				const input = value
				value = await checkFileTypes(type, this.schema, (restart) => {
					const errors = this.#validate(input)
					if (!errors) return input

					return this.#strip(input, type, errors, restart)
				})
			}

			return this.#decodeAndClean(value, type)
		} finally {
			if (marked !== undefined) this.#unmarkForm(markedValue, marked)
		}
	}

	FromSync(value: Static<T>, type?: string): Static<T> {
		if (
			this.reconstructedCheck &&
			!this.hasDefault &&
			!this.#hasOptional &&
			!this.#isForm &&
			!this.#noValidate &&
			!this.#refinements &&
			this.Check === TypeBoxValidator.prototype.Check
		) {
			if (!this.reconstructedCheck(value))
				value = this.#strip(value, type, [])
			if (this.hasCodec) {
				try {
					return (
						this.#decodeMirror
							? this.#decodeMirror(value)
							: this.#decode(value)
					) as Static<T>
				} catch (e) {
					this.#rethrow(e, value, type)
				}
			}
			return this.Clean && !this.#cleanRedundant
				? (this.Clean(value) as Static<T>)
				: value
		}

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
