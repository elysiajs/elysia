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
})
