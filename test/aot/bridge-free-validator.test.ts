import '../../src/compile/aot-capture'
import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { Elysia, setFileTypeDetector, t } from '../../src'
import { Validator } from '../../src/validator'
import {
	Compiled,
	isBridgeNotInitialized,
	type ProgramId
} from '../../src/compile/aot'
import {
	beginValidatorCapture,
	endValidatorCapture,
	endHandlerCapture
} from '../../src/compile/aot-capture'
import { RouteValidator } from '../../src/validator/route'
import {
	STRUCTURAL,
	buildFrozenRouteValidator,
	isCapturedBridgeFree,
	violated
} from '../../src/compile/handler/frozen-validator'

import { claimManifest, materialise } from './_manifest'

/** Frozen validators must match wired validation without using TypeBox. */

const METHOD = 'POST'
const PATH = '/x'

function freeze(schema: any) {
	process.env.ELYSIA_AOT_BUILD = '1'
	beginValidatorCapture()

	const app = new Elysia().post(PATH, { body: schema }, ({ body }) => body)
	;(app as any).compile()

	const captured = endValidatorCapture()
	endHandlerCapture()
	delete process.env.ELYSIA_AOT_BUILD

	Compiled.clear()
	Validator.clear()
	claimed = claimManifest({ validators: materialise(captured) })

	const body = captured.find((c) => c.slot === 'body')

	return { app, body }
}

// program claimed by the latest `freeze()`/`freezeModelRef()`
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

interface Outcome {
	ok: boolean
	value?: unknown
	status?: number
}

const run = (validator: any, value: unknown): Outcome => {
	try {
		return { ok: true, value: validator.body.From(value, 'body') }
	} catch (error: any) {
		return { ok: false, status: error?.status ?? 500 }
	}
}

function assertParity(schema: any, inputs: unknown[]) {
	freeze(schema)

	const w = wired(schema)
	const f = bridgeFree(schema)

	expect(f, 'expected schema to be reconstructed bridge-free').toBeDefined()

	for (const input of inputs) {
		const wo = run(w, structuredClone(input))
		const fo = run(f, structuredClone(input))

		expect(fo.ok, `accept/reject parity for ${JSON.stringify(input)}`).toBe(
			wo.ok
		)

		if (wo.ok)
			expect(
				JSON.stringify(fo.value),
				`cleaned value parity for ${JSON.stringify(input)}`
			).toBe(JSON.stringify(wo.value))
		else
			expect(
				fo.status,
				`reject status parity for ${JSON.stringify(input)}`
			).toBe(wo.status)
	}
}

afterEach(() => {
	delete process.env.ELYSIA_AOT_BUILD
	Compiled.clear()
	Validator.clear()
})

describe('frozen validation without TypeBox', () => {
	it('matches wired validation for a coerced object', () => {
		assertParity(t.Object({ name: t.String(), age: t.Number() }), [
			{ name: 'a', age: 5 },
			{ name: 'a', age: 5, extra: 'stripped' },
			{ age: 5 },
			{ name: 'a', age: 'x' }
		])
	})

	it('applies defaults before validation', () => {
		assertParity(
			t.Object({ role: t.String({ default: 'user' }), n: t.Number() }),
			[{ n: 1 }, { role: 'admin', n: 2 }, { role: 5, n: 3 }]
		)
	})

	it('validates arrays of coerced numbers', () => {
		assertParity(t.Object({ xs: t.Array(t.Number()) }), [
			{ xs: [1, 2, 3] },
			{ xs: [] },
			{ xs: ['a'] }
		])
	})

	it('decodes date values', () => {
		assertParity(t.Object({ when: t.Date() }), [
			{ when: '2024-01-02T03:04:05.000Z' },
			{ when: '2024-01-02' },
			{ when: 1704164645000 },
			{ when: 'garbage' }
		])
	})

	it('decodes nested objects from string values', () => {
		assertParity(t.Object({ f: t.ObjectString({ a: t.Number() }) }), [
			{ f: '{"a":1}' },
			{ f: { a: 1 } },
			{ f: '{"a":"x"}' },
			{ f: '[1]' },
			{ f: 'not json' }
		])
	})

	it('preserves optional root behavior', () => {
		assertParity(t.Optional(t.Object({ a: t.String() })), [
			undefined,
			{},
			{ a: 'x' },
			{ a: 5 }
		])
	})

	it('validates nested objects', () => {
		assertParity(t.Object({ user: t.Object({ name: t.String() }) }), [
			{ user: { name: 'a' } },
			{ user: { name: 'a' }, junk: 1 },
			{ user: {} }
		])
	})
})

