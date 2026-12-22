import { describe, expect, it } from 'bun:test'
import net from 'node:net'
import { Elysia, status } from '../../src'

// fetch always sends a well-formed Host, the socket sends what a client can
const raw = (
	port: number,
	path: string,
	host: string | null,
	version = '1.1'
) =>
	new Promise<{ status: number; body: string }>((resolve) => {
		const socket = net.connect(port, '127.0.0.1')
		let buffer = ''

		socket.on('connect', () =>
			socket.write(
				`GET ${path} HTTP/${version}\r\n` +
					(host === null ? '' : `Host: ${host}\r\n`) +
					`Connection: close\r\n\r\n`
			)
		)
		socket.on('data', (chunk) => (buffer += chunk.toString('latin1')))
		socket.on('close', () => {
			const [head = '', ...body] = buffer.split('\r\n\r\n')

			resolve({
				status: +(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? 0),
				body: body.join('\r\n\r\n')
			})
		})
		socket.on('error', () => {})
	})

const guard = {
	beforeHandle: ({ request }: { request: Request }) =>
		request.headers.get('authorization') === 'Bearer valid'
			? undefined
			: status(401, 'denied')
}

describe('routing', () => {
	// `context.path` is what an authorization hook compares against. It has
	// to be the path the request was routed with, whatever the client puts
	// in the Host header.
	describe.each([
		['default', {}],
		['standardHostname: false', { handler: { standardHostname: false } }],
		['aot: false', { aot: false }]
	] as const)('path does not depend on Host (%s)', (_, config) => {
		const hosts: [name: string, host: string | null, version?: string][] = [
			['example.com', 'example.com'],
			['a', 'a'],
			['a.b', 'a.b'],
			['a:1', 'a:1'],
			['empty', ''],
			['with userinfo', 'u@a.test'],
			['missing', null, '1.0']
		]

		for (const hook of ['beforeHandle', 'onRequest'] as const)
			for (const [name, host, version] of hosts)
				it(`${hook}: Host ${name}`, async () => {
					let seen: string | undefined

					const deny = ({ path }: { path: string }) => {
						seen = path

						if (path.startsWith('/private/'))
							return status(401, 'denied')
					}

					const app = new Elysia(config as any)

					if (hook === 'onRequest') app.onRequest(deny)

					app.get(
						'/private/:id',
						({ params }) => `secret:${params.id}`,
						hook === 'beforeHandle' ? { beforeHandle: deny } : {}
					).listen(0)

					try {
						const response = await raw(
							app.server!.port!,
							'/private/1',
							host,
							version
						)

						expect(response.body).not.toContain('secret')
						expect(response.status).toBe(401)
						expect(seen).toBe('/private/1')
					} finally {
						await app.stop(true)
					}
				})
	})

	it('routes a short host with app.handle', async () => {
		const app = new Elysia().get('/private/:id', ({ path }) => path)

		const response = await app.handle(new Request('http://a/private/1'))

		expect(await response.text()).toBe('/private/1')
	})

	// Registering a path again replaces the route. What was served before,
	// without any hook, must not keep being served next to the new one.
	describe('static response replaced by a handler', () => {
		const variants = {
			'same instance': () =>
				new Elysia()
					.get('/private', 'old')
					.get('/private', () => 'new', guard),
			'declared in a plugin': () =>
				new Elysia()
					.use(new Elysia().get('/private', 'old'))
					.get('/private', () => 'new', guard),
			'replaced by a plugin': () =>
				new Elysia()
					.get('/private', 'old')
					.use(new Elysia().get('/private', () => 'new', guard)),
			'replaced inside a guard': () =>
				new Elysia()
					.get('/private', 'old')
					.guard(guard, (app) => app.get('/private', () => 'new')),
			'other method': () =>
				new Elysia()
					.post('/private', 'old')
					.post('/private', () => 'new', guard)
		}

		for (const [name, build] of Object.entries(variants))
			it(name, async () => {
				const app = build().listen(0)
				const method = name === 'other method' ? 'POST' : 'GET'

				try {
					for (const path of ['/private', '/private/']) {
						const url = `http://localhost:${app.server!.port}${path}`

						const denied = await fetch(url, { method })
						expect(denied.status).toBe(401)
						expect(await denied.text()).toBe('denied')

						const allowed = await fetch(url, {
							method,
							headers: { authorization: 'Bearer valid' }
						})
						expect(await allowed.text()).toBe('new')
					}
				} finally {
					await app.stop(true)
				}
			})

		it('a static response that is not replaced is still served', async () => {
			const app = new Elysia()
				.get('/public', 'static')
				.get('/private', () => 'new', guard)
				.listen(0)

			try {
				const response = await fetch(
					`http://localhost:${app.server!.port}/public`
				)

				expect(await response.text()).toBe('static')
			} finally {
				await app.stop(true)
			}
		})
	})
})
