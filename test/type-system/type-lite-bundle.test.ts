import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Type } from 'typebox'

const distEntry = resolve(import.meta.dir, '../../dist/index.mjs')

// overlapping keys the lite Evaluate narrows itself; each must equal full TypeBox
const OVERLAP_PAIRS = `[
	[T.String(), T.String({ minLength: 2 })],
	[T.String({ minLength: 2 }), T.String({ maxLength: 5 })],
	[T.Number(), T.Integer()],
	[T.Integer({ minimum: 1 }), T.Number()],
	[T.Literal('a'), T.String()],
	[T.Boolean(), T.Literal(true)],
	[T.Literal(1), T.Literal(1)],
	[T.Optional(T.String()), T.String()],
	[T.Optional(T.String()), T.Optional(T.String({ minLength: 1 }))],
	[T.Readonly(T.Optional(T.String())), T.Readonly(T.String())],
	[
		T.Object({ x: T.Optional(T.String()) }, { additionalProperties: false }),
		T.Object({ x: T.String(), y: T.Optional(T.Number()) })
	]
]`
const evaluateOverlaps = (T: any, pairs: any[][]) =>
	pairs.map(([a, b]) => {
		const k = T.Evaluate(
			T.Intersect([T.Object({ k: a, s: T.String() }), T.Object({ k: b })])
		)
		return [k, k.properties.k['~optional'], k.properties.k['~readonly']]
	})
const overlapPairs = (T: any) =>
	new Function('T', `return ${OVERLAP_PAIRS}`)(T) as any[][]

