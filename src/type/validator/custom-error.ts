// ! This module must be typebox free
import {
	reconstruct,
	EMPTY_EXTERNALS,
	type FrozenValidator
} from '../../compile/aot'
import { nullObject } from '../../utils'
import { escapePointerSegment } from '../shared'

type Segment = string | number | { items: any }

interface UnionInfo {
	node: any

	// path segments to the union value
	segments: Segment[]

	// which branch (index into anyOf/oneOf) this node lives under
	branchIndex: number
}

interface CustomErrorNode {
	// RFC 6901 JSON-pointer
	path: string

	node: any
	segments: Segment[]

	// the last segment is a required key of a plain object
	required?: boolean

	// nearest enclosing union
	union?: UnionInfo
}

function encodePointer(segments: Segment[]): string {
	let out = ''
	for (const s of segments)
		out +=
			'/' +
			(typeof s === 'object' ? '[]' : escapePointerSegment(String(s)))

	return out
}

export function collectCustomErrorNodes(
	schema: any,
	segments: Segment[],
	out: CustomErrorNode[],
	seen: WeakSet<object>,
	union?: UnionInfo,
	required?: boolean
) {
	if (!schema || typeof schema !== 'object') return out
	if (seen.has(schema)) return out

	seen.add(schema)

	if (schema.error !== undefined)
		out.push({
			path: encodePointer(segments),
			node: schema,
			segments,
			required,
			union
		})

	if (schema.properties) {
		// development reports a union branch's own missing key at the union
		const keys =
			union?.segments !== segments && Array.isArray(schema.required)
				? schema.required
				: undefined

		for (const k in schema.properties)
			collectCustomErrorNodes(
				schema.properties[k],
				[...segments, k],
				out,
				seen,
				union,
				keys?.includes(k)
			)
	}

	const items = schema.items
	if (Array.isArray(items)) {
		for (let i = 0; i < items.length; i++)
			collectCustomErrorNodes(
				items[i],
				[...segments, i],
				out,
				seen,
				union
			)
	} else if (items && typeof items === 'object')
		collectCustomErrorNodes(
			items,
			[...segments, { items }],
			out,
			seen,
			union
		)

	const branches = schema.anyOf ?? schema.oneOf
	if (Array.isArray(branches))
		for (let i = 0; i < branches.length; i++)
			collectCustomErrorNodes(branches[i], segments, out, seen, {
				node: schema,
				segments,
				branchIndex: i
			})

	seen.delete(schema)

	return out
}

/**
 * Every schema `buildFindCustomError` checks a value against. The order is the
 * capture/runtime contract: `ce[i]` is the check of schema `i`. Repeats stay:
 * which nodes are one object can differ between the build and the runtime
 */
export function customErrorSchemas(nodes: CustomErrorNode[]): any[] {
	const schemas: any[] = []

	for (const { node, segments, union } of nodes) {
		schemas.push(node)
		for (const s of segments)
			if (typeof s === 'object') schemas.push(s.items)
		if (union) schemas.push(union.node)
	}

	return schemas
}

const NO_LIT = Symbol()

const literalOf = (p: any) =>
	!p || typeof p !== 'object'
		? NO_LIT
		: 'const' in p
			? p.const
			: Array.isArray(p.enum) && p.enum.length === 1
				? p.enum[0]
				: NO_LIT

const findDiscriminators = (branches: any[]) => {
	// candidate keys present with a single-literal in every object branch
	const firstProps = branches[0]?.properties
	if (!firstProps) return null

	const candidates = new Set<string>()
	for (const k in firstProps)
		if (literalOf(firstProps[k]) !== NO_LIT) candidates.add(k)
	if (!candidates.size) return null

	for (let i = 1; i < branches.length; i++) {
		const props = branches[i]?.properties
		if (!props) return null
		for (const k of candidates)
			if (literalOf(props[k]) === NO_LIT) candidates.delete(k)
		if (!candidates.size) return null
	}

	const perBranch: Array<Record<string, unknown>> = branches.map(nullObject)
	let hasDisambiguating = false

	for (const key of candidates) {
		const seenValues = new Set<unknown>()
		for (let i = 0; i < branches.length; i++) {
			const v = literalOf(branches[i].properties[key])
			perBranch[i][key] = v
			seenValues.add(v)
		}

		// distinct across all branches → this key can disambiguate
		if (seenValues.size === branches.length) hasDisambiguating = true
	}

	return hasDisambiguating ? perBranch : null
}

