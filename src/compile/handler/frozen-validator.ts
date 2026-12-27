// ! This module must be typebox free
import { hasClosedObject, stripRejected } from '../../type/validator/clean-safe'
import { StandardValidator, type ValidatorOptions } from '../../validator'
import { ValidationError } from '../../error'
import { EmptyObject, frozenRootOf } from '../../utils'
import { ELYSIA_TYPES } from '../../type/constants'
import { escapePointerSegment, isPureRefinement } from '../../type/shared'

import {
	Compiled,
	getReplay,
	reconstruct,
	type CapturedValidator,
	type FrozenValidator,
	type ValidatorSlot
} from '../aot'

import type { AnyLocalHook, HTTPMethod } from '../../types'
import type { AnyElysia } from '../../base'
import type { buildFindCustomError } from '../../type/validator/custom-error'

function mirrorUnionsAligned(
	// `u` may be the runtime factory table (`FrozenCheckFactory[][]`) or the
	// captured source table (`{identifier, code}[][]`), only the dims matter
	u: readonly (readonly unknown[])[] | undefined,
	schema: unknown
) {
	if (!u) return true

	const branches = reconstruct().collectMirrorUnions(schema)
	if (branches.length !== u.length) return false

	for (let ui = 0; ui < u.length; ui++)
		if (branches[ui]!.length !== u[ui]!.length) return false

	return true
}

function isBridgeFreeComplete(
	f: FrozenValidator,
	schema: unknown,
	raw: unknown
) {
	// a custom error without its frozen check needs TypeBox's `Compile`
	if (!f.cm || f.ce?.some((entry) => !entry)) return false

	if (
		f.k === 1 &&
		!!f.dm && // the baked decode transformation
		!f.em &&
		!(f.d === 1 && f.ps !== 1) &&
		(f.ic?.length ?? 0) ===
			reconstruct().collectStringCodecNodes(schema).length &&
		mirrorUnionsAligned(f.u, raw) &&
		mirrorUnionsAligned(f.dm.u, schema)
	)
		return true

	if (
		!mirrorUnionsAligned(f.u, raw) ||
		f.dm || // request codec mirror needs the schema
		f.em || // response codec mirror needs the schema
		f.k === 1 || // codec decode/encode is not baked here
		f.ic // inner string codecs drag TypeBox at import
	)
		return false

	// A default is fine only when it was preallocated (`ps`); otherwise `From`
	// would call the severed runtime `Default`.
	if (f.d === 1 && f.ps !== 1) return false

	return true
}

interface DefaultFastPath {
	value: unknown
	appliesToNull: boolean
	clone?: () => unknown
	merge?: (value: any) => any
}

interface CompactError {
	keyword: string
	schemaPath: string
	instancePath: string
	params: Record<string, unknown>
	message: string
}

const typeError = (
	schema: any,
	instancePath: string,
	schemaPath: string
): CompactError => ({
	keyword: 'type',
	schemaPath,
	instancePath,
	params: { type: schema.type },
	message: `must be ${schema.type}`
})

const constraint = (
	keyword: string,
	schema: any,
	instancePath: string,
	schemaPath: string
): CompactError => ({
	keyword,
	schemaPath,
	instancePath,
	params: { [keyword]: schema[keyword] },
	message: `must match ${keyword}`
})

const isObject = (value: unknown) => typeof value === 'object' && value !== null

const codePoints = (value: string) => {
	let count = 0
	for (const _ of value) count++

	return count
}

type Violated = (limit: any, value: any) => boolean | undefined

const onString =
	(check: Violated): Violated =>
	(limit, value) =>
		typeof value === 'string' && check(limit, value)

const onNumber =
	(check: Violated): Violated =>
	(limit, value) =>
		(typeof value === 'number' || typeof value === 'bigint') &&
		check(limit, value)

const onArray =
	(check: Violated): Violated =>
	(limit, value) =>
		Array.isArray(value) && check(limit, value)

const onRecord =
	(check: Violated): Violated =>
	(limit, value) =>
		isObject(value) &&
		!Array.isArray(value) &&
		check(limit, Object.keys(value).length)

