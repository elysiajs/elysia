import { describe, expect, it } from 'bun:test'
import { z } from 'zod'

import { Elysia, sse, status, t } from '../../src'
import { req } from '../utils'

const schema = t.Object({ id: t.String() })
const leaky = () => ({ id: 'x', secret: 'token' }) as { id: string }

// A response schema is the contract of what leaves the server: a field it
// doesn't declare must not reach the client because the handler streams
describe.each([{ aot: true }, { aot: false }])(
	'Stream response schema, aot: $aot',
	({ aot }) => {
		it('strip undeclared fields from every yielded chunk', async () => {
			const app = new Elysia({ aot }).get(
				'/',
				async function* () {
					yield leaky()
					yield leaky()
				},
				{ response: schema }
			)

			const response = await app.handle(req('/'))

			expect(response.status).toBe(200)
			expect(await response.text()).toBe('{"id":"x"}{"id":"x"}')
		})

		it('strip undeclared fields from a value returned without a yield', async () => {
			const app = new Elysia({ aot }).get(
				'/',
				// eslint-disable-next-line require-yield
				function* () {
					return leaky()
				},
				{ response: schema }
			)

			expect(await app.handle(req('/')).then((x) => x.json())).toEqual({
				id: 'x'
			})
		})

		it('strip undeclared fields from sse data and keep the event', async () => {
			const app = new Elysia({ aot }).get(
				'/',
				function* () {
					yield sse({
						event: 'row',
						data: leaky()
					})
				},
				{ response: t.Object({ data: schema }) }
			)

			const response = await app.handle(req('/'))

			expect(response.headers.get('content-type')).toBe(
				'text/event-stream'
			)
			expect(await response.text()).toBe(
				'event: row\ndata: {"id":"x"}\n\n'
			)
		})

		it('strip undeclared fields from chunks of sse(generator)', async () => {
			const app = new Elysia({ aot }).get(
				'/',
				() =>
					sse(
						(function* () {
							yield leaky()
							yield leaky()
						})()
					),
				{ response: t.Object({ data: schema }) }
			)

			const response = await app.handle(req('/'))

			expect(response.headers.get('content-type')).toBe(
				'text/event-stream'
			)
			expect(await response.text()).toBe(
				'data: {"id":"x"}\n\ndata: {"id":"x"}\n\n'
			)
		})

		it('strip undeclared fields with a Standard Schema', async () => {
			const app = new Elysia({ aot }).get(
				'/',
				function* () {
					yield leaky()
				},
				{ response: z.object({ id: z.string() }) }
			)

			expect(await app.handle(req('/')).then((x) => x.text())).toBe(
				'{"id":"x"}'
			)
		})

		it('use the schema of the status set by the handler', async () => {
			const app = new Elysia({ aot }).get(
				'/',
				function* ({ set }) {
					set.status = 201

					yield { name: 'x', secret: 'token' } as any
				},
				{
					response: {
						200: schema,
						201: t.Object({ name: t.String() })
					}
				}
			)

			const response = await app.handle(req('/'))

			expect(response.status).toBe(201)
			expect(await response.text()).toBe('{"name":"x"}')
		})

		it('leave a chunk without fields as is', async () => {
			const app = new Elysia({ aot }).get(
				'/',
				function* () {
					yield 'a'
					yield 'b'
				},
				{ response: t.String() }
			)

			expect(await app.handle(req('/')).then((x) => x.text())).toBe('ab')
		})

		it('clean chunks of a traced route with afterResponse', async () => {
			let afterResponse = 0

			const app = new Elysia({ aot })
				.trace(() => {})
				.onAfterResponse(() => {
					afterResponse++
				})
				.get(
					'/',
					function* () {
						yield leaky()
					},
					{ response: schema }
				)

			expect(await app.handle(req('/')).then((x) => x.text())).toBe(
				'{"id":"x"}'
			)

			await Bun.sleep(10)
			expect(afterResponse).toBe(1)
		})
	}
)

// status() says "this is the response". Serving it as a 200 chunk turns a
// denial into a success the client can't tell apart from data
describe.each([{ aot: true }, { aot: false }])(
	'Stream yielded status, aot: $aot',
	({ aot }) => {
		it('is the response when yielded first', async () => {
			let resumed = false

			const app = new Elysia({ aot }).get('/', function* () {
				yield status(403, 'no')

				resumed = true
				yield 'after'
			})

			const response = await app.handle(req('/'))

			expect(response.status).toBe(403)
			expect(await response.text()).toBe('no')
			expect(resumed).toBe(false)
		})

		it('is cleaned with the schema of its status when yielded first', async () => {
			const app = new Elysia({ aot }).get(
				'/',
				function* () {
					yield status(403, { message: 'no', secret: 'token' }) as any
				},
				{
					response: {
						200: schema,
						403: t.Object({ message: t.String() })
					}
				}
			)

			const response = await app.handle(req('/'))

			expect(response.status).toBe(403)
			expect(await response.json()).toEqual({ message: 'no' })
		})

		it('send its body as the last chunk once a chunk is sent', async () => {
			let resumed = false

			const app = new Elysia({ aot }).get(
				'/',
				function* () {
					yield leaky()
					yield status(403, { message: 'no', secret: 'token' }) as any

					resumed = true
					yield leaky()
				},
				{
					response: {
						200: schema,
						403: t.Object({ message: t.String() })
					}
				}
			)

			const response = await app.handle(req('/'))

			// the status line is already sent with the first chunk
			expect(response.status).toBe(200)
			expect(await response.text()).toBe('{"id":"x"}{"message":"no"}')
			expect(resumed).toBe(false)
		})

		it('end the stream when it has no body', async () => {
			const app = new Elysia({ aot }).get('/', function* () {
				yield 'a'
				yield status(204)
				yield 'b'
			})

			expect(await app.handle(req('/')).then((x) => x.text())).toBe('a')
		})

		it('is not resumed on a traced route', async () => {
			let resumed = false

			const app = new Elysia({ aot })
				.trace(() => {})
				.onAfterResponse(() => {})
				.get('/', function* () {
					yield status(403, 'no')

					resumed = true
					yield 'after'
				})

			const response = await app.handle(req('/'))

			expect(response.status).toBe(403)
			expect(await response.text()).toBe('no')

			await Bun.sleep(10)
			expect(resumed).toBe(false)
		})
	}
)

// A Response and a stream are served as they are in the default mode,
// dynamic mode validated the object itself and answered 422
describe('Dynamic mode response schema', () => {
	it('serve a generator, a Response and a ReadableStream', async () => {
		const app = new Elysia({ aot: false })
			.get(
				'/generator',
				function* () {
					yield leaky()
				},
				{ response: schema }
			)
			.get('/response', () => new Response('raw') as any, {
				response: schema
			})
			.get(
				'/stream',
				() =>
					new ReadableStream({
						start(controller) {
							controller.enqueue('raw')
							controller.close()
						}
					}) as any,
				{ response: schema }
			)

		const responses = await Promise.all(
			['/generator', '/response', '/stream'].map((path) =>
				app.handle(req(path))
			)
		)

		expect(responses.map((x) => x.status)).toEqual([200, 200, 200])
		expect(await Promise.all(responses.map((x) => x.text()))).toEqual([
			'{"id":"x"}',
			'raw',
			'raw'
		])
	})
})
