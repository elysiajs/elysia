import '../../src/compile/aot-capture'
import { describe, it, expect, afterEach } from 'bun:test'

import { Elysia, t } from '../../src'
import { Validator } from '../../src/validator'
import { Compiled, type ProgramId } from '../../src/compile/aot'
import {
	beginValidatorCapture,
	endValidatorCapture,
	endHandlerCapture
} from '../../src/compile/aot-capture'
import { RouteValidator } from '../../src/validator/route'
import { buildFrozenRouteValidator } from '../../src/compile/handler/frozen-validator'

import { claimManifest, materialise } from './_manifest'

// Sealed and wired validators expose the same field-specific errors.

const METHOD = 'POST'
const PATH = '/x'

// this file asserts the per-slot warning text/dedup mechanics directly, so
// it opts into the verbose per-route detail output (see
// test/aot/compact-error-summary.test.ts for the default, non-verbose form)
function freeze(schema: any): { warns: string[] } {
	process.env.ELYSIA_AOT_BUILD = '1'
	process.env.ELYSIA_AOT_VERBOSE = '1'

	const warns: string[] = []
	const original = console.warn
	console.warn = (...args: unknown[]) => warns.push(args.join(' '))

	try {
		beginValidatorCapture()
		const app = new Elysia().post(
			PATH,
			{ body: schema },
			({ body }) => body
		)
		;(app as any).compile()
		const captured = endValidatorCapture()
		endHandlerCapture()

		Compiled.clear()
		Validator.clear()
		claimed = claimManifest({ validators: materialise(captured) })
	} finally {
		console.warn = original
		delete process.env.ELYSIA_AOT_BUILD
		delete process.env.ELYSIA_AOT_VERBOSE
	}

	return { warns }
}

// program claimed by the latest `freeze()`
let claimed: { ['~programId']: ProgramId }

const hook = (schema: any) => ({ body: schema })
const root = () => claimed as any

const wired = (schema: any) =>
	new RouteValidator(
		hook(schema) as any,
		{
			aot: { method: METHOD, path: PATH },
			app: claimed
		} as any
	)

const bridgeFree = (schema: any) =>
	buildFrozenRouteValidator(hook(schema) as any, root(), METHOD, PATH)

function validationError(validator: any, value: unknown): any {
	try {
		validator.From(structuredClone(value), 'body')
	} catch (error) {
		return error
	}
	throw new Error('expected the invalid value to be rejected')
}

afterEach(() => {
	delete process.env.ELYSIA_AOT_BUILD
	Compiled.clear()
	Validator.clear()
})