// true = violated, undefined = undecided (needs a deep equal). A keyword only
// constrains its own type. Lengths are code points, like TypeBox counts them.
// `format` is only here when the manifest froze a format check
export const violated: Record<string, Violated> = {
	const: (limit, value) =>
		isObject(limit) && isObject(value) ? undefined : value !== limit,
	enum: (limit, value) =>
		isObject(value) && limit.some(isObject)
			? undefined
			: !limit.includes(value),
	pattern: onString(
		(limit, value) =>
			!(limit instanceof RegExp ? limit : new RegExp(limit, 'u')).test(
				value
			)
	),
	format: onString(
		(limit, value) => Compiled.format?.(limit, value) === false
	),
	// a code point is 1 or 2 units: count only when that can change the answer
	minLength: onString(
		(limit, value) =>
			value.length < limit ||
			(value.length < limit * 2 && codePoints(value) < limit)
	),
	maxLength: onString(
		(limit, value) =>
			value.length > limit * 2 ||
			(value.length > limit && codePoints(value) > limit)
	),
	minimum: onNumber((limit, value) => value < limit),
	maximum: onNumber((limit, value) => value > limit),
	exclusiveMinimum: onNumber((limit, value) => value <= limit),
	exclusiveMaximum: onNumber((limit, value) => value >= limit),
	minItems: onArray((limit, value) => value.length < limit),
	maxItems: onArray((limit, value) => value.length > limit),
	minProperties: onRecord((limit, count) => count < limit),
	maxProperties: onRecord((limit, count) => count > limit)
}

// the rest of what TypeBox checks: a node holding one its walker branch did
// not handle is undecided
export const STRUCTURAL = [
	'type',
	'properties',
	'required',
	'patternProperties',
	'additionalProperties',
	'items',
	'additionalItems',
	'anyOf',
	'allOf',
	'~guard',
	'multipleOf',
	'uniqueItems',
	'not',
	'oneOf',
	'if',
	'contains',
	'minContains',
	'maxContains',
	'prefixItems',
	'propertyNames',
	'dependencies',
	'dependentRequired',
	'dependentSchemas',
	'unevaluatedItems',
	'unevaluatedProperties',
	'$ref',
	'$recursiveRef',
	'$dynamicRef'
]

const OBJECT_KEYWORDS = [
	'type',
	'properties',
	'required',
	'patternProperties',
	'additionalProperties'
]

const SCALARS = ['string', 'boolean', 'undefined', 'null', 'number', 'integer']

function constraintError(
	schema: any,
	value: unknown,
	instancePath: string,
	schemaPath: string,
	undecided: CompactError[],
	handled: string[]
): CompactError | undefined {
	for (const keyword in violated) {
		if (!(keyword in schema)) continue

		const failed = violated[keyword]!(schema[keyword], value)
		if (failed) return constraint(keyword, schema, instancePath, schemaPath)
		if (failed === undefined)
			return void undecided.push(
				constraint(keyword, schema, instancePath, schemaPath)
			)
	}

	const refine: any[] | undefined = schema['~refine']
	// Elysia's own refinements may run again, a user's may not
	if (refine?.every(isPureRefinement)) {
		if (!refine.every((refinement) => refinement.check(value)))
			return constraint('~refine', schema, instancePath, schemaPath)
	} else if (refine)
		return void undecided.push(
			constraint('~refine', schema, instancePath, schemaPath)
		)

	for (const keyword of STRUCTURAL) {
		// the value that allows everything
		const inert = keyword !== 'uniqueItems'
		if (
			schema[keyword] !== undefined &&
			schema[keyword] !== inert &&
			!handled.includes(keyword)
		)
			return void undecided.push(
				constraint(keyword, schema, instancePath, schemaPath)
			)
	}
}

/**
 * Best-effort, TypeBox-free structural error walker for the bridge-free covered
 * subset (open objects / scalars / arrays / nesting = no unions, codecs,
 * or custom errors)
 **/
