import '../../src/compile/aot-capture'
import { afterEach, describe, expect, it, spyOn } from 'bun:test'

import { Value } from 'typebox/value'

import { Elysia, t } from '../../src'
import { Compiled } from '../../src/compile/aot'
import { Validator } from '../../src/validator'
import { buildMode } from './_manifest'

// query/params/headers/cookie coerce t.Number / t.Integer / t.Boolean to a
// union of the value and its string. `const` and `enum` are constraints like
// `minimum`: a route that declares `tenant: t.Number({ const: 1 })` relies on
// them to reject `?tenant=9999`, the same way a JSON body does. A coerced
// string that skips them lets a client pick a value the schema forbids

// I have nothing but my burger and I want nothing more
afterEach(() => {
	Compiled.clear()
	Validator.clear()
})

const build = () =>
	new Elysia()
		.get(
			'/number/const',
			{ query: t.Object({ v: t.Number({ const: 1 }) }) },
			({ query }) => query.v
		)
		.get(
			'/number/enum',
			{ query: t.Object({ v: t.Number({ enum: [1, 2] }) }) },
			({ query }) => query.v
		)
		.get(
			'/numeric/const',
			{ query: t.Object({ v: t.Numeric({ const: 1 }) }) },
			({ query }) => query.v
		)
		.get(
			'/numeric/enum',
			{ query: t.Object({ v: t.Numeric({ enum: [1, 2] }) }) },
			({ query }) => query.v
		)
		.get(
			'/integer/const',
			{ query: t.Object({ v: t.Integer({ const: 1 }) }) },
			({ query }) => query.v
		)
		.get(
			'/range',
			{
				query: t.Object({
					v: t.Number({ enum: [1, 2, 30], maximum: 10 })
				})
			},
			({ query }) => query.v
		)
		.get(
			'/boolean/const',
			{ query: t.Object({ v: t.Boolean({ const: true }) }) },
			({ query }) => query.v
		)
		.get(
			'/boolean/enum',
			{ query: t.Object({ v: t.Boolean({ enum: [true] }) }) },
			({ query }) => query.v
		)
		.get(
			'/boolean/default',
			{
				query: t.Object({
					v: t.Boolean({ const: true, default: true })
				})
			},
			({ query }) => query.v
		)
		.get(
			'/optional',
			{ query: t.Object({ v: t.Optional(t.Number({ const: 1 })) }) },
			({ query }) => query.v ?? 'absent'
		)
		.get(
			'/params/number/:v',
			{ params: t.Object({ v: t.Number({ const: 1 }) }) },
			({ params }) => params.v
		)
		.get(
			'/params/boolean/:v',
			{ params: t.Object({ v: t.Boolean({ const: true }) }) },
			({ params }) => params.v
		)
		.get(
			'/headers/number',
			{ headers: t.Object({ v: t.Number({ const: 1 }) }) },
			({ headers }) => headers.v
		)
		.get(
			'/headers/boolean',
			{ headers: t.Object({ v: t.Boolean({ const: true }) }) },
			({ headers }) => headers.v
		)
		.get(
			'/cookie/number',
			{ cookie: t.Cookie({ v: t.Number({ const: 1 }) }) },
			({ cookie }) => cookie.v.value
		)
		.get(
			'/cookie/boolean',
			{ cookie: t.Cookie({ v: t.Boolean({ const: true }) }) },
			({ cookie }) => cookie.v.value
		)
		.post(
			'/body/number',
			{ body: t.Object({ v: t.Number({ const: 1 }) }) },
			({ body }) => body.v
		)
		.post(
			'/body/boolean',
			{ body: t.Object({ v: t.Boolean({ const: true }) }) },
			({ body }) => body.v
		)

const json = (body: unknown): RequestInit => ({
	method: 'POST',
	headers: { 'content-type': 'application/json' },
	body: JSON.stringify(body)
})

// TypeBox's own messages, so a coerced lane that drifts from a body fails
const constant: string = Value.Errors(t.Number({ const: 1 }), 2)[0].message
const allowed: string = Value.Errors(t.Number({ enum: [1, 2] }), 3)[0].message
const constantBoolean: string = Value.Errors(
	t.Boolean({ const: true }),
	false
)[0].message
const allowedBoolean: string = Value.Errors(
	t.Boolean({ enum: [true] }),
	false
)[0].message

