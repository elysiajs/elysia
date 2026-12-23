import { describe, expect, it } from 'bun:test'

import { Elysia, NotFound, status } from '../../../src'

const req = (path: string) => new Request(`http://localhost${path}`)

class CustomError extends Error {
	readonly kind = 'custom'

	constructor(message: string) {
		super(message)
	}
}

class ChildError extends CustomError {
	readonly child = true
}

class OtherError extends Error {
	readonly kind = 'other'

	constructor(message: string) {
		super(message)
	}
}

describe('error handlers', () => {
	it('runs only the handler registered for the error class', async () => {
		const app = new Elysia()
			.onError(CustomError, () => 'custom')
			.onError(OtherError, () => 'other')
			.get('/custom', () => {
				throw new CustomError('A')
			})
			.get('/other', () => {
				throw new OtherError('B')
			})

		await expect(app.handle('/custom').then((x) => x.text())).resolves.toBe(
			'custom'
		)
		await expect(app.handle('/other').then((x) => x.text())).resolves.toBe(
			'other'
		)
	})

	it('maps status() returned by an error handler', async () => {
		const app = new Elysia()
			.onError(CustomError, ({ error }) => status(418, error.message))
			.get('/', () => {
				throw new CustomError('A')
			})

		const response = await app.handle('/')

		expect(response.status).toBe(418)
		await expect(response.text()).resolves.toBe('A')
	})

	it('routes a returned error through its handler', async () => {
		const app = new Elysia()
			.onError(CustomError, ({ error }) => status(418, error.message))
			.get('/', () => new CustomError('A'))

		const response = await app.handle('/')

		expect(response.status).toBe(418)
		await expect(response.text()).resolves.toBe('A')
	})

	it('skips afterHandle when a route returns an error', async () => {
		let ranAfterHandle = false

		const app = new Elysia()
			.onError(CustomError, ({ error }) => status(418, error.message))
			.get(
				'/',
				{
					afterHandle: () => {
						ranAfterHandle = true
					}
				},
				() => new CustomError('A')
			)

		const response = await app.handle('/')

		expect(response.status).toBe(418)
		expect(ranAfterHandle).toBe(false)
	})

	it('routes an error returned by an async handler', async () => {
		const app = new Elysia()
			.onError(CustomError, ({ error }) => status(418, error.message))
			.get('/', async () => new CustomError('A'))

		const response = await app.handle('/')

		expect(response.status).toBe(418)
		await expect(response.text()).resolves.toBe('A')
	})

	it('routes a static error value through its handler', async () => {
		const app = new Elysia()
			.onError(CustomError, ({ error }) => status(418, error.message))
			.get('/', new CustomError('A'))

		const response = await app.handle('/')

		expect(response.status).toBe(418)
		await expect(response.text()).resolves.toBe('A')
	})

	it('maps an unregistered returned error to 500 problem details', async () => {
		const app = new Elysia().get('/', () => new Error('oops'))

		const response = await app.handle('/')

		expect(response.status).toBe(500)
		await expect(response.json()).resolves.toMatchObject({
			type: 'internal-server-error',
			title: 'Internal Server Error',
			status: 500,
			detail: 'oops'
		})
	})

	it('maps a promised error from a synchronous route', async () => {
		const app = new Elysia().get('/', () =>
			Promise.resolve(new Error('oops'))
		)

		const response = await app.handle('/')

		expect(response.status).toBe(500)
		await expect(response.json()).resolves.toMatchObject({
			type: 'internal-server-error',
			title: 'Internal Server Error',
			status: 500,
			detail: 'oops'
		})
	})

	it('runs matching superclass handlers in registration order', async () => {
		const parentFirst = new Elysia()
			.onError(CustomError, () => 'parent')
			.onError(ChildError, () => 'child')
			.get('/', () => {
				throw new ChildError('A')
			})

		const childFirst = new Elysia()
			.onError(ChildError, () => 'child')
			.onError(CustomError, () => 'parent')
			.get('/', () => {
				throw new ChildError('A')
			})

		await expect(
			parentFirst.handle('/').then((x) => x.text())
		).resolves.toBe('parent')
		await expect(
			childFirst.handle('/').then((x) => x.text())
		).resolves.toBe('child')
	})

	it('falls through when an error handler returns undefined', async () => {
		const app = new Elysia()
			.onError(ChildError, () => {})
			.onError(CustomError, () => 'parent')
			.get('/', () => {
				throw new ChildError('A')
			})

		await expect(app.handle('/').then((x) => x.text())).resolves.toBe(
			'parent'
		)
	})

	it("uses the error's declared status for plain handler returns", async () => {
		const app = new Elysia()
			.onError(NotFound, ({ error }) => error.message)
			.get('/', () => {
				throw new NotFound()
			})

		const response = await app.handle('/')

		expect(response.status).toBe(404)
		await expect(response.text()).resolves.toBe('Not Found')
	})

	it('applies plugin error handlers according to their scope', async () => {
		const handler = () => 'handled'

		const local = new Elysia().onError(CustomError, handler)
		const plugin = new Elysia().onError('plugin', CustomError, handler)
		const global = new Elysia().onError('global', CustomError, handler)

		const route = () => {
			throw new CustomError('A')
		}

		const fromLocal = new Elysia().use(local).get('/', route)
		const fromPlugin = new Elysia().use(plugin).get('/', route)
		const fromPluginDeep = new Elysia()
			.use(new Elysia().use(plugin))
			.get('/', route)
		const fromGlobalDeep = new Elysia()
			.use(new Elysia().use(global))
			.get('/', route)

		await expect(
			fromLocal.handle('/').then((x) => x.json())
		).resolves.toMatchObject({ status: 500, detail: 'A' })
		await expect(
			fromPlugin.handle('/').then((x) => x.text())
		).resolves.toBe('handled')
		await expect(
			fromPluginDeep.handle('/').then((x) => x.json())
		).resolves.toMatchObject({ status: 500, detail: 'A' })
		await expect(
			fromGlobalDeep.handle('/').then((x) => x.text())
		).resolves.toBe('handled')
	})

	it('supports narrowing a catch-all handler with instanceof', async () => {
		const app = new Elysia()
			.onError(({ error }) => {
				if (error instanceof CustomError) return 'custom'
			})
			.get('/custom', () => {
				throw new CustomError('A')
			})
			.get('/plain', () => {
				throw new Error('plain')
			})

		await expect(app.handle('/custom').then((x) => x.text())).resolves.toBe(
			'custom'
		)

		const plain = await app.handle('/plain')

		expect(plain.status).toBe(500)
		await expect(plain.json()).resolves.toMatchObject({
			type: 'internal-server-error',
			status: 500,
			detail: 'plain'
		})
	})

	it('instance-level onError does not clobber route-level error handler', async () => {
		const plugin = new Elysia()
			.onError(() => {})
			.get(
				'/boom',
				{
					error: () => new Response('mapped', { status: 418 })
				},
				() => {
					throw new Error('SECRET_INTERNAL_DETAIL')
				}
			)

		const app = new Elysia().use(plugin)
		const res = await app.handle('/boom')

		expect(res.status).toBe(418)
		await expect(res.text()).resolves.toBe('mapped')
	})

	// 206 would tell a video player or a download manager that the failed
	// request worked (RFC 9110 14.2: Range applies only to what would be a 200)
	it('onError maps a Blob response and keeps its status under Range', async () => {
		const app = new Elysia()
			.onError(() => new Blob(['error-asset'], { type: 'text/plain' }))
			.get('/boom', () => {
				throw new Error('x')
			})

		const res = await app.handle('/boom')
		expect(res.status).toBe(500)
		await expect(res.text()).resolves.toBe('error-asset')

		const ranged = await app.handle(
			new Request('http://localhost/boom', {
				headers: { range: 'bytes=0-3' }
			})
		)
		expect(ranged.status).toBe(500)
		await expect(ranged.text()).resolves.toBe('error-asset')
	})
})