// normalize strips what a closed object rejects (elysiajs/elysia#2051), and
// this lane has no TypeBox to fall back on
describe('closed objects without TypeBox', () => {
	const closed = { additionalProperties: false } as const
	const schema = t.Object({
		user: t.Object({ name: t.String() }, closed),
		tags: t.Optional(t.Array(t.Object({ id: t.Number() }, closed)))
	})

	it('strips what a nested closed object rejects', () => {
		freeze(schema)
		const validator = bridgeFree(schema)

		expect(validator).toBeDefined()
		expect(
			run(validator, {
				user: { name: 'a', extra: 1 },
				tags: [{ id: 1, extra: 1 }]
			})
		).toEqual({
			ok: true,
			value: { user: { name: 'a' }, tags: [{ id: 1 }] }
		})
	})

	it('strips before decoding a codec member', () => {
		const dated = t.Object({
			when: t.Date(),
			user: t.Object({ name: t.String() }, closed)
		})

		freeze(dated)
		const validator = bridgeFree(dated)

		expect(validator).toBeDefined()

		const outcome = run(validator, {
			when: '2024-01-02T03:04:05.000Z',
			user: { name: 'a', extra: 1 }
		}) as any

		expect(outcome.ok).toBe(true)
		expect(outcome.value.when).toBeInstanceOf(Date)
		expect(outcome.value.user).toEqual({ name: 'a' })
	})

	it('matches wired validation for values it cannot strip', () => {
		assertParity(schema, [
			{ user: { name: 'a' } },
			{ user: { name: 'a', extra: 1 }, extra: 1 },
			{ user: { name: 1, extra: 1 } },
			{ user: 'abc' },
			{ user: { name: 'a', extra: 1 }, tags: 'abc' },
			{ user: { name: 'a', extra: 1 }, tags: { length: 100_000_000 } }
		])
	})
})

describe('schemas that require TypeBox', () => {
	it('seals codec containers and keeps their optional fields', () => {
		const schema = t.Object({
			m: t.ObjectString({ n: t.Numeric(), s: t.Optional(t.String()) })
		})
		const { body } = freeze(schema)
		expect(body?.decodeMirror).toBeDefined()
		expect(body?.bridgeFree).toBe(true)
		const sealed = bridgeFree(schema)
		expect(sealed?.body).toBeDefined()
		for (const validator of [sealed, wired(schema)]) {
			expect(run(validator, { m: '{"n":"42","s":"keep"}' })).toEqual({
				ok: true,
				value: { m: { n: 42, s: 'keep' } }
			})
			expect(run(validator, { m: '{"n":"42"}' })).toEqual({
				ok: true,
				value: { m: { n: 42 } }
			})
			expect(run(validator, { m: '{"n":"bad"}' })).toEqual({
				ok: false,
				status: 422
			})
		}
	})

	it('seals a nested inner codec', () => {
		const schema = t.Object({
			m: t.ObjectString({
				inner: t.ObjectString({ s: t.Optional(t.String()) })
			})
		})
		freeze(schema)
		const sealed = bridgeFree(schema)
		expect(sealed?.body).toBeDefined()
		for (const validator of [sealed, wired(schema)])
			expect(
				run(validator, { m: JSON.stringify({ inner: '{"s":"keep"}' }) })
			).toEqual({ ok: true, value: { m: { inner: { s: 'keep' } } } })
	})

	it('does not reconstruct t.Form', () => {
		const schema = t.Form({ a: t.String() })
		freeze(schema)
		expect(bridgeFree(schema)).toBeUndefined()
	})

	it('does not reconstruct a custom error whose check is not frozen', () => {
		const schema = t.Object({ x: t.String({ error: 'bad' }) })
		const { body } = freeze(schema)
		expect(body!.bridgeFree).toBe(true)

		body!.customErrors = [undefined]
		expect(isCapturedBridgeFree(body!, schema)).toBe(false)
	})
})