function walkCompactError(
	schema: any,
	value: unknown,
	instancePath: string,
	schemaPath: string,
	undecided: CompactError[]
): CompactError | undefined {
	if (!schema || typeof schema !== 'object') return

	const elyTyp = schema['~elyTyp']
	if (
		schema.anyOf &&
		(elyTyp === ELYSIA_TYPES.ObjectString ||
			elyTyp === ELYSIA_TYPES.ArrayString)
	) {
		let decoded = value

		if (typeof value === 'string')
			try {
				decoded = JSON.parse(value)
			} catch {
				return constraint('anyOf', schema, instancePath, schemaPath)
			}
		else if (value === undefined) return

		return walkCompactError(
			schema.anyOf[0],
			decoded,
			instancePath,
			`${schemaPath}/anyOf/0`,
			undecided
		)
	}

	const type = schema.type

	if (type === 'object') {
		if (typeof value !== 'object' || value === null || Array.isArray(value))
			return typeError(schema, instancePath, schemaPath)

		const required: string[] | undefined = schema.required
		if (Array.isArray(required)) {
			// every missing key lands in one error, like TypeBox reports it
			let missing: string[] | undefined

			for (const key of required)
				if (!(key in value)) (missing ??= []).push(key)

			if (missing)
				return {
					keyword: 'required',
					schemaPath,
					instancePath,
					params: { requiredProperties: missing },
					message: `must have required properties ${missing.join(', ')}`
				}
		}

		const properties = schema.properties
		if (properties)
			for (const key in properties) {
				if (
					!(key in value) ||
					((value as any)[key] === undefined &&
						!required?.includes(key))
				)
					continue
				const child = walkCompactError(
					properties[key],
					(value as any)[key],
					`${instancePath}/${escapePointerSegment(key)}`,
					`${schemaPath}/properties/${escapePointerSegment(key)}`,
					undecided
				)
				if (child) return child
			}

		const additional = schema.additionalProperties
		if (additional === false || isObject(additional)) {
			const patterns = Object.keys(schema.patternProperties ?? {}).map(
				(pattern) => new RegExp(pattern, 'u')
			)
			for (const key of Object.keys(value)) {
				if (properties && Object.hasOwn(properties, key)) continue
				if (patterns.some((pattern) => pattern.test(key))) continue
				if (!additional)
					return constraint(
						'additionalProperties',
						schema,
						instancePath,
						schemaPath
					)

				const child = walkCompactError(
					additional,
					(value as any)[key],
					`${instancePath}/${escapePointerSegment(key)}`,
					`${schemaPath}/additionalProperties`,
					undecided
				)
				if (child) return child
			}
		}

		for (const pattern in schema.patternProperties) {
			const matcher = new RegExp(pattern, 'u')
			for (const key of Object.keys(value as object)) {
				if (!matcher.test(key)) continue
				const child = walkCompactError(
					schema.patternProperties[pattern],
					(value as any)[key],
					`${instancePath}/${escapePointerSegment(key)}`,
					`${schemaPath}/patternProperties/${escapePointerSegment(pattern)}`,
					undecided
				)
				if (child) return child
			}
		}

		return constraintError(
			schema,
			value,
			instancePath,
			schemaPath,
			undecided,
			OBJECT_KEYWORDS
		)
	}

	if (type === 'array') {
		if (!Array.isArray(value))
			return typeError(schema, instancePath, schemaPath)

		const items = schema.items
		const tuple = Array.isArray(items)
		// `items` starts after `prefixItems`
		if (items && !schema.prefixItems)
			for (let i = 0; i < value.length; i++) {
				const extra = tuple && i >= items.length
				if (extra && schema.additionalItems === false)
					return constraint(
						'additionalItems',
						schema,
						`${instancePath}/${i}`,
						schemaPath
					)

				const child = walkCompactError(
					extra ? schema.additionalItems : tuple ? items[i] : items,
					value[i],
					`${instancePath}/${i}`,
					extra
						? `${schemaPath}/additionalItems`
						: `${schemaPath}/items${tuple ? `/${i}` : ''}`,
					undecided
				)
				if (child) return child
			}

		return constraintError(
			schema,
			value,
			instancePath,
			schemaPath,
			undecided,
			tuple ? ['type', 'items', 'additionalItems'] : ['type', 'items']
		)
	}

	if (schema.anyOf) {
		let first: CompactError | undefined
		for (let i = 0; i < schema.anyOf.length; i++) {
			const open: CompactError[] = []
			const error = walkCompactError(
				schema.anyOf[i],
				value,
				instancePath,
				`${schemaPath}/anyOf/${i}`,
				open
			)
			if (!error) {
				if (!open.length)
					return constraintError(
						schema,
						value,
						instancePath,
						schemaPath,
						undecided,
						['anyOf']
					)

				// a branch that may fit leaves the whole union undecided
				return void undecided.push(
					constraint('anyOf', schema, instancePath, schemaPath)
				)
			}
			first ??= error
		}

		return first
	}

	if (schema.allOf)
		for (let i = 0; i < schema.allOf.length; i++) {
			const member = walkCompactError(
				schema.allOf[i],
				value,
				instancePath,
				`${schemaPath}/allOf/${i}`,
				undecided
			)
			if (member) return member
		}

	const matches =
		type === 'string' || type === 'boolean' || type === 'undefined'
			? typeof value === type
			: type === 'number'
				? Number.isFinite(value)
				: type === 'integer'
					? Number.isInteger(value)
					: type !== 'null' || value === null

	if (!matches) return typeError(schema, instancePath, schemaPath)

	return constraintError(
		schema,
		value,
		instancePath,
		schemaPath,
		undecided,
		SCALARS.includes(type) ? ['type', 'allOf'] : ['allOf']
	)
}

