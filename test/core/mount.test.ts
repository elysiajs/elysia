import { describe, expect, it } from 'bun:test'

import { Elysia, t } from '../../src'

describe('Mount', () => {
	it('preserve request URL', async () => {
		const plugin = new Elysia().get('/', ({ request }) => request.url)

		const app = new Elysia().mount('/mount', plugin.handle)

		await expect(
			app
				.handle(new Request('http://elysiajs.com/mount/'))
				.then((x) => x.text())
		).resolves.toBe('http://elysiajs.com/')
	})

	it('preserve request URL with query', async () => {
		const plugin = new Elysia().get('/', ({ request }) => request.url)

		const app = new Elysia().mount('/mount', plugin.handle)

		await expect(
			app
				.handle(new Request('http://elysiajs.com/mount/?a=1'))
				.then((x) => x.text())
		).resolves.toBe('http://elysiajs.com/?a=1')
	})

	it('preserve body', async () => {
		const handler = async (req: Request) => {
			return new Response(await req.text())
		}

		const app = new Elysia()
			.mount('/mount', (req) => handler(req))
			.post('/not-mount', ({ body }) => body)

		const options = {
			method: 'POST',
			headers: {
				'content-type': 'text/plain'
			},
			body: 'sucrose'
		}

		const res = await Promise.all([
			app
				.handle(new Request('http://elysiajs.com/mount', options))
				.then((x) => x.text()),
			app
				.handle(new Request('http://elysiajs.com/not-mount', options))
				.then((x) => x.text())
		])

		expect(res).toEqual(['sucrose', 'sucrose'])
	})

	it('remove wildcard path', async () => {
		const app = new Elysia().mount('/v1/*', (request) => {
			return Response.json({
				path: request.url
			})
		})

		const response = await app
			.handle(new Request('http://localhost/v1/hello'))
			.then((x) => x.json())

		expect(response).toEqual({
			path: 'http://localhost/hello'
		})
	})

	it('preserve method', async () => {
		const app = new Elysia().mount((request) => {
			return Response.json({
				method: request.method,
				path: request.url
			})
		})

		const response = await app
			.handle(
				new Request('http://localhost/v1/hello', {
					method: 'PUT'
				})
			)
			.then((x) => x.json())

		expect(response).toEqual({
			method: 'PUT',
			path: 'http://localhost/v1/hello'
		})
	})

	// https://github.com/elysiajs/elysia/issues/1070
	it('preserve method with prefix', async () => {
		const app = new Elysia().mount('/v1/*', (request) => {
			return Response.json({
				method: request.method,
				path: request.url
			})
		})

		const response = await app
			.handle(
				new Request('http://localhost/v1/hello', {
					method: 'PUT'
				})
			)
			.then((x) => x.json())

		expect(response).toEqual({
			method: 'PUT',
			path: 'http://localhost/hello'
		})
	})

	it('preserve headers', async () => {
		const app = new Elysia().mount((request) => {
			return Response.json(request.headers.toJSON())
		})

		const response = await app
			.handle(
				new Request('http://localhost/v1/hello', {
					method: 'PUT',
					headers: {
						'x-test': 'test'
					}
				})
			)
			.then((x) => x.json())

		expect(response).toEqual({
			'x-test': 'test'
		})
	})

	it('without prefix - strips mount path', async () => {
		const app = new Elysia().mount('/sdk/problems-domain', (request) => {
			return Response.json({ path: new URL(request.url).pathname })
		})

		const response = await app
			.handle(
				new Request('http://localhost/sdk/problems-domain/problems')
			)
			.then((x) => x.json() as Promise<{ path: string }>)

		expect(response.path).toBe('/problems')
	})

	it('with prefix - should strip both prefix and mount path', async () => {
		const sdkApp = new Elysia({ prefix: '/sdk' }).mount(
			'/problems-domain',
			(request) => {
				return Response.json({ path: new URL(request.url).pathname })
			}
		)

		const app = new Elysia().use(sdkApp)

		const response = await app
			.handle(
				new Request('http://localhost/sdk/problems-domain/problems')
			)
			.then((x) => x.json() as Promise<{ path: string }>)

		expect(response.path).toBe('/problems')
	})

	it('handle body', async () => {
		const app = new Elysia().mount('/api', async (request) =>
			Response.json(await request.json())
		)

		const response = await app
			.handle(
				new Request('http://localhost/api', {
					method: 'POST',
					headers: {
						'content-type': 'application/json'
					},
					body: JSON.stringify({ message: 'hello world' })
				})
			)

			.then((x) => x.json())

		expect(response).toEqual({
			message: 'hello world'
		})
	})

	it('preserve set-cookie headers from Response with CORS', async () => {
		const handler = async () => {
			const headers = new Headers()
			headers.set('location', '/redirect')
			headers.append('set-cookie', 'session=abc123; Path=/; HttpOnly')
			headers.append('set-cookie', 'token=xyz789; Path=/; Secure')

			return new Response('OK', {
				status: 302,
				headers
			})
		}

		const app = new Elysia()
			.use((app) =>
				app.onBeforeHandle(({ set }) => {
					set.headers['access-control-allow-origin'] = '*'
				})
			)
			.mount('/auth', handler)

		const response = await app.handle(
			new Request('http://localhost/auth/login', {
				method: 'POST'
			})
		)

		const cookies = response.headers.getSetCookie()
		expect(cookies).toHaveLength(2)
		expect(cookies).toContain('session=abc123; Path=/; HttpOnly')
		expect(cookies).toContain('token=xyz789; Path=/; Secure')
		expect(response.status).toBe(302)
		expect(response.headers.get('location')).toBe('/redirect')
	})

	const forwarded = (request: Request) =>
		Response.json({ path: new URL(request.url).pathname })

	it('strips the final path when the mounting instance is later prefixed', async () => {
		const plugin = new Elysia().mount('/m', forwarded)
		const app = new Elysia({ prefix: '/parent' }).use(plugin)

		const path = await app
			.handle(new Request('http://localhost/parent/m/foo'))
			.then((x) => x.json() as Promise<{ path: string }>)
			.then((x) => x.path)

		expect(path).toBe('/foo')
	})

	it('strips a mount path that lacks a leading slash', async () => {
		const app = new Elysia().mount('m', forwarded)

		const path = await app
			.handle(new Request('http://localhost/m/foo'))
			.then((x) => x.json() as Promise<{ path: string }>)
			.then((x) => x.path)

		expect(path).toBe('/foo')
	})

	it('strips a non-ASCII mount path by its encoded length', async () => {
		const app = new Elysia().mount('/café', forwarded)

		const path = await app
			.handle(new Request('http://localhost/caf%C3%A9/x'))
			.then((x) => x.json() as Promise<{ path: string }>)
			.then((x) => x.path)

		expect(path).toBe('/x')
	})

	it('keeps a non-ASCII mount root encoded-length-correct under a later prefix', async () => {
		const plugin = new Elysia().mount('/café', forwarded)
		const app = new Elysia({ prefix: '/parent' }).use(plugin)

		const path = await app
			.handle(new Request('http://localhost/parent/caf%C3%A9/x'))
			.then((x) => x.json() as Promise<{ path: string }>)
			.then((x) => x.path)

		expect(path).toBe('/x')
	})

	it('forwards the sub-path with its original encoding preserved', async () => {
		const app = new Elysia().mount('/m', forwarded)

		const path = await app
			.handle(new Request('http://localhost/m/a%2Fb'))
			.then((x) => x.json() as Promise<{ path: string }>)
			.then((x) => x.path)

		expect(path).toBe('/a%2Fb')
	})

	it('strips the prefix from a root mount used under a prefixed parent', async () => {
		const plugin = new Elysia().mount('/', forwarded)
		const app = new Elysia({ prefix: '/api' }).use(plugin)

		const path = await app
			.handle(new Request('http://localhost/api/foo'))
			.then((x) => x.json() as Promise<{ path: string }>)
			.then((x) => x.path)

		expect(path).toBe('/foo')
	})

	// A mounted app (an auth handler per tenant) routes on the sub-path it is
	// given. Below a param the root was cut by the length of the pattern
	// (`/:tenant/auth`), so the sub-path was right only for a value exactly as
	// long as the param's name
	describe('below a path with a param', () => {
		const paths = async (app: Elysia, requests: string[]) => {
			const out: string[] = []
			for (const request of requests)
				out.push(
					await app
						.handle(new Request(`http://localhost${request}`))
						.then((x) => x.json() as Promise<{ path: string }>)
						.then((x) => x.path)
				)

			return out
		}

		it('strips a group param of any length', async () => {
			const app = new Elysia().group('/:tenant', (group) =>
				group.mount('/auth', forwarded)
			)

			expect(
				await paths(app, [
					// shorter than, as long as and longer than `:tenant`
					'/a/auth/sign-in',
					'/tenants/auth/sign-in',
					'/acme-corporation/auth/sign-in',
					'/acme/auth',
					'/acme/auth/'
				])
			).toEqual(['/sign-in', '/sign-in', '/sign-in', '/', '/'])
		})

		it('strips an instance prefix param', async () => {
			const app = new Elysia().use(
				new Elysia({ prefix: '/org/:org' }).mount('/auth', forwarded)
			)

			expect(
				await paths(app, [
					'/org/a/auth/sign-in/x',
					'/org/acme-corporation/auth/sign-in/x'
				])
			).toEqual(['/sign-in/x', '/sign-in/x'])
		})

		it('strips a param in the mount path itself', async () => {
			const app = new Elysia().mount('/files/:bucket', forwarded)

			expect(
				await paths(app, ['/files/p/a.png', '/files/photos/a.png'])
			).toEqual(['/a.png', '/a.png'])
		})

		it('counts an encoded slash in a param value as part of the value', async () => {
			const app = new Elysia().group('/:tenant', (group) =>
				group.mount('/auth', forwarded)
			)

			expect(await paths(app, ['/a%2Fb%20c/auth/a%2Fb'])).toEqual([
				'/a%2Fb'
			])
		})

		it('strips an optional param only when the request has it', async () => {
			const app = new Elysia().group('/:tenant?', (group) =>
				group.mount('/auth', forwarded)
			)

			expect(
				await paths(app, [
					'/acme/auth/sign-in',
					'/auth/sign-in',
					// the router takes the first `auth` as the static segment
					'/auth/auth/sign-in'
				])
			).toEqual(['/sign-in', '/sign-in', '/auth/sign-in'])
		})

		// params can't tell which segments the request has
		it.each([
			[
				'a schema default',
				(app: any) =>
					app.guard({
						params: t.Object({
							tenant: t.String({ default: 'main' })
						})
					})
			],
			[
				'a transform',
				(app: any) =>
					app.onTransform(({ params }: any) => {
						params.tenant ??= 'main'
					})
			],
			[
				'a schema that drops it',
				(app: any) => app.guard({ params: t.Object({}) })
			]
		])('strips an optional param next to %s', async (_, guard) => {
			const app = guard(new Elysia()).group('/:tenant?', (group: any) =>
				group.mount('/auth', forwarded)
			)

			expect(
				await paths(app, [
					'/acme/auth/sign-in/deep',
					'/auth/sign-in/deep',
					// a tenant whose name starts like the mounted path
					'/authors/auth/sign-in'
				])
			).toEqual(['/sign-in/deep', '/sign-in/deep', '/sign-in'])
		})

		it('gives an optional param at the end of the path its segment', async () => {
			const app = new Elysia().mount('/files/:bucket?', forwarded)

			expect(
				await paths(app, ['/files', '/files/b', '/files/b/a.png'])
			).toEqual(['/', '/', '/a.png'])
		})

		it('lets a mounted Elysia app route below a param', async () => {
			const auth = new Elysia().get('/sign-in', () => 'signed in')
			const app = new Elysia().group('/:tenant', (group) =>
				group.mount('/auth', auth.fetch)
			)

			const response = await app.handle(
				new Request('http://localhost/umbrella/auth/sign-in')
			)

			expect([response.status, await response.text()]).toEqual([
				200,
				'signed in'
			])
		})

		it('strips the same way on every request over a socket', async () => {
			const app = new Elysia()
				.group('/:tenant', (group) =>
					group.mount(
						'/auth',
						(request) => new Response(new URL(request.url).pathname)
					)
				)
				.listen(0)

			try {
				// the first request takes the JS lane, the second Bun's router
				for (let i = 0; i < 2; i++)
					expect(
						await fetch(
							`http://localhost:${app.server!.port}/acme-corporation/auth/sign-in`
						).then((x) => x.text())
					).toBe('/sign-in')
			} finally {
				await app.stop(true)
			}
		})
	})
})