describe('unions, closed objects and refinements without TypeBox', () => {
	it('matches wired validation for a union member', () => {
		assertParity(t.Object({ v: t.Union([t.String(), t.Number()]) }), [
			{ v: 'a' },
			{ v: 1, extra: 1 },
			{ v: true },
			{}
		])
	})

	it('matches wired validation for a closed object with an optional key', () => {
		assertParity(
			t.Object(
				{ a: t.String(), b: t.Optional(t.Number()) },
				{ additionalProperties: false }
			),
			[{ a: 'a' }, { a: 'a', b: 1 }, { a: 'a', c: 1 }, { a: 'a', b: 'x' }]
		)
	})

	// a Promise is truthy: unguarded, the check would accept every value
	it('fails closed on a refinement that returns a Promise', () => {
		const promised = t.Refine(t.String(), (() =>
			Promise.resolve(false)) as any)

		for (const schema of [
			t.Object({ a: promised }),
			t.Object({ a: t.Union([t.Number(), promised]) })
		]) {
			assertParity(schema, [{ a: 'x' }])
			expect(run(bridgeFree(schema), { a: 'x' })).toEqual({
				ok: false,
				status: 500
			})
		}
	})
})

describe('custom errors without TypeBox', () => {
	const messageOf = (validator: any, value: unknown) => {
		try {
			validator.body.From(value, 'body')
		} catch (error: any) {
			return error.message
		}
	}

	const previous = process.env.NODE_ENV
	beforeEach(() => {
		// only production picks the error through the frozen checks
		process.env.NODE_ENV = 'production'
	})
	afterEach(() => {
		process.env.NODE_ENV = previous
	})

	const name = t.String({ minLength: 2, error: 'name' })
	const cases: [string, any, [unknown, string | undefined][]][] = [
		[
			'the failing field over an earlier one without an error',
			t.Object({ a: t.String(), b: t.Number({ error: 'b' }) }),
			[
				[{ a: 1, b: 'x' }, 'b'],
				[{ a: 'a', b: 1 }, undefined]
			]
		],
		[
			'an enclosing object when the failing field has none',
			t.Object({ o: t.Object({ x: t.Number() }, { error: 'parent' }) }),
			[[{ o: { x: 'a' } }, 'parent']]
		],
		[
			'an array item',
			t.Object({ list: t.Array(t.Object({ name }), { error: 'list' }) }),
			[
				[{ list: [{ name: 'ab' }, { name: 'a' }] }, 'name'],
				[{ list: 1 }, 'list']
			]
		],
		[
			'the selected branch of a union, not its sibling at the same path',
			t.Union([
				t.Object({ k: t.Literal('a'), v: t.Number({ error: 'num' }) }),
				t.Object({ k: t.Literal('b'), v: t.String({ error: 'str' }) })
			]),
			[
				[{ k: 'a', v: 'x' }, 'num'],
				[{ k: 'b', v: 1 }, 'str']
			]
		],
		[
			'one schema used by two fields',
			t.Object({ a: name, b: name, c: t.Number({ error: 'c' }) }),
			[
				[{ a: 'ab', b: 'a', c: 1 }, 'name'],
				[{ a: 'ab', b: 'ab', c: 'x' }, 'c']
			]
		],
		[
			'a coerced field whose error is a function',
			t.Object({ n: t.Integer({ minimum: 2, error: () => 'fn' }) }),
			[[{ n: 1 }, 'fn']]
		]
	]

	for (const [title, schema, inputs] of cases)
		it(`reports ${title}`, () => {
			freeze(schema)
			const sealed = bridgeFree(schema)
			expect(sealed).toBeDefined()

			for (const [input, message] of inputs)
				for (const validator of [sealed, wired(schema)])
					expect(messageOf(validator, structuredClone(input))).toBe(
						message
					)
		})
})