export function isCompactWalkable(schema: any, lookThrough = true): boolean {
	if (!schema || typeof schema !== 'object') return false

	const elyTyp = schema['~elyTyp']
	if (
		lookThrough &&
		schema.anyOf &&
		(elyTyp === ELYSIA_TYPES.ObjectString ||
			elyTyp === ELYSIA_TYPES.ArrayString)
	)
		return isCompactWalkable(schema.anyOf[0])

	if (schema.anyOf || schema.oneOf || schema.allOf) return false

	const type = schema.type

	if (type === 'object') {
		const properties = schema.properties
		if (properties)
			for (const key in properties)
				if (!isCompactWalkable(properties[key], lookThrough))
					return false

		return true
	}

	if (type === 'array') return isCompactWalkable(schema.items, lookThrough)

	return (
		type === 'string' ||
		type === 'number' ||
		type === 'integer' ||
		type === 'boolean' ||
		type === 'null'
	)
}

class FrozenSlotValidator {
	isAsync: boolean
	hasCodec = false

	#check: (value: unknown) => boolean
	Clean?: (value: unknown) => unknown
	#decode?: (value: unknown) => unknown
	#findCustomError?: ReturnType<typeof buildFindCustomError>
	schema: unknown

	#defaultFastPath?: DefaultFastPath

	#hasOptional: boolean
	#noValidate: boolean
	#rejected: boolean

	constructor(
		frozen: FrozenValidator,
		// coerced slot schema from `buildFrozenRouteValidator`
		schema: unknown,
		raw: unknown,
		normalize: boolean | 'exactMirror' | 'typebox' | undefined,
		sanitize: ValidatorOptions['sanitize']
	) {
		this.schema = schema
		this.hasCodec = frozen.k === 1
		this.isAsync = frozen.a === 1

		if (frozen.ic) reconstruct().reconstructInnerCodecs(frozen.ic, schema)

		const both = reconstruct().instantiateFrozenBoth(
			frozen,
			schema,
			raw,
			sanitize
		)
		this.#check = both.check!

		if (normalize !== false) {
			this.Clean = both.clean

			if (frozen.k === 1 && frozen.dm)
				this.#decode = reconstruct().instantiateFrozenDecodeMirror(
					frozen.dm,
					schema,
					sanitize
				)
		}

		// as TypeBoxValidator: t.MaybeEmpty is optional as a property only
		this.#hasOptional =
			!!(schema as any)?.['~optional'] &&
			(schema as any)['~elyTyp'] !== ELYSIA_TYPES.MaybeEmpty
		this.#noValidate =
			(schema as any)?.['~elyTyp'] === ELYSIA_TYPES.NoValidate
		this.#rejected = !!this.Clean && hasClosedObject(schema)

		if (frozen.ce && !this.#noValidate)
			this.#findCustomError = getReplay()!.buildFindCustomError!(
				schema,
				frozen
			)