describe('typebox-type-lite standalone bundle', () => {
	it('runs core builders, liteHelpers, .model(), and .guard() merge without node_modules and throws clearly on t.Script', async () => {
		const source = `
			import assert from 'node:assert/strict'
			import { Elysia, t, TypeBoxValidator, TypeSystem, ValidationError } from ${JSON.stringify(distEntry)}

			const base = t.Object({
				id: t.Number(),
				name: t.String(),
				role: t.Optional(t.Enum(['admin', 'user']))
			})

			const omitted = t.Omit(base, ['role'])
			const picked = t.Pick(base, t.Union([t.Literal('id'), t.Literal('name')]))
			const partial = t.Partial(base)
			const required = t.Required(partial)
			const readonlyObj = t.ReadonlyObject(base)
			const composed = t.Composite(
				t.Object({ a: t.String() }),
				t.Object({ b: t.Number() })
			)
			const recStr = t.Record(t.String(), t.Number())
			const recPat = t.Record(t.String({ pattern: '^[a-z]+$' }), t.Number())
			const recNum = t.Record(t.Number(), t.String())
			const recInt = t.Record(t.Integer(), t.String())
			const recLit = t.Record(t.Union([t.Literal('x'), t.Literal('y')]), t.Number())
			assert.equal(recLit['~kind'], 'Object')
			assert.deepEqual(Object.keys(recLit.properties), ['x', 'y'])
			assert.equal(readonlyObj.properties.id['~readonly'], true)
			assert.equal('~optional' in required.properties.role, false)

			// Pure-TS Literal (valid + NaN / Infinity rejection with non-enum cause)
			assert.deepEqual(t.Literal('ok'), { type: 'string', const: 'ok' })
			assert.deepEqual(t.Literal(42), { type: 'number', const: 42 })
			assert.deepEqual(t.Literal(true), { type: 'boolean', const: true })
			assert.deepEqual(t.Literal(1n), { type: 'bigint', const: 1n })
			for (const bad of [NaN, Infinity, -Infinity]) {
				let litErr
				try {
					t.Literal(bad)
				} catch (e) {
					litErr = e
				}
				assert.ok(litErr instanceof Error)
				assert.equal(litErr.message, 'Invalid Literal value')
				const desc = Object.getOwnPropertyDescriptor(litErr, 'cause')
				assert.deepEqual(desc, {
					value: { value: bad },
					writable: false,
					configurable: false,
					enumerable: false
				})
			}

			// Pure-TS Enum (TS reverse-mapped numeric enum + string enum)
			const NumEnum = { A: 0, B: 1, 0: 'A', 1: 'B' }
			assert.deepEqual(t.Enum(NumEnum).enum, [0, 1])
			const StrEnum = { Up: 'UP', Down: 'DOWN' }
			assert.deepEqual(t.Enum(StrEnum).enum, ['UP', 'DOWN'])

			// Pure-TS Cyclic
			const cyc = t.Cyclic(
				{ Tree: t.Object({ v: t.Number(), c: t.Optional(t.Ref('Tree')) }) },
				'Tree'
			)
			assert.equal(cyc['~kind'], 'Cyclic')
			assert.equal(cyc.$defs.Tree.$id, 'Tree')
			assert.equal(cyc.$ref, 'Tree')

			// Pure-TS Refine (2-arg, 3-arg, chaining, invalid args)
			const r1 = t.Refine(t.String(), (v) => v.length > 0)
			assert.equal(r1['~refine'].length, 1)
			assert.equal(r1['~refine'][0].error(), 'Refine Error')
			const r2 = t.Refine(r1, (v) => v.length < 5, () => 'too long')
			assert.equal(r2['~refine'].length, 2)
			assert.equal(r2['~refine'][1].error(), 'too long')
			assert.throws(() => t.Refine(t.String()), /Invalid Arguments/)

			// Pure-TS Codec chaining
			const c1 = t.Codec(t.String())
				.Decode((v) => Number(v))
				.Encode((v) => String(v))
			const c2 = t.Codec(c1)
				.Decode((v) => v * 2)
				.Encode((v) => v / 2)
			assert.equal(c2['~codec'].decode('21'), 42)
			assert.equal(c2['~codec'].encode(42), '21')

			// Pure-TS primitives, specials & modifiers
			assert.equal(t.Null()['~kind'], 'Null')
			assert.equal(t.Undefined()['~kind'], 'Undefined')
			assert.equal(t.Never()['~kind'], 'Never')
			assert.deepEqual(t.Never().not, {})
			assert.equal(t.Any()['~kind'], 'Any')
			assert.equal(t.Unknown()['~kind'], 'Unknown')
			assert.equal(t.BigInt()['~kind'], 'BigInt')
			assert.equal(t.BigInt().type, 'bigint')
			const u = t.Unsafe({ type: 'string' })
			assert.equal(u['~unsafe'], null)
			assert.equal('~kind' in u, false)
			assert.equal(t.Readonly(t.String())['~readonly'], true)
			assert.equal(t.Optional(t.String())['~optional'], true)

			// 1-member Evaluate preserves additionalProperties
			const evalSingle = t.Evaluate(
				t.Intersect([t.Object({ a: t.String() }, { additionalProperties: false })])
			)
			assert.equal(evalSingle.additionalProperties, false)

			// Multi-member Intersect where a member has additionalProperties: false
			const closedIntersect = t.Intersect([
				t.Object({ a: t.String() }, { additionalProperties: false }),
				t.Object({ b: t.Number() })
			])
			const closedIntersectVal = new TypeBoxValidator(closedIntersect, {
				normalize: 'typebox'
			})
			assert.deepEqual(
				closedIntersectVal.Clean({ a: 'ok', b: 7, extra: 'drop' }),
				{ a: 'ok', b: 7 }
			)
			const closedIntersectDef = t.Intersect([
				t.Object(
					{ a: t.String({ default: 'A' }) },
					{ additionalProperties: false }
				),
				t.Object({ b: t.Number({ default: 2 }) })
			])
			assert.throws(
				() =>
					new TypeBoxValidator(closedIntersectDef, {
						normalize: 'typebox'
					}).FromSync({}),
				ValidationError
			)
			const singleClosedIntersect = t.Intersect([
				t.Object({ a: t.String() }, { additionalProperties: false })
			])

			// Settings.Set({ immutableTypes: true }) honored via Memory.Create/Update
			TypeSystem.Settings.Set({ immutableTypes: true })
			try {
				const frozenNull = t.Null()
				const frozenTuple = t.Tuple([frozenNull, t.Literal('x')])
				const frozenReadonly = t.Readonly(frozenNull)
				assert.equal(Object.isFrozen(frozenNull), true)
				assert.equal(Object.isFrozen(frozenTuple), true)
				assert.equal(Object.isFrozen(frozenReadonly), true)
			} finally {
				TypeSystem.Settings.Set({ immutableTypes: false })
			}

			const encoded = t.Encode(t.String(), (v) => v.toUpperCase())
			const tupleSchema = t.Tuple([t.Literal('ok'), t.Number()])
			assert.deepEqual(Object.keys(tupleSchema), [
				'type',
				'additionalItems',
				'items',
				'minItems'
			])

			const app = new Elysia()
				.model({
					User: t.Object({ name: t.String() }),
					Node: t.Object({
						val: t.Number(),
						next: t.Optional(t.Ref('Node'))
					})
				})
				.post('/omit', { body: omitted }, ({ body }) => body)
				.post('/pick', { body: picked }, ({ body }) => body)
				.post('/partial', { body: partial }, ({ body }) => body)
				.post('/required', { body: required }, ({ body }) => body)
				.post('/composite', { body: composed }, ({ body }) => body)
				.post('/rec-str', { body: recStr }, ({ body }) => body)
				.post('/rec-pat', { body: recPat }, ({ body }) => body)
				.post('/rec-num', { body: recNum }, ({ body }) => body)
				.post('/rec-int', { body: recInt }, ({ body }) => body)
				.post('/rec-lit', { body: recLit }, ({ body }) => body)
				.post('/tuple', { body: tupleSchema }, ({ body }) => body)
				.get('/encode', { response: encoded }, () => 'hi')
				.post('/model', { body: 'User' }, ({ body }) => body)
				.post('/cyclic', { body: 'Node' }, ({ body }) => body)
				.post(
					'/closed-intersect',
					{ body: closedIntersect },
					({ body }) => body
				)
				.post(
					'/single-closed-intersect',
					{ body: singleClosedIntersect },
					({ body }) => body
				)
				.guard({ schema: 'merge', query: t.Object({ a: t.String() }) })
				.get('/merged', { query: t.Object({ b: t.Numeric() }) }, ({ query }) => query)

			const post = (path, body) =>
				app.handle(
					new Request('http://localhost' + path, {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body)
					})
				)

			assert.equal((await post('/omit', { id: 1, name: 'Ada' })).status, 200)
			assert.equal((await post('/pick', { id: 2, name: 'Grace' })).status, 200)
			assert.equal((await post('/partial', {})).status, 200)
			assert.equal((await post('/required', { id: 1, name: 'A' })).status, 422)
			assert.equal(
				(await post('/required', { id: 1, name: 'A', role: 'admin' })).status,
				200
			)
			assert.equal((await post('/composite', { a: 'x', b: 1 })).status, 200)
			assert.equal((await post('/rec-str', { any: 1 })).status, 200)
			assert.equal((await post('/rec-pat', { abc: 1 })).status, 200)
			assert.equal((await post('/rec-num', { '1.5': 'ok' })).status, 200)
			assert.equal((await post('/rec-int', { '42': 'ok' })).status, 200)
			assert.equal((await post('/rec-lit', { x: 1, y: 2 })).status, 200)
			assert.equal((await post('/rec-lit', { x: 1 })).status, 422)
			assert.equal((await post('/tuple', ['ok', 7])).status, 200)
			assert.equal((await post('/model', { name: 'Linus' })).status, 200)
			assert.equal(
				(await post('/cyclic', { val: 1, next: { val: 2 } })).status,
				200
			)
			const closedInterRes = await post('/closed-intersect', {
				a: 'ok',
				b: 7,
				extra: 'drop'
			})
			assert.equal(closedInterRes.status, 422)
			const singleClosedRes = await post('/single-closed-intersect', {
				a: 'ok',
				extra: 'drop'
			})
			assert.equal(singleClosedRes.status, 200)
			assert.deepEqual(await singleClosedRes.json(), { a: 'ok' })

			const encRes = await app.handle(new Request('http://localhost/encode'))
			assert.equal(encRes.status, 200)
			assert.equal(await encRes.text(), 'HI')

			const mergedRes = await app.handle(
				new Request('http://localhost/merged?a=hi&b=3')
			)
			assert.equal(mergedRes.status, 200)
			assert.deepEqual(await mergedRes.json(), { a: 'hi', b: 3 })
			assert.equal(
				(await app.handle(new Request('http://localhost/merged?a=hi'))).status,
				422
			)

			assert.deepEqual(
				JSON.parse(
					JSON.stringify(
						(${evaluateOverlaps.toString()})(t, ((T) => ${OVERLAP_PAIRS})(t))
					)
				),
				${JSON.stringify(evaluateOverlaps(Type, overlapPairs(Type)))}
			)

			// a guard and route sharing a key evaluate the overlap in the lite surface,
			// a fallback to full typebox/type would 500 here without node_modules
			for (const normalize of [true, 'typebox']) {
				const overlap = new Elysia({ normalize })
					.post(
						'/intersect',
						{
							body: t.Intersect([
								t.Object({ a: t.String() }),
								t.Object({ a: t.String({ minLength: 2 }), b: t.Number() })
							])
						},
						({ body }) => body
					)
					.guard({
						schema: 'merge',
						body: t.Object({ a: t.String() }),
						query: t.Object({ n: t.Optional(t.Number()) })
					})
					.post(
						'/merged',
						{
							body: t.Object({ a: t.String({ minLength: 2 }), c: t.Number() }),
							query: t.Object({ n: t.Optional(t.Integer()) })
						},
						({ body, query }) => ({ body, query })
					)
				const send = (path, body) =>
					overlap.handle(
						new Request('http://localhost' + path, {
							method: 'POST',
							headers: { 'content-type': 'application/json' },
							body: JSON.stringify(body)
						})
					)

				const intersectRes = await send('/intersect', { a: 'xy', b: 3 })
				assert.equal(intersectRes.status, 200, normalize)
				assert.deepEqual(await intersectRes.json(), { a: 'xy', b: 3 })

				const mergedOverlap = await send('/merged?n=2', { a: 'xy', c: 1 })
				assert.equal(mergedOverlap.status, 200, normalize)
				assert.deepEqual(await mergedOverlap.json(), {
					body: { a: 'xy', c: 1 },
					query: { n: 2 }
				})
				// Integer narrows Number, as TypeBox Evaluate does
				assert.equal((await send('/merged?n=2.5', { a: 'xy', c: 1 })).status, 422)
				assert.equal((await send('/merged', { a: 'xy' })).status, 422)
			}

			assert.equal('DefinitelyMissing' in t, false)

			let scriptError
			try {
				void t.Script
			} catch (err) {
				scriptError = err
			}
			assert.ok(scriptError instanceof Error, 't.Script must throw in standalone bundle')
			assert.match(scriptError.message, /setupTypebox/)

			console.log('STANDALONE_OK')
		`

		const built = await Bun.build({
			entrypoints: ['./entry.js'],
			files: { './entry.js': source },
			target: 'node',
			format: 'esm',
			minify: true
		})

		expect(built.success).toBe(true)
		const raw = await built.outputs[0].arrayBuffer()

		const cwd = mkdtempSync(join(tmpdir(), 'elysia-standalone-'))
		try {
			const proc = Bun.spawnSync({
				cmd: [
					process.execPath,
					'--no-install',
					'--eval',
					`await import('data:text/javascript;base64,' + Buffer.from(await Bun.stdin.arrayBuffer()).toString('base64'))`
				],
				stdin: new Uint8Array(raw),
				stdout: 'pipe',
				stderr: 'pipe',
				cwd,
				env: process.env,
				timeout: 15_000
			})

			expect(proc.exitCode, proc.stderr.toString()).toBe(0)
			expect(proc.stdout.toString().trim()).toBe('STANDALONE_OK')
		} finally {
			rmSync(cwd, { recursive: true, force: true })
		}
	})
})