describe('error pointers without TypeBox', () => {
	const pointer = (validator: any, value: unknown) => {
		try {
			validator.body.From(value, 'body')
		} catch (error: any) {
			return (error.errors[0]?.instancePath ?? '') as string
		}
	}

	const undecided = t.Refine(t.String(), () => true)

	// an earlier field that passed must never take the blame
	const cases: [string, any, unknown, string][] = [
		[
			'an object const',
			t.Object({
				a: t.Object({ x: t.Number() }, { const: { x: 1 } }),
				b: t.Number()
			}),
			{ a: { x: 1 }, b: 'x' },
			'/b'
		],
		[
			'an object enum',
			t.Object({
				a: t.Object({ x: t.Number() }, { enum: [{ x: 1 }] }),
				b: t.Number()
			}),
			{ a: { x: 1 }, b: 'x' },
			'/b'
		],
		[
			'a string measured in code points',
			t.Object({ a: t.String({ maxLength: 2 }), b: t.Number() }),
			{ a: '👍👍', b: 'x' },
			'/b'
		],
		[
			'a string too short in code points',
			t.Object({ a: undecided, b: t.String({ minLength: 2 }) }),
			{ a: 'a', b: '👍' },
			'/b'
		],
		[
			'a bound the value has no type for',
			t.Object({ a: t.Any({ minimum: 5, minLength: 2 }), b: t.Number() }),
			{ a: null, b: 'x' },
			'/b'
		],
		[
			'too few properties',
			t.Object({ a: undecided, b: t.Object({}, { minProperties: 1 }) }),
			{ a: 'a', b: {} },
			'/b'
		],
		[
			'a schema for the other properties',
			t.Object({
				a: undecided,
				b: t.Object({}, { additionalProperties: t.Number() })
			}),
			{ a: 'a', b: { c: 'x' } },
			'/b/c'
		],
		[
			'an unknown key that is stripped',
			t.Object(
				{ a: t.Refine(t.String(), () => false) },
				{ additionalProperties: false }
			),
			{ a: 'a', c: 1 },
			'/a'
		],
		[
			'an inherited name among the other properties',
			t.Object({
				a: undecided,
				b: t.Object({}, { additionalProperties: t.Number() })
			}),
			{ a: 'a', b: { toString: 'x' } },
			'/b/toString'
		],
		[
			'a schema for the other items',
			t.Object({
				a: undecided,
				b: t.Tuple([t.Number()], { additionalItems: t.Number() })
			}),
			{ a: 'a', b: [1, 'x'] },
			'/b/1'
		],
		[
			'an optional key set to undefined',
			t.Object({ a: t.Optional(t.String()), b: t.Number() }),
			{ a: undefined, b: 'x' },
			'/b'
		]
	]

	// a keyword the walker cannot check beside an undecided field: naming `/a`
	// would blame a field that passed
	for (const [keyword, b, value] of [
		['dependencies', { dependencies: { x: ['y'] } }, { x: 1 }],
		['a list of types', { type: ['string', 'null'] }, 1],
		['type beside anyOf', { type: 'string', anyOf: [{}] }, 1],
		['prefixItems', { type: 'array', prefixItems: [{ type: 'null' }] }, [1]]
	] as const)
		it(`stays vague next to ${keyword}`, () => {
			const schema = t.Object({ a: undecided, b: t.Unsafe(b as any) })
			freeze(schema)

			expect(pointer(wired(schema), { a: 'a', b: value })).toStartWith(
				'/b'
			)
			expect(pointer(bridgeFree(schema), { a: 'a', b: value })).toBe('')
		})

	it('knows every keyword TypeBox checks', () => {
		const engine = join(
			dirname(Bun.resolveSync('typebox/schema', import.meta.dir)),
			'engine'
		)
		const keywords = readdirSync(engine)
			.filter((file) => /^[a-zA-Z]+\.mjs$/.test(file))
			.map((file) => file.slice(0, -4))
			.filter((name) => !['index', 'schema', 'boolean'].includes(name))
			.map((name) => (/ref$/i.test(name) ? `$${name}` : name))

		expect(keywords).toContain('minLength')
		for (const keyword of keywords)
			expect([...Object.keys(violated), ...STRUCTURAL]).toContain(keyword)
	})

	for (const [title, schema, input, expected] of cases)
		it(`names the failing field next to ${title}`, () => {
			freeze(schema)
			const sealed = bridgeFree(schema)
			expect(sealed).toBeDefined()

			for (const validator of [wired(schema), sealed])
				expect(pointer(validator, structuredClone(input))).toBe(
					expected
				)
		})

	it('keeps the 422 when a rejected value has no length', () => {
		const schema = t.Object({
			a: t.Null({ minLength: 1, not: t.Null() } as any)
		})
		freeze(schema)

		expect(run(bridgeFree(schema), { a: null })).toEqual({
			ok: false,
			status: 422
		})
		expect(pointer(bridgeFree(schema), { a: null })).toBe('/a')
	})
})