// whichever of `enum` / `maximum` TypeBox reports first
const ranged: string = Value.Errors(
	t.Number({ enum: [1, 2, 30], maximum: 10 }),
	30
)[0].message

const cases: [
	path: string,
	init: RequestInit | undefined,
	status: number,
	body: string
][] = [
	['/number/const?v=1', undefined, 200, '1'],
	['/number/const?v=9999', undefined, 422, constant],
	['/number/const?v=abc', undefined, 422, 'must be number'],
	['/number/enum?v=2', undefined, 200, '2'],
	['/number/enum?v=9999', undefined, 422, allowed],
	['/numeric/const?v=1', undefined, 200, '1'],
	// the same number spelled another way is still the constant
	['/numeric/const?v=1.0', undefined, 200, '1'],
	['/numeric/const?v=9999', undefined, 422, constant],
	['/numeric/enum?v=2', undefined, 200, '2'],
	['/numeric/enum?v=9999', undefined, 422, allowed],
	['/integer/const?v=1', undefined, 200, '1'],
	['/integer/const?v=9999', undefined, 422, constant],
	['/integer/const?v=1.5', undefined, 422, 'must be integer'],
	// `enum` runs beside the range, never instead of it
	['/range?v=2', undefined, 200, '2'],
	['/range?v=30', undefined, 422, ranged],
	['/range?v=3', undefined, 422, allowed],
	['/boolean/const?v=true', undefined, 200, 'true'],
	['/boolean/const?v=false', undefined, 422, constantBoolean],
	['/boolean/const?v=abc', undefined, 422, 'must be boolean'],
	['/boolean/enum?v=true', undefined, 200, 'true'],
	['/boolean/enum?v=false', undefined, 422, allowedBoolean],
	['/boolean/default', undefined, 200, 'true'],
	['/boolean/default?v=false', undefined, 422, constantBoolean],
	['/optional', undefined, 200, 'absent'],
	['/optional?v=9999', undefined, 422, constant],
	['/params/number/1', undefined, 200, '1'],
	['/params/number/9999', undefined, 422, constant],
	['/params/boolean/true', undefined, 200, 'true'],
	['/params/boolean/false', undefined, 422, constantBoolean],
	['/headers/number', { headers: { v: '1' } }, 200, '1'],
	['/headers/number', { headers: { v: '9999' } }, 422, constant],
	['/headers/boolean', { headers: { v: 'true' } }, 200, 'true'],
	['/headers/boolean', { headers: { v: 'false' } }, 422, constantBoolean],
	['/cookie/number', { headers: { cookie: 'v=1' } }, 200, '1'],
	['/cookie/number', { headers: { cookie: 'v=9999' } }, 422, constant],
	['/cookie/boolean', { headers: { cookie: 'v=true' } }, 200, 'true'],
	[
		'/cookie/boolean',
		{ headers: { cookie: 'v=false' } },
		422,
		constantBoolean
	],
	// the uncoerced reference every coerced lane above must match
	['/body/number', json({ v: 9999 }), 422, constant],
	['/body/boolean', json({ v: false }), 422, constantBoolean]
]

for (const mode of ['lazy', 'eager', 'frozen'])
	describe(`${mode} lane`, () => {
		it('applies const and enum to a coerced string', async () => {
			const warn = spyOn(console, 'warn').mockImplementation(() => {})
			const replayed = spyOn(Compiled, 'getValidator')

			try {
				const app = buildMode(mode, build)

				// frozen must replay every route's validator: one falling back
				// to JIT would test the JIT lane twice
				if (mode === 'frozen')
					expect(
						[
							...new Set(
								replayed.mock.calls
									.filter(
										(_, index) =>
											replayed.mock.results[index]
												.value !== undefined
									)
									.map(
										([method, path]) => `${method} ${path}`
									)
							)
						].sort()
					).toEqual(
						app.routes
							.map((route) => `${route.method} ${route.path}`)
							.sort()
					)

				for (const [path, init, status, body] of cases) {
					const response = await app.handle(
						new Request('http://localhost' + path, init)
					)
					const text = await response.text()

					expect([path, response.status]).toEqual([path, status])
					expect([
						path,
						status === 422 ? JSON.parse(text).detail : text
					]).toEqual([path, body])
				}
			} finally {
				replayed.mockRestore()
				warn.mockRestore()
			}
		})
	})
