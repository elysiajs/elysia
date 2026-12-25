import { Elysia, ParseError, t } from '../../src'

import { afterEach, describe, expect, it } from 'bun:test'
import { post, json } from '../utils'
import { WebStandardAdapter } from '../../src/adapter/web-standard'
import { Compiled } from '../../src/compile/aot'
import { buildMode } from '../aot/_manifest'

describe('Parser', () => {
	it('handle onParse', async () => {
		const app = new Elysia()
			.onParse(({ contentType }) => {
				switch (contentType) {
					case 'application/Elysia':
						return 'A'
				}
			})
			.post('/', ({ body }) => body)

		const res = await app.handle(
			new Request('http://localhost/', {
				method: 'POST',
				body: ':D',
				headers: {
					'content-type': 'application/Elysia',
					'content-length': '2'
				}
			})
		)

		await expect(res.text()).resolves.toBe('A')
	})

	it('overwrite default parser', async () => {
		const app = new Elysia()
			.onParse(({ contentType }) => {
				switch (contentType) {
					case 'text/plain':
						return 'Overwrited'
				}
			})
			.post('/', ({ body }) => body)

		const res = await app.handle(
			new Request('http://localhost/', {
				method: 'POST',
				body: ':D',
				headers: {
					'content-type': 'text/plain',
					'content-length': '2'
				}
			})
		)

		await expect(res.text()).resolves.toBe('Overwrited')
	})

	it('parse x-www-form-urlencoded', async () => {
		const app = new Elysia().post('/', ({ body }) => body)

		const body = {
			username: 'salty aom',
			password: '12345678'
		}

		const res = await app.handle(
			new Request('http://localhost/', {
				method: 'POST',
				body: `username=${body.username}&password=${body.password}`,
				headers: {
					'content-type': 'application/x-www-form-urlencoded'
				}
			})
		)

		await expect(res.json()).resolves.toEqual(body)
	})

	it('does not parse application/xml as urlencoded', async () => {
		const app = new Elysia().post('/', ({ body }) => ({
			type: typeof body,
			isObject: !!body && typeof body === 'object'
		}))

		const res = (await app
			.handle(
				new Request('http://localhost/', {
					method: 'POST',
					body: '<root><a>1</a></root>',
					headers: { 'content-type': 'application/xml' }
				})
			)
			.then((r) => r.json())) as { type: string; isObject: boolean }

		expect(res.isObject).toBe(false)
	})

	it('parse with extra content-type attribute', async () => {
		const app = new Elysia().post('/', ({ body }) => body)

		const body = {
			username: 'salty aom',
			password: '12345678'
		}

		const res = await app.handle(
			new Request('http://localhost/', {
				method: 'POST',
				body: JSON.stringify(body),
				headers: {
					'content-type': 'application/json;charset=utf-8'
				}
			})
		)

		await expect(res.json()).resolves.toEqual(body)
	})

	it('inline parse', async () => {
		const app = new Elysia().post(
			'/',
			{
				parse({ request }) {
					return request.text().then(() => 'hi')
				}
			},
			({ body }) => body
		)

		const res = await app
			.handle(
				new Request('http://localhost/', {
					method: 'POST',
					body: 'ok',
					headers: {
						'Content-Type': 'application/json'
					}
				})
			)
			.then((x) => x.text())

		expect(res).toBe('hi')
	})

	it('map parser in order', async () => {
		let order = <string[]>[]

		const app = new Elysia()
			.onParse('global', ({ path }) => {
				order.push('A')
			})
			.onParse('global', ({ path }) => {
				order.push('B')
			})
			.post('/', ({ body }) => 'NOOP')

		const res = await app.handle('/', json({}))

		expect(order).toEqual(['A', 'B'])
	})

	it('inherits plugin', async () => {
		const plugin = new Elysia().onParse('global', () => 'Kozeki Ui')

		const app = new Elysia().use(plugin).post('/', ({ body }) => body)

		const res = await app.handle('/', json({})).then((t) => t.text())
		expect(res).toBe('Kozeki Ui')
	})

	it('not inherits plugin on local', async () => {
		const plugin = new Elysia().onParse(() => 'Kozeki Ui')

		const app = new Elysia().use(plugin).post('/', ({ body }) => body)

		const res = await app
			.handle('/', json({ name: 'Kozeki Ui' }))
			.then((t) => t.json())

		expect(res).toEqual({ name: 'Kozeki Ui' })
	})

	it('as global', async () => {
		const called = <string[]>[]

		const plugin = new Elysia()
			.onParse('global', ({ path }) => {
				called.push(path)
			})
			.post('/inner', () => 'NOOP')

		const app = new Elysia().use(plugin).post('/outer', () => 'NOOP')

		const res = await Promise.all([
			app.handle('/inner', json({})),
			app.handle('/outer', json({}))
		])

		expect(called).toEqual(['/inner', '/outer'])
	})

	it('as local', async () => {
		const called = <string[]>[]

		const plugin = new Elysia()
			.onParse('local', ({ path }) => {
				called.push(path)
			})
			.post('/inner', () => 'NOOP')

		const app = new Elysia().use(plugin).post('/outer', () => 'NOOP')

		const res = await Promise.all([
			app.handle('/inner', json({})),
			app.handle('/outer', json({}))
		])

		expect(called).toEqual(['/inner'])
	})

	it('support array', async () => {
		let total = 0

		const app = new Elysia()
			.onParse([
				() => {
					total++
				},
				() => {
					total++
				}
			])
			.post('/', ({ body }) => 'NOOP')

		const res = await app.handle('/', json({}))

		expect(total).toEqual(2)
	})

	it('handle type with validator with custom parse', async () => {
		const app = new Elysia().post(
			'/json',
			{
				body: t.Object({
					name: t.String()
				}),
				parse: [
					({ contentType }) => {
						if (contentType === 'custom') return { name: 'Mutsuki' }
					},
					'json'
				]
			},
			({ body: { name } }) => name
		)

		const [correct, incorrect, custom] = await Promise.all([
			app.handle('/json', json({ name: 'Aru' })).then((x) => x.text()),
			app
				.handle('/json', json({ school: 'Gehenna' }))
				.then((x) => x.status),
			app
				.handle(
					new Request('http://localhost/json', {
						method: 'POST',
						body: JSON.stringify({ name: 'Aru' }),
						headers: {
							'content-type': 'custom'
						}
					})
				)
				.then((x) => x.text())
		])

		expect(correct).toBe('Aru')
		expect(incorrect).toBe(422)
		expect(custom).toBe('Mutsuki')
	})

	it('handle name parser', async () => {
		const app = new Elysia().post(
			'/json',
			{
				parse: ['json']
			},
			({ body }) => body
		)

		const response = await app
			.handle(
				new Request('http://localhost:3000/json', {
					method: 'POST',
					body: JSON.stringify({ name: 'Aru' })
				})
			)
			.then((x) => x.json())

		expect(response).toEqual({ name: 'Aru' })
	})

	// a named parse hook is resolved from the parser table at compile time, so
	// registering .parser() before or after .onParse(name) must not matter
	for (const order of ['before', 'after'] as const)
		it(`resolve named onParse with parser registered ${order}`, async () => {
			const custom = ({ contentType, request }: any) =>
				contentType === 'application/elysia'
					? request.text().then((text: string) => 'custom:' + text)
					: undefined

			const app = (
				order === 'before'
					? new Elysia().parser('custom', custom).onParse('custom')
					: new Elysia().onParse('custom').parser('custom', custom)
			)
				.post('/', ({ body }) => body)
				.onParse('json')

			const response = await app.handle(
				new Request('http://localhost/', {
					method: 'POST',
					headers: { 'content-type': 'application/elysia' },
					body: 'hi'
				})
			)
			expect(response.status).toBe(200)
			expect(await response.text()).toBe('custom:hi')

			const json = await app.handle(post('/', { a: 1 }))
			expect(json.status).toBe(200)
			expect(await json.json()).toEqual({ a: 1 })
		})

	// a named parser is resolved against the plugin that registered it, not the
	// root's merged table: two plugins may reuse a name without the last one
	// hijacking the other's routes
	it('resolve named onParse against the registering plugin', async () => {
		const a = new Elysia({ name: 'a' })
			.parser('x', () => 'A')
			.onParse('x')
			.post('/a', ({ body }) => body)
		const b = new Elysia({ name: 'b' })
			.parser('x', () => 'B')
			.onParse('x')
			.post('/b', ({ body }) => body)

		const app = new Elysia().use(a).use(b)

		const send = (path: string) =>
			app.handle(
				new Request('http://localhost' + path, {
					method: 'POST',
					headers: { 'content-type': 'text/plain' },
					body: 'hi'
				})
			)

		expect(await (await send('/a')).text()).toBe('A')
		expect(await (await send('/b')).text()).toBe('B')
	})

	it('handle custom parser then fallback to named default', async () => {
		const app = new Elysia()
			.parser('custom', ({ contentType, request }) => {
				if (contentType.startsWith('application/x-elysia'))
					return { name: 'Eden' }
			})
			.post(
				'/json',
				{
					parse: ['custom', 'json']
				},
				({ body }) => body
			)

		const response = await Promise.all([
			app
				.handle(
					new Request('http://localhost:3000/json', {
						method: 'POST',
						body: JSON.stringify({ name: 'Aru' })
					})
				)
				.then((x) => x.json()),
			app
				.handle(
					new Request('http://localhost:3000/json', {
						method: 'POST',
						headers: {
							'content-type': 'application/x-elysia'
						},
						body: JSON.stringify({ name: 'Aru' })
					})
				)
				.then((x) => x.json())
		])

		expect(response).toEqual([{ name: 'Aru' }, { name: 'Eden' }])
	})

	it('handle custom parser then fallback to unknown', async () => {
		const app = new Elysia()
			.parser('custom', ({ contentType, request }) => {
				if (contentType.startsWith('application/x-elysia'))
					return { name: 'Eden' }
			})
			.post(
				'/json',
				{
					parse: ['custom']
				},
				({ body }) => body
			)

		const response = await Promise.all([
			app
				.handle(
					new Request('http://localhost:3000/json', {
						method: 'POST',
						headers: {
							'content-type': 'application/json'
						},
						body: JSON.stringify({ name: 'Aru' })
					})
				)
				.then((x) => x.json()),
			app
				.handle(
					new Request('http://localhost:3000/json', {
						method: 'POST',
						headers: {
							'content-type': 'application/x-elysia'
						},
						body: JSON.stringify({ name: 'Aru' })
					})
				)
				.then((x) => x.json())
		])

		expect(response).toEqual([{ name: 'Aru' }, { name: 'Eden' }])
	})

	it('infers context a named parser reads whether given as string or array', async () => {
		// `parse: 'x'` and `parse: ['x']` share one public type: both must have
		// the parser scanned, or the `headers`/`query` it reads stay unparsed
		const app = new Elysia()
			.parser('hdr', ({ headers, query }) => ({
				h: headers['x'],
				q: query.q
			}))
			.post('/string', { parse: 'hdr' }, ({ body }) => body)
			.post('/array', { parse: ['hdr'] }, ({ body }) => body)

		const send = (path: string) =>
			app
				.handle(
					new Request(`http://localhost${path}?q=1`, {
						method: 'POST',
						headers: { x: 'v' },
						body: 'a'
					})
				)
				.then((x) => x.json())

		const response = await Promise.all([send('/string'), send('/array')])

		expect(response).toEqual([
			{ h: 'v', q: '1' },
			{ h: 'v', q: '1' }
		])
	})

	it('handle parser from plugin', async () => {
		const plugin = new Elysia().parser(
			'custom',
			({ contentType, request }) => {
				if (contentType === 'application/x-elysia')
					return { name: 'Eden' }
			}
		)

		const app = new Elysia()
			.use(plugin)
			.parser('custom2', ({ contentType, request }) => {
				if (contentType === 'application/x-elysia-2')
					return { name: 'Pardofelis' }
			})
			.post(
				'/json',
				{
					parse: ['custom', 'custom2']
				},
				({ body }) => body
			)

		const response = await Promise.all([
			app
				.handle(
					new Request('http://localhost:3000/json', {
						method: 'POST',
						headers: {
							'content-type': 'application/json'
						},
						body: JSON.stringify({ name: 'Aru' })
					})
				)
				.then((x) => x.json()),
			app
				.handle(
					new Request('http://localhost:3000/json', {
						method: 'POST',
						headers: {
							'content-type': 'application/x-elysia'
						},
						body: JSON.stringify({ name: 'Aru' })
					})
				)
				.then((x) => x.json()),
			app
				.handle(
					new Request('http://localhost:3000/json', {
						method: 'POST',
						headers: {
							'content-type': 'application/x-elysia-2'
						},
						body: JSON.stringify({ name: 'Aru' })
					})
				)
				.then((x) => x.json())
		])

		expect(response).toEqual([
			{ name: 'Aru' },
			{ name: 'Eden' },
			{ name: 'Pardofelis' }
		])
	})

	it('honor explicit parser when schema contains File', async () => {
		const app = new Elysia().post(
			'/',
			{
				parse: 'json',
				body: t.Object({
					name: t.String(),
					file: t.Optional(t.File())
				})
			},
			({ body }) => body
		)

		const response = await app.handle(
			new Request('http://localhost/', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ name: 'Aru' })
			})
		)

		expect(response.status).toBe(200)
		await expect(response.json()).resolves.toEqual({ name: 'Aru' })
	})

	it('should get parse error', async () => {
		let parseError = false

		const app = new Elysia()
			.onError(({ error }) => {
				parseError = error instanceof ParseError
			})
			.post(
				'/',
				{
					body: t.Object({
						test: t.String()
					})
				},
				() => ''
			)

		await app.modules

		const response = await app.handle(
			new Request(`http://localhost`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: ''
			})
		)

		expect(parseError).toBe(true)
		expect(response.status).toBe(400)
	})

	it('scopes group() parse to the group, not sibling parent routes', async () => {
		const app = new Elysia()
			.post('/before', ({ body }) => body)
			.group('/g', (g) =>
				g
					.onParse(() => ({ hijacked: true }))
					.post('/x', ({ body }) => body)
			)
			.post('/after', ({ body }) => body)

		const call = (path: string) =>
			app
				.handle(
					new Request('http://localhost' + path, {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ real: 'payload' })
					})
				)
				.then((r) => r.json())

		await expect(call('/g/x')).resolves.toEqual({ hijacked: true })
		await expect(call('/before')).resolves.toEqual({ real: 'payload' })
		await expect(call('/after')).resolves.toEqual({ real: 'payload' })
	})
})

