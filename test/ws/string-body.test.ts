import '../../src/compile/aot-capture'
import { afterEach, describe, it, expect } from 'bun:test'
import { Elysia, t } from '../../src'
import { websocket } from '../../src/plugin/websocket'
import { Compiled } from '../../src/compile/aot'
import { Validator } from '../../src/validator'
import { buildMode } from '../aot/_manifest'
import { newWebsocket, wsOpen, wsMessage, wsClosed } from './utils'
import { z } from 'zod'

// A text frame is parsed before the route sees it: `42` becomes a number,
// `{"a":1}` an object. A route that declares `body: t.String()` asked for the
// text itself, so parsing first makes it reject `42` and spends a
// `JSON.parse` on a frame nobody wanted as JSON. Declaring a string body is
// how a route opts out: the frame arrives as sent

const frames = [
	'42',
	'true',
	'null',
	'007',
	'-1.50',
	'{"a":1}',
	'[1,2]',
	'"quoted"',
	'plain'
]

const exchange = async (app: Elysia<any>, frame: string) => {
	const ws = newWebsocket(app.server!)
	await wsOpen(ws)

	const message = wsMessage(ws)
	ws.send(frame)
	const data = (await message).data as string

	await wsClosed(ws)

	return data
}

const describeBody = (body: unknown) =>
	`${Array.isArray(body) ? 'array' : body === null ? 'null' : typeof body}:${typeof body === 'string' ? body : JSON.stringify(body)}`

afterEach(() => {
	Compiled.clear()
	Validator.clear()
})

describe('WebSocket string body', () => {
	// frozen: the validator an AOT build captured decides the same way
	for (const mode of ['lazy', 'eager', 'frozen'])
		it(`hands a text frame to a string body as sent (${mode})`, async () => {
			const app = buildMode(
				mode,
				() =>
					new Elysia().use(websocket()).ws('/ws', {
						body: t.String(),
						message(ws, body) {
							ws.send(describeBody(body))
						}
					}) as any
			).listen(0)

			for (const frame of frames)
				expect(await exchange(app, frame)).toBe(`string:${frame}`)

			app.stop()
		})

	it('still validates the frame against the string schema', async () => {
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				body: t.String({ maxLength: 3 }),
				message(ws, body) {
					ws.send(describeBody(body))
				}
			})
			.listen(0)

		expect(await exchange(app, '42')).toBe('string:42')
		expect(JSON.parse(await exchange(app, '12345')).status).toBe(422)

		app.stop()
	})

	it('hands the frame as sent to a parse hook of a string body', async () => {
		const seen: string[] = []

		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				body: t.String(),
				parse(ws, body) {
					seen.push(describeBody(body))
				},
				message(ws, body) {
					ws.send(describeBody(body))
				}
			})
			.listen(0)

		expect(await exchange(app, '{"a":1}')).toBe('string:{"a":1}')
		expect(seen).toEqual(['string:{"a":1}'])

		app.stop()
	})

	it('follows a string body declared as a model name', async () => {
		const app = new Elysia()
			.use(websocket())
			.model({ text: t.String() })
			.ws('/ws', {
				body: 'text',
				message(ws, body) {
					ws.send(describeBody(body))
				}
			})
			.listen(0)

		expect(await exchange(app, '42')).toBe('string:42')
		expect(await exchange(app, '"quoted"')).toBe('string:"quoted"')

		app.stop()
	})

	// a Standard Schema does not say what it accepts before it runs, so its
	// frame is parsed like an undeclared one: `z.string()` still rejects `42`
	it('keeps parsing a frame for a Standard Schema string', async () => {
		const app = new Elysia()
			.use(websocket())
			.ws('/ws', {
				body: z.string(),
				message(ws, body) {
					ws.send(describeBody(body))
				}
			})
			.listen(0)

		expect(await exchange(app, 'plain')).toBe('string:plain')
		expect(await exchange(app, '"quoted"')).toBe('string:quoted')
		expect(JSON.parse(await exchange(app, '42')).status).toBe(422)

		app.stop()
	})

	it('keeps parsing a frame for any other body', async () => {
		const untyped = new Elysia()
			.use(websocket())
			.ws('/ws', {
				message(ws, body) {
					ws.send(describeBody(body))
				}
			})
			.listen(0)

		expect(await exchange(untyped, '42')).toBe('number:42')
		expect(await exchange(untyped, '{"a":1}')).toBe('object:{"a":1}')
		expect(await exchange(untyped, 'plain')).toBe('string:plain')

		untyped.stop()

		const typed = new Elysia()
			.use(websocket())
			.ws('/ws', {
				body: t.Object({ a: t.Number() }),
				message(ws, body) {
					ws.send(describeBody(body))
				}
			})
			.listen(0)

		expect(await exchange(typed, '{"a":1}')).toBe('object:{"a":1}')

		// a union may want the parsed value: only a plain string opts out
		const union = new Elysia()
			.use(websocket())
			.ws('/ws', {
				body: t.Union([t.String(), t.Number()]),
				message(ws, body) {
					ws.send(describeBody(body))
				}
			})
			.listen(0)

		expect(await exchange(union, '42')).toBe('number:42')

		typed.stop()
		union.stop()
	})
})