		if (frozen.ps === 1)
			this.#defaultFastPath = {
				value: frozen.pd,
				appliesToNull: frozen.pn === 1,
				clone: frozen.dc,
				merge: frozen.pm
			}
	}

	Check(value: unknown): boolean {
		return this.#check(value)
	}

	Errors(value: unknown): unknown[] {
		const undecided: CompactError[] = []
		const hit = walkCompactError(this.schema, value, '', '#', undecided)
		if (hit) return [hit]

		// a wrong pointer is worse than a vague one
		if (undecided.length === 1) return undecided

		return [
			{
				keyword: 'type',
				schemaPath: '#',
				instancePath: '',
				params: {},
				message: `must match ${(this.schema as any)?.['~kind'] ?? 'schema'}`
			}
		]
	}

	#error(value: unknown, type?: string): ValidationError {
		return new ValidationError(
			type,
			value,
			() => this.Errors(value),
			this.schema,
			this.#findCustomError
		)
	}

	#cloneSharedDefault() {
		const defaults = this.#defaultFastPath!
		const value = defaults.value
		if (value === null || typeof value !== 'object') return value

		return defaults.clone ? defaults.clone() : structuredClone(value)
	}

	From(value: unknown, type?: string): unknown {
		const defaults = this.#defaultFastPath
		if (defaults) {
			if (
				value === undefined ||
				(value === null && defaults.appliesToNull)
			)
				value = this.#cloneSharedDefault()
			else if (
				value !== null &&
				typeof value === 'object' &&
				defaults.merge !== undefined
			)
				value = defaults.merge(value)
		}

		if (this.#hasOptional) {
			const schema = this.schema as any

			if (value === undefined || value === null)
				return schema['~kind'] === 'Object' ? new EmptyObject() : value

			if (
				schema['~kind'] === 'Object' &&
				typeof value === 'object' &&
				!Array.isArray(value) &&
				Object.keys(value as object).length === 0
			)
				return new EmptyObject()
		}

		return this.isAsync
			? getReplay()!.checkFileTypes!(type, this.schema, (restart) =>
					this.#checked(value, type, restart)
				).then((value) => this.#decodeAndClean(value))
			: this.#decodeAndClean(this.#checked(value, type))
	}

	#decodeAndClean(value: unknown) {
		if (this.#decode) return this.#decode(value)

		return this.Clean ? this.Clean(value) : value
	}

	EncodeFrom(value: unknown, type?: string): unknown {
		value = this.#checked(value, type)

		return this.Clean ? this.Clean(value) : value
	}

	#checked(value: unknown, type?: string, restart?: () => void) {
		if (this.#noValidate || this.#check(value)) return value

		if (this.#rejected) {
			const stripped = stripRejected(this.Clean!, value)

			if (stripped !== undefined) {
				restart?.()
				if (this.#check(stripped)) return stripped

				value = stripped
			}
		}

		throw this.#error(value, type)
	}
}

interface FrozenRouteValidatorShape {
	body?: FrozenSlotValidator
	headers?: FrozenSlotValidator
	query?: FrozenSlotValidator
	params?: FrozenSlotValidator
	cookie?: FrozenSlotValidator
	response?: Map<number, FrozenSlotValidator>
}

export const REQUEST_SLOTS = [
	'body',
	'headers',
	'query',
	'params',
	'cookie'
] as const

// A Standard Schema can be a callable object (ArkType types are functions
// carrying `~standard`), so functions must pass the same duck-typed check
export const isStandardSchema = (schema: unknown) =>
	schema != null &&
	(typeof schema === 'object' || typeof schema === 'function') &&
	'~standard' in schema

export function mergeSchemasAllStandard(
	schemas: Array<Record<string, unknown>> | undefined
) {
	if (!schemas || schemas.length === 0) return true

	for (const entry of schemas)
		for (const key in entry) {
			const value = entry[key]
			if (value && !isStandardSchema(value)) return false
		}

	return true
}

export function resolveModelRef(schema: unknown, root: AnyElysia): unknown {
	if (typeof schema !== 'string') return schema

	const models = frozenRootOf(root)['~ext']?.models as
		| Record<string, unknown>
		| undefined
	if (models && schema in models) return models[schema]

	return undefined
}

export function buildFrozenRouteValidator(
	hook: AnyLocalHook,
	root: AnyElysia,
	method: HTTPMethod,
	path: string
): FrozenRouteValidatorShape | undefined {
	const frozenRoot = frozenRootOf(root)
	if (frozenRoot['~config']?.normalize === 'typebox') return undefined
	if (hook?.schemas) return undefined

	const normalize = frozenRoot['~config']?.normalize
	const sanitize = frozenRoot['~config']?.sanitize
	const out: FrozenRouteValidatorShape = {}

	for (const slot of REQUEST_SLOTS) {
		const raw = hook?.[slot]
		if (!raw) continue

		const schema = resolveModelRef(raw, root)
		if (!schema) return undefined

		if (isStandardSchema(schema)) {
			out[slot] = new StandardValidator(schema as any) as any

			continue
		}

		const frozen = Compiled.getValidator(
			method,
			path,
			slot,
			root['~programId']
		)
		if (!frozen) return undefined

		let coerced = schema
		if (frozen.cp) {
			const rebuild = Compiled.getPlanRebuilder(root['~programId'])
			if (!rebuild) return undefined
			coerced = rebuild(schema, frozen.cp)
		}

		if (!isBridgeFreeComplete(frozen, coerced, schema)) return undefined

		out[slot] = new FrozenSlotValidator(
			frozen,
			coerced,
			schema,
			normalize,
			sanitize
		)
	}

	const response = hook?.response
	if (response) {
		const resolved = resolveModelRef(response, root)
		if (!resolved) return undefined

		const statuses = isResponseMap(resolved) ? resolved : { 200: resolved }

		const responseOut = new Map<number, FrozenSlotValidator>()

		for (const status in statuses) {
			const raw = (statuses as Record<string, unknown>)[status]
			if (!raw) continue

			const schema = resolveModelRef(raw, root)
			if (!schema) return undefined

			if (isStandardSchema(schema)) {
				responseOut.set(
					+status,
					new StandardValidator(schema as any) as any
				)

				continue
			}

			const frozen = Compiled.getValidator(
				method,
				path,
				`response:${status}` as ValidatorSlot,
				root['~programId']
			)
			// response slots never capture `cp`: raw IS the coerced schema
			if (!frozen || !isBridgeFreeComplete(frozen, schema, schema))
				return undefined

			responseOut.set(
				+status,
				new FrozenSlotValidator(
					frozen,
					schema,
					schema,
					normalize,
					sanitize
				)
			)
		}

		out.response = responseOut
	}

	return out
}

export const isResponseMap = (
	schema: unknown
): schema is Record<string, unknown> =>
	schema !== null &&
	typeof schema === 'object' &&
	!('~kind' in schema || '~elyAcl' in schema || '~standard' in schema)

// truthy `cm` stand-in: the adapter below only feeds the acceptance gate,
// which reads `cm` for presence and never instantiates it
const capturedBothMarker = (() => ({})) as unknown as NonNullable<
	FrozenValidator['cm']
>

export function isCapturedBridgeFree(
	c: CapturedValidator,
	schema: unknown,
	coerced: unknown = schema
) {
	if (typeof schema === 'string') return false

	/**
	 * A captured `cm` entry is one that froze BOTH check and mirror
	 * `checkValue && mirror` at emit
	 *
	 * @see plugin/aot/source.ts `entryParts`
	 */
	if (!(c.checkValue && c.mirror)) return false

	return isBridgeFreeComplete(
		{
			cm: capturedBothMarker,
			e: c.external ? 1 : undefined,
			u: c.mirror.u as any,
			dm: c.decodeMirror as any,
			em: c.encodeMirror as any,
			k: c.hasCodec ? 1 : undefined,
			ce: c.customErrors?.length ? (c.customErrors as any) : undefined,
			ic: c.innerCodecs?.length ? (c.innerCodecs as any) : undefined,
			a: c.async ? 1 : undefined,
			d: c.hasDefault ? 1 : undefined,
			ps: c.precomputeSafe ? 1 : undefined
		},
		coerced,
		schema
	)
}