export function buildFindCustomError(
	schema: unknown,
	frozen: FrozenValidator | undefined,
	// absent in a bundle without TypeBox, where every check is frozen
	compile?: (schema: any) => (value: unknown) => boolean
):
	| ((value: unknown) => { instancePath: string; error: unknown } | undefined)
	| undefined {
	const nodes = collectCustomErrorNodes(schema as any, [], [], new WeakSet())
	if (!nodes.length) return

	const checkCache = new WeakMap<object, (v: unknown) => boolean>()
	if (frozen?.ce)
		customErrorSchemas(nodes).forEach((node, i) => {
			const entry = frozen.ce![i]
			if (entry)
				checkCache.set(
					node,
					entry.c(
						entry.e
							? reconstruct().collectExternals(node)
							: EMPTY_EXTERNALS
					)
				)
		})

	const discriminatorCache = new WeakMap<
		object,
		Array<Record<string, unknown>> | null
	>()

	const compileOnce = (node: any): ((v: unknown) => boolean) | undefined => {
		let fn = checkCache.get(node)
		if (!fn && compile)
			try {
				checkCache.set(node, (fn = compile(node)))
			} catch {}
		return fn
	}

	let found: unknown

	const reach = (value: unknown, segments: Segment[]) => {
		let current: any = value
		for (let i = 0; i < segments.length; i++) {
			const s = segments[i]
			if (
				current === null ||
				typeof current !== 'object' ||
				// a property key needs a non-array object, the rest an array
				Array.isArray(current) === (typeof s === 'string')
			)
				return -1

			if (typeof s === 'object') {
				const check = compileOnce(s.items)
				const at = check
					? current.findIndex((x: unknown) => !check(x))
					: -1
				if (at < 0) return -1

				current = current[at]
			} else if (s in current) current = current[s]
			else return i === segments.length - 1 ? 0 : -1
		}

		found = current
		return 1
	}

	const checks: {
		segments: Segment[]
		required?: boolean
		check: (v: unknown) => boolean
		gate?: (root: unknown) => boolean
		path: string
		error: unknown
	}[] = []

	for (const { path, node, segments, required, union } of nodes) {
		const check = compileOnce(node)
		if (!check) continue

		let gate: ((root: unknown) => boolean) | undefined
		if (union) {
			let discriminators = discriminatorCache.get(union.node)
			if (discriminators === undefined)
				discriminatorCache.set(
					union.node,
					(discriminators = findDiscriminators(
						union.node.anyOf ?? union.node.oneOf ?? []
					))
				)

			if (!discriminators) gate = () => true
			else {
				const unionCheck = compileOnce(union.node)
				if (!unionCheck) continue

				const { segments: unionSegments, branchIndex } = union

				gate = (root) => {
					if (reach(root, unionSegments) < 1) return true

					const unionValue = found
					// union succeeds → no error to report
					if (
						unionCheck(unionValue) ||
						unionValue === null ||
						typeof unionValue !== 'object'
					)
						return true

					// value must match this branch's discriminators and
					// no other branch's, so selection is unambiguous.
					let matches = 0
					let selected = -1
					for (let i = 0; i < discriminators.length; i++) {
						const req = discriminators[i]
						let ok = true
						for (const k in req)
							if ((unionValue as any)[k] !== req[k]) {
								ok = false
								break
							}

						if (ok) {
							if (++matches > 1) break
							selected = i
						}
					}

					// gate=false means "run this check". Only when exactly one
					// branch matches and it is this one.
					return !(matches === 1 && selected === branchIndex)
				}
			}
		}

		checks.push({
			segments,
			required,
			check,
			gate,
			path,
			error: node.error
		})
	}

	if (!checks.length) return

	// deepest first; a stable sort keeps siblings in declaration order, the
	// order TypeBox reports them in
	checks.sort((a, b) => b.segments.length - a.segments.length)

	return (value) => {
		for (const c of checks) {
			if (c.gate && c.gate(value)) continue

			const at = reach(value, c.segments)
			if (at < 0 || (!at && !c.required)) continue

			// a missing required key fails even if its schema accepts undefined
			if (!at || !c.check(found))
				return { instancePath: c.path, error: c.error }
		}
	}
}
