import { describe, expect, it } from 'bun:test'
import { Elysia, sse, status, t } from '../../src'
import { req } from '../utils'

const post = (path: string, contentType: string, body: unknown) =>
	new Request(`http://localhost${path}`, {
		method: 'POST',
		headers: { 'content-type': contentType },
		body: typeof body === 'string' ? body : JSON.stringify(body)
	})

describe.each([true, false])('request / response boundary (aot: %s)', (aot) => {
	// A browser sends `text/plain` cross-origin without a preflight, with or
	// without parameters. If any of those is read as JSON, an endpoint that
	// counts on "JSON needs a preflight" accepts a forged cross-site request.
	describe('content-type decides the body parser by media type', () => {
		const app = new Elysia({ aot })
			.post('/', ({ body }) => typeof body)
			.post('/transfer', ({ body }) => body, {
				body: t.Object({ to: t.String(), amount: t.Number() })
			})

		const transfer = { to: 'attacker', amount: 1000 }

		for (const parameter of ['j=1', 'x=1', 'o=1', 'r=1'])
			it(`text/plain; ${parameter} stays text`, async () => {
				const response = await app.handle(
					post('/', `text/plain; ${parameter}`, transfer)
				)

				expect(await response.text()).toBe('string')

				const rejected = await app.handle(
					post('/transfer', `text/plain; ${parameter}`, transfer)
				)

				expect(rejected.status).toBe(422)
			})

		it('a type that only looks like JSON by position is not JSON', async () => {
			const response = await app.handle(
				post('/transfer', 'image/png;  j', transfer)
			)

			expect(response.status).toBe(422)
		})

		it('JSON, urlencoded and multipart are still parsed', async () => {
			for (const type of [
				'application/json',
				'application/json; charset=utf-8'
			]) {
				const json = await app.handle(post('/transfer', type, transfer))
				expect(await json.json()).toEqual(transfer)
			}

			const form = await app.handle(
				post(
					'/',
					'application/x-www-form-urlencoded; charset=utf-8',
					'to=a&amount=1'
				)
			)
			expect(await form.text()).toBe('object')

			const body = new FormData()
			body.append('to', 'a')

			const multipart = await app.handle(
				new Request('http://localhost/', { method: 'POST', body })
			)
			expect(await multipart.text()).toBe('object')
		})
	})

	// The kind of response is decided by what the handler returned, not by
	// what a client wrote into the data the handler passes through.
	describe('returned client data cannot pick the response kind', () => {
		const forged = {
			constructor: { name: 'Response' },
			status: 302,
			body: '<script>alert(1)</script>',
			headers: {
				'content-type': 'text/html',
				location: 'https://evil.test',
				'set-cookie': 'session=attacker'
			}
		}

		const app = new Elysia({ aot })
			.post('/echo', ({ body }) => body)
			.post('/created', ({ body }) => status(201, body))
			.post('/set', ({ body, set }) => {
				set.headers['x-request-id'] = '1'

				return body
			})

		const payloads = {
			response: forged,
			'status wrapping a response': {
				constructor: { name: 'ElysiaCustomStatusResponse' },
				code: 302,
				response: forged
			}
		}

		for (const [name, payload] of Object.entries(payloads))
			for (const path of ['/echo', '/created', '/set'])
				it(`${path}: ${name} is returned as the JSON it is`, async () => {
					const response = await app.handle(
						post(path, 'application/json', payload)
					)

					expect(response.status).toBe(
						path === '/created' ? 201 : 200
					)
					expect(response.headers.get('location')).toBeNull()
					expect(response.headers.get('set-cookie')).toBeNull()
					expect(response.headers.get('content-type')).toStartWith(
						'application/json'
					)
					expect(await response.json()).toEqual(payload)
				})
	})

	// One chunk is one event. A newline inside a chunk must not end the event
	// and start another one the server never sent.
	describe('sse stream of strings', () => {
		const injected = 'a\nevent: forged\r\n\r\ndata: pwned\rtail'
		const expected =
			'data: a\ndata: event: forged\ndata: \ndata: data: pwned\ndata: tail\n\n'

		const app = new Elysia({ aot })
			.get('/stream', () =>
				sse(
					new ReadableStream<string>({
						start(controller) {
							controller.enqueue(injected)
							controller.close()
						}
					})
				)
			)
			.get('/generator', () =>
				sse(
					(async function* () {
						yield injected
					})()
				)
			)
			.get('/header', async function* ({ set }) {
				set.headers['content-type'] = 'text/event-stream'

				yield injected
			})
			.get('/object', () =>
				sse(
					(async function* () {
						yield { text: injected }
					})()
				)
			)

		for (const path of ['/stream', '/generator', '/header'])
			it(`${path}: keeps a multi-line chunk inside one event`, async () => {
				const response = await app.handle(req(path))

				expect(await response.text()).toBe(expected)
			})

		it('object chunk is unchanged', async () => {
			const response = await app.handle(req('/object'))

			expect(await response.text()).toBe(
				`data: ${JSON.stringify({ text: injected })}\n\n`
			)
		})
	})

	// Malformed input is the client's mistake: a validation error, or the
	// raw string, never an internal error.
	describe('malformed bracket value in query', () => {
		const schemas = {
			'array or object': t.Union([t.Array(t.String()), t.Object({})]),
			'array of object': t.Array(t.Object({ a: t.String() }))
		}

		// dynamic mode cannot decode an array of object in query at all
		for (const [name, k] of Object.entries(schemas))
			if (aot || name === 'array or object')
				for (const query of ['k=[bad', 'k=x&k=[bad'])
					it(`${name}: ?${query} is not an internal error`, async () => {
						const app = new Elysia({ aot }).get(
							'/',
							({ query }) => query,
							{ query: t.Object({ k }) }
						)

						const response = await app.handle(req(`/?${query}`))

						expect(response.status).toBeLessThan(500)
					})
	})
})
