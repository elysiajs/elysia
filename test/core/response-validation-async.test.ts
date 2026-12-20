import { Elysia, t } from '../../src'

import { describe, expect, it } from 'bun:test'
import { req } from '../utils'

describe('Response validation with a promise returned from a variable', () => {
	it('awaits the handler result before validating it', async () => {
		const load = async () => ({ owner: 'me' })

		// Built with Function so the handler source keeps the
		// `return owner` shape a transpiler might otherwise rewrite
		// into `return load()`, which would hide the bug.
		const handler = new Function(
			'load',
			'return function () { const owner = load(); return owner }'
		)(load)

		const app = new Elysia().get('/', handler, {
			response: t.Object({ owner: t.String() })
		})

		const res = await app.handle(req('/'))

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ owner: 'me' })
	})

	it('still validates a plain synchronous return value', async () => {
		const app = new Elysia().get('/', () => ({ owner: 'me' }), {
			response: t.Object({ owner: t.String() })
		})

		const res = await app.handle(req('/'))

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ owner: 'me' })
	})

	// A static (non-function) handler leaves isAsyncHandler false, while
	// the afterHandle sites emit `await` whenever a response validator is
	// set. The composed handler must be async in that case too, otherwise
	// route compilation throws a SyntaxError.
	it('compiles a static promise handler with a returning sync afterHandle', async () => {
		const app = new Elysia()
			.onAfterHandle(() => 'ok')
			.get('/', Promise.resolve('hi') as any, {
				response: t.String()
			})

		const res = await app.handle(req('/'))

		expect(res.status).toBe(200)
		expect(await res.text()).toBe('ok')
	})

	it('responds instead of failing to compile with a non-returning sync afterHandle', async () => {
		const app = new Elysia()
			.onAfterHandle(() => {})
			.get('/', Promise.resolve('hi') as any, {
				response: t.String()
			})

		// The static promise itself is not awaited, so response
		// validation rejects it. The regression being covered is that
		// the route compiles and responds at all.
		const res = await app.handle(req('/'))

		expect(res.status).toBe(422)
	})
})