describe('file type detection without TypeBox', () => {
	const file = (byte: number, type = 'image/png') =>
		new File([new Uint8Array([byte])], 'f', { type })
	const real = 137

	const status = async (validator: any, value: unknown) => {
		try {
			await validator.body.From(value, 'body')
			return 200
		} catch (error: any) {
			return error.status ?? 500
		}
	}

	beforeEach(() =>
		setFileTypeDetector(async (f) =>
			new Uint8Array(await f.arrayBuffer())[0] === real
				? 'image/png'
				: 'text/plain'
		)
	)

	it('rejects content that does not match the declared type', async () => {
		const schema = t.Object({ f: t.File({ type: 'image/png' }) })
		freeze(schema)
		const sealed: any = bridgeFree(schema)
		expect(sealed.body.isAsync).toBe(true)

		for (const validator of [sealed, wired(schema)]) {
			expect(await status(validator, { f: file(real) })).toBe(200)
			expect(await status(validator, { f: file(1) })).toBe(422)
			expect(await status(validator, { f: 'x' })).toBe(422)
		}
	})

	it('names the field given a value that is not a file', async () => {
		for (const options of [{ type: 'image' }, { maxSize: '1k' }] as const) {
			const schema = t.Object({ f: t.File(options) })
			freeze(schema)

			for (const validator of [
				bridgeFree(schema),
				wired(schema)
			] as any[])
				for (const f of [null, 'x']) {
					const error = await Promise.resolve()
						.then(() => validator.body.From({ f }, 'body'))
						.catch((error) => error)

					expect(error.status).toBe(422)
					expect(error.errors[0].instancePath).toBe('/f')
				}
		}
	})

	// counted once for the strip and once for the check, a full upload with an
	// unknown field went over the limit
	it('counts the files of a stripped body once', async () => {
		const schema = t.Object(
			{ f: t.Files({ type: 'image/png', maxItems: 2 }) },
			{ additionalProperties: false }
		)
		freeze(schema)

		for (const validator of [bridgeFree(schema), wired(schema)]) {
			const f = [file(real), file(real)]
			expect(await status(validator, { f, extra: 1 })).toBe(200)
			expect(await status(validator, { f: [file(1)], extra: 1 })).toBe(
				422
			)
			expect(await status(validator, { f: [...f, file(real)] })).toBe(422)
		}
	})
})

