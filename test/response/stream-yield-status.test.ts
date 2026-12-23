import '../../src/compile/aot-capture'
import { afterEach, describe, expect, it } from 'bun:test'

import { Elysia, sse, status, t } from '../../src'
import { trace } from '../../src/plugin/trace'
import { Compiled } from '../../src/compile/aot'
import { Validator } from '../../src/validator'
import { buildMode } from '../aot/_manifest'

// A generator that denies with `yield status(403, ...)` means what a handler
// that returns it means. Sent as a chunk, the client reads HTTP 200 with
// `{"status":403,"response":...}` as the body: a denial that looks like a
// success, and a body that skips the schema declared for that status.
// Before the first chunk the status line is still ours to set. After it the
// status is on the wire, so only the body can follow, as the last chunk

afterEach(() => {
	Compiled.clear()
	Validator.clear()
})

// what each generator did after its `yield status()`
const ran: Record<string, string[]> = {}
const track = (name: string) => (ran[name] = [])

const build = () =>
	new Elysia()
		.get('/first', function* () {
			const log = track('first')

			try {
				yield status(403, 'no')
				log.push('resumed')
				yield 'after'
			} finally {
				log.push('closed')
			}
		})
		.get('/first/async', async function* () {
			const log = track('first/async')

			try {
				yield status(403, 'no')
				log.push('resumed')
				yield 'after'
			} finally {
				log.push('closed')
			}
		})
		.get('/first/object', function* () {
			yield status(500, { reason: 'broken' })
		})
		.get('/later', function* () {
			const log = track('later')

			try {
				yield 'first'
				yield status(403, 'no')
				log.push('resumed')
				yield 'after'
			} finally {
				log.push('closed')
			}
		})
		.get('/later/async', async function* () {
			yield 'first'
			yield status(403, 'no')
			yield 'after'
		})
		.get(
			'/schema/first',
			{
				response: {
					200: t.String(),
					403: t.Object({ message: t.String() })
				}
			},
			function* () {
				yield status(403, { message: 'no', secret: 'token' } as any)
			}
		)
		.get(
			'/schema/later',
			{
				response: {
					200: t.String(),
					403: t.Object({ message: t.String() })
				}
			},
			function* () {
				yield 'first'
				yield status(403, { message: 'no', secret: 'token' } as any)
			}
		)
		// headers of an `sse()` generator are sent before it runs, so its
		// status is always on the wire
		.get('/sse', () =>
			sse(
				(function* () {
					yield status(403, 'no')
					yield 'after'
				})()
			)
		)
		.get('/returned', function* () {
			return status(403, 'no')
		})
		.get('/chunks', function* () {
			yield 'a'
			yield 'b'
		})

// a route that is traced or has `afterResponse` streams through another path
const observed: string[] = []
const buildObserved = () =>
	new Elysia()
		.use(trace())
		.trace(({ onHandle }) => {
			onHandle(() => {})
		})
		.onAfterResponse(() => {
			observed.push('afterResponse')
		})
		.get('/first', function* () {
			const log = track('observed/first')

			try {
				yield status(403, 'no')
				log.push('resumed')
				yield 'after'
			} finally {
				log.push('closed')
			}
		})
		.get('/later', function* () {
			yield 'first'
			yield status(403, 'no')
			yield 'after'
		})
		.get('/returned', function* () {
			return status(403, 'no')
		})
		.get('/returned/async', async function* () {
			return { early: true }
		})

for (const mode of ['lazy', 'eager', 'frozen'])
	describe(`${mode} lane`, () => {
		const get = async (path: string) => {
			const response = await buildMode(mode, build).handle(
				new Request('http://localhost' + path)
			)

			return [response.status, await response.text()]
		}

		it('responds with a status yielded before the first chunk', async () => {
			expect(await get('/first')).toEqual([403, 'no'])
			// the generator is closed, never resumed past the denial
			expect(ran.first).toEqual(['closed'])

			expect(await get('/first/async')).toEqual([403, 'no'])
			expect(ran['first/async']).toEqual(['closed'])

			expect(await get('/first/object')).toEqual([
				500,
				'{"reason":"broken"}'
			])
		})

		it('ends the stream with the body of a status yielded after a chunk', async () => {
			// 200 is on the wire: the wrapper is never the body, and nothing
			// is sent past the denial
			expect(await get('/later')).toEqual([200, 'firstno'])
			expect(ran.later).toEqual(['closed'])

			expect(await get('/later/async')).toEqual([200, 'firstno'])
		})

		it('applies the schema of the yielded status to its body', async () => {
			expect(await get('/schema/first')).toEqual([
				403,
				'{"message":"no"}'
			])
			expect(await get('/schema/later')).toEqual([
				200,
				'first{"message":"no"}'
			])
		})

		it('does the same on a traced route with afterResponse', async () => {
			const app = buildMode(mode, buildObserved)
			observed.length = 0

			const first = await app.handle(
				new Request('http://localhost/first')
			)
			expect([first.status, await first.text()]).toEqual([403, 'no'])
			expect(ran['observed/first']).toEqual(['closed'])

			const later = await app.handle(
				new Request('http://localhost/later')
			)
			expect([later.status, await later.text()]).toEqual([200, 'firstno'])

			await Bun.sleep(5)
			expect(observed).toEqual(['afterResponse', 'afterResponse'])
		})

		// what a generator returns before it yields is the response: an
		// `afterResponse` elsewhere in the app must not turn a denial into
		// an empty 200
		it('keeps what a generator returns on a traced route with afterResponse', async () => {
			const app = buildMode(mode, buildObserved)
			const get = async (path: string) => {
				const response = await app.handle(
					new Request('http://localhost' + path)
				)

				return [response.status, await response.text()]
			}

			expect(await get('/returned')).toEqual([403, 'no'])
			expect(await get('/returned/async')).toEqual([
				200,
				'{"early":true}'
			])
		})

		it('ends an sse() stream with the body of a yielded status', async () => {
			expect(await get('/sse')).toEqual([200, 'data: no\n\n'])
		})

		it('keeps a returned status and plain chunks as they were', async () => {
			expect(await get('/returned')).toEqual([403, 'no'])
			expect(await get('/chunks')).toEqual([200, 'ab'])
		})
	})