// lazy runs prewritten code, eager and frozen generated code
describe('a body route answers the same lazy, eager and frozen', () => {
	afterEach(() => Compiled.clear())

	const request = (
		body: string,
		length = `${body.length}`,
		type = 'application/json'
	) =>
		new Request('http://localhost/', {
			method: 'POST',
			body,
			headers: { 'content-type': type, 'content-length': length }
		})

	const answer = async (response: Response) => [
		response.status,
		await response.text()
	]

	for (const mode of ['lazy', 'eager', 'frozen'])
		describe(mode, () => {
			const serve = (
				handler: (context: any) => unknown,
				app = () => new Elysia()
			) => buildMode(mode, () => app().post('/', handler))

			it('leaves every other request to the full parser', async () => {
				const app = serve(({ body }) => ({ body, type: typeof body }))

				expect(
					await answer(await app.handle(request('{"a":1}')))
				).toEqual([200, '{"body":{"a":1},"type":"object"}'])
				expect(
					await answer(
						await app.handle(request('hi', '2', 'text/plain'))
					)
				).toEqual([200, '{"body":"hi","type":"string"}'])
				expect(
					await answer(await app.handle(request('', '0')))
				).toEqual([200, '{"type":"undefined"}'])

				const noLength = new Request('http://localhost/', {
					method: 'POST',
					headers: { 'content-type': 'application/json' }
				})
				expect(await answer(await app.handle(noLength))).toEqual([
					200,
					'{"type":"undefined"}'
				])
			})

			// `route` is a literal in the compiled code, not a linked name
			it('keeps the rest of the context', async () => {
				const app = serve(({ body, route, query, headers }) => ({
					body,
					route,
					query,
					type: headers['content-type']
				}))

				expect(await answer(await app.handle(request('[1]')))).toEqual([
					200,
					'{"body":[1],"route":"/","query":{},"type":"application/json"}'
				])

				const withHeaders = serve(({ body, headers }) => ({
					body,
					type: headers['content-type']
				}))
				expect(
					await answer(await withHeaders.handle(request('[1]')))
				).toEqual([200, '{"body":[1],"type":"application/json"}'])

				const routeOnly = serve(({ body, route }) => ({ body, route }))
				expect(
					await answer(await routeOnly.handle(request('[1]')))
				).toEqual([200, '{"body":[1],"route":"/"}'])
			})

			it('sends a returned or resolved error to the error pipeline', async () => {
				class Teapot extends Error {
					status = 418
				}

				for (const handler of [
					({ body }: any) => new Teapot(body.a),
					async ({ body }: any) => new Teapot(body.a),
					({ body }: any) => {
						throw new Teapot(body.a)
					}
				])
					expect(
						(await serve(handler).handle(request('{"a":"b"}')))
							.status
					).toBe(418)
			})

			it('awaits a returned error that is a thenable', async () => {
				const app = serve(({ body }) =>
					Object.assign(new Error('pending'), {
						then: (resolve: (value: unknown) => void) =>
							resolve(body)
					})
				)

				expect(
					await answer(await app.handle(request('{"a":1}')))
				).toEqual([200, '{"a":1}'])
			})

			it('reports a failed parse as ParseError', async () => {
				const failing = (parse: () => unknown) => () =>
					new Elysia({
						adapter: {
							...WebStandardAdapter,
							parse: {
								...WebStandardAdapter.parse,
								json: parse as any
							}
						}
					})

				for (const app of [
					undefined,
					failing(() => Promise.reject(new Error('rejected'))),
					failing(() => {
						throw new Error('thrown')
					})
				])
					expect(
						await (
							await serve(({ body }) => body, app).handle(
								request('{"a":')
							)
						).json()
					).toMatchObject({ status: 400, code: 'parse' })
			})

			it("reaches the route's own error hook", async () => {
				const app = buildMode(mode, () =>
					new Elysia({ abortSignal: false }).use(
						new Elysia({ name: 'plugin' })
							.onError(
								({ error }) =>
									`plugin ${error instanceof ParseError ? 'parse' : 'thrown'}`
							)
							.post('/', ({ body }) => {
								throw new Error(`${body}`)
							})
					)
				)

				expect(
					await (await app.handle(request('{"a":1}'))).text()
				).toBe('plugin thrown')
				expect(await (await app.handle(request('{"a":'))).text()).toBe(
					'plugin parse'
				)
			})
		})
})