describe('sealed validation errors identify offending fields', () => {
	const cases: [string, any, unknown][] = [
		[
			'missing required property',
			t.Object({ name: t.String(), age: t.Number() }),
			{ age: 5 }
		],
		[
			'top-level property type mismatch',
			t.Object({ name: t.String(), age: t.Number() }),
			{ name: 'a', age: 'x' }
		],
		[
			'nested property type mismatch',
			t.Object({ user: t.Object({ name: t.String() }) }),
			{ user: { name: 5 } }
		],
		[
			'nested missing required property',
			t.Object({ user: t.Object({ name: t.String() }) }),
			{ user: {} }
		],
		[
			'array element type mismatch',
			t.Object({ xs: t.Array(t.Number()) }),
			{ xs: ['a'] }
		]
	]

	for (const [name, schema, input] of cases)
		it(name, () => {
			freeze(schema)

			const w = wired(schema)
			const f = bridgeFree(schema)
			expect(f, 'schema should be sealed bridge-free').toBeDefined()

			const wErr = validationError(w.body, input)
			const fErr = validationError(f!.body, input)

			expect(
				fErr.all.length,
				'sealed error list must not be empty'
			).toBeGreaterThan(0)
			expect(JSON.stringify(fErr.all)).toBe(JSON.stringify(wErr.all))
			expect(fErr.payload.property).toBe(wErr.payload.property)
		})

	it('reports the missing required property', () => {
		const schema = t.Object({ name: t.String(), age: t.Number() })
		freeze(schema)

		const fErr = validationError(bridgeFree(schema)!.body, { age: 5 })

		expect(fErr.all.length).toBeGreaterThan(0)
		expect(fErr.all[0].message).toBe('must have required properties name')
	})

	it('names the field that fails a RegExp pattern with flags', () => {
		const schema = t.Object({
			a: t.String({ pattern: /^x+$/i }),
			b: t.String({ pattern: /^x+$/i })
		})
		freeze(schema)

		const fErr = validationError(bridgeFree(schema)!.body, {
			a: 'XX',
			b: 'no'
		})

		expect(fErr.payload.property).toBe('/b')
	})

	// TypeBox >= 1.3.35 escapes keys in `instancePath` (RFC 6901), and the
	// readers decode it, so a raw '/' or '~' would name a different field
	it('escapes a property key holding pointer characters', () => {
		const scalar = t.Object({ 'a/b': t.Number(), 'a~b': t.Number() })
		const codec = t.Object({ 'a/b': t.Date() })

		for (const [schema, input, pointer, path] of [
			[scalar, { 'a/b': 'x', 'a~b': 1 }, '/a~1b', 'a/b'],
			[scalar, { 'a/b': 1, 'a~b': 'x' }, '/a~0b', 'a~b'],
			[codec, { 'a/b': 'garbage' }, '/a~1b', 'a/b']
		] as const) {
			freeze(schema)
			const fErr = validationError(bridgeFree(schema)!.body, input)

			expect(fErr.errors[0].instancePath).toBe(pointer)
			expect(fErr.errors[0].schemaPath).toStartWith(
				`#/properties${pointer}`
			)
			expect(fErr.payload.property).toBe(pointer)
			expect(fErr.all[0].path).toBe(path)
		}
	})
})

describe('sealed codec errors remain visible', () => {
	it('t.Date slot warns at build time and names the field best-effort', () => {
		const schema = t.Object({ when: t.Date() })
		const { warns } = freeze(schema)

		const aotWarns = warns.filter((w) => w.includes('[elysia-aot]'))
		expect(aotWarns.length).toBe(1)
		expect(aotWarns[0]).toContain('POST /x')
		expect(aotWarns[0]).toContain('body')
		expect(aotWarns[0]).toContain('best-effort')

		const fErr = validationError(bridgeFree(schema)!.body, {
			when: 'garbage'
		})

		expect(fErr.all.length).toBeGreaterThan(0)
		expect(fErr.payload.property).toBe('/when')
		expect(fErr.payload.property).not.toBe('root')
	})

	it('t.Numeric slot warns and rejects with a non-empty error', () => {
		const schema = t.Object({ n: t.Numeric() })
		const { warns } = freeze(schema)

		expect(warns.filter((w) => w.includes('[elysia-aot]')).length).toBe(1)

		const fErr = validationError(bridgeFree(schema)!.body, { n: 'abc' })
		expect(fErr.all.length).toBeGreaterThan(0)
		expect(fErr.payload.property).toBe('/n')
	})

	it('warns once per slot within a build', () => {
		process.env.ELYSIA_AOT_BUILD = '1'
		process.env.ELYSIA_AOT_VERBOSE = '1'

		const warns: string[] = []
		const original = console.warn
		console.warn = (...args: unknown[]) => warns.push(args.join(' '))

		try {
			beginValidatorCapture()
			const app = new Elysia().post(
				PATH,
				{ body: t.Object({ a: t.Date(), b: t.Numeric() }) },
				({ body }) => body
			)
			expect(() => (app as any).compile()).not.toThrow()
			endValidatorCapture()
			endHandlerCapture()
		} finally {
			console.warn = original
			delete process.env.ELYSIA_AOT_BUILD
			delete process.env.ELYSIA_AOT_VERBOSE
		}

		expect(warns.filter((w) => w.includes('[elysia-aot]')).length).toBe(1)
	})
})

describe('sealed structural schemas retain full error details', () => {
	it('plain object/scalar/array schema seals without any warning', () => {
		const { warns } = freeze(
			t.Object({
				name: t.String(),
				age: t.Number(),
				tags: t.Array(t.String())
			})
		)

		expect(warns.filter((w) => w.includes('[elysia-aot]')).length).toBe(0)
	})
})