describe('missing TypeBox bridge detection', () => {
	it('matches only bridge initialization errors', () => {
		expect(
			isBridgeNotInitialized(
				new Error("Typebox module isn't initialized yet. Import `t`")
			)
		).toBe(true)
		expect(isBridgeNotInitialized(new Error('something else'))).toBe(false)
		expect(isBridgeNotInitialized('not an error')).toBe(false)
	})
})

describe('NoValidate without TypeBox', () => {
	it('skips type checks while preserving cleaning behavior', () => {
		assertParity(t.NoValidate(t.Object({ n: t.Number() })), [
			{ n: 5 },
			{ n: 'bad' },
			{ n: 5, extra: 'x' }
		])
	})
})

describe('model references without TypeBox', () => {
	function freezeModelRef(models: Record<string, any>, ref: string) {
		process.env.ELYSIA_AOT_BUILD = '1'
		beginValidatorCapture()

		const app = new Elysia()
			.model(models)
			.post(PATH, { body: ref as any }, ({ body }) => body)
		;(app as any).compile()

		const captured = endValidatorCapture()
		endHandlerCapture()
		delete process.env.ELYSIA_AOT_BUILD

		Compiled.clear()
		Validator.clear()
		claimed = claimManifest({ validators: materialise(captured) })

		return captured.find((c) => c.slot === 'body')!
	}

	it('reconstructs a closed-object reference', () => {
		const models = {
			closed: t.Object(
				{ a: t.String(), b: t.String() },
				{ additionalProperties: false }
			)
		}
		const captured = freezeModelRef(models, 'closed')

		expect(captured.bridgeFree).toBe(true)
		expect(isCapturedBridgeFree(captured, 'closed')).toBe(false)

		const root = { ...claimed, '~config': {}, '~ext': { models } } as any
		const sealed: any = buildFrozenRouteValidator(
			{ body: 'closed' } as any,
			root,
			METHOD as any,
			PATH
		)
		expect(sealed.body.Check({ a: 'a', b: 'b' })).toBe(true)
		expect(sealed.body.Check({ a: 'a', b: 'b', c: 1 })).toBe(false)
	})

	it('reconstructs open-object references with matching cleaning', () => {
		const models = { open: t.Object({ a: t.String(), b: t.String() }) }
		freezeModelRef(models, 'open')

		const root = { ...claimed, '~config': {}, '~ext': { models } } as any
		const w = new RouteValidator(
			{ body: 'open' } as any,
			{
				models,
				aot: { method: METHOD, path: PATH },
				app: claimed
			} as any
		)
		const f = buildFrozenRouteValidator(
			{ body: 'open' } as any,
			root,
			METHOD as any,
			PATH
		)

		expect(f, 'open model ref should build bridge-free').toBeDefined()

		for (const input of [
			{ b: 'x', a: 'y' },
			{ a: '1', b: '2', junk: 9 }
		]) {
			const wo = run(w, structuredClone(input))
			const fo = run(f, structuredClone(input))
			expect(fo.ok).toBe(wo.ok)
			expect(JSON.stringify(fo.value)).toBe(JSON.stringify(wo.value))
		}
	})

	it('defers unknown model references to the wired validator', () => {
		const models = { open: t.Object({ a: t.String() }) }
		freezeModelRef(models, 'open')

		const root = { ...claimed, '~config': {}, '~ext': { models } } as any
		expect(
			buildFrozenRouteValidator(
				{ body: 'missing' } as any,
				root,
				METHOD as any,
				PATH
			)
		).toBeUndefined()
	})
})
