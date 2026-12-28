import { Elysia } from '../../src'
import { describe, expect, it, spyOn } from 'bun:test'

// The drain only makes a Promise once a hook returns one: sync, async and
// failing hooks must still run one after another, deferred ones after them,
// derived values released last
describe('afterResponse drain', () => {
	it('keeps the order across sync, async and failing hooks', async () => {
		const order: string[] = []
		const { promise: done, resolve } = Promise.withResolvers<void>()
		const logged = spyOn(console, 'error').mockImplementation(() => {})

		const step = (name: string) => () => {
			order.push(name)
		}
		const slow = (name: string, fail?: boolean) => async () => {
			order.push(name)
			await Bun.sleep(1)
			order.push(`${name}:end`)
			if (fail) throw new Error(name)
		}

		const app = new Elysia()
			.derive(() => ({
				resource: {
					[Symbol.dispose]() {
						order.push('dispose')
						resolve()
					}
				}
			}))
			.onAfterResponse(step('sync'))
			.onAfterResponse(slow('async'))
			.onAfterResponse(() => {
				order.push('throw')
				throw new Error('throw')
			})
			.onAfterResponse(slow('reject', true))
			.onAfterResponse(step('last'))
			.get('/', ({ defer }) => {
				defer(slow('defer async'))
				defer(step('defer sync'))
				return 'ok'
			})

		try {
			await app.handle('/')
			await done

			expect(order).toEqual([
				'sync',
				'async',
				'async:end',
				'throw',
				'reject',
				'reject:end',
				'last',
				'defer async',
				'defer async:end',
				'defer sync',
				'dispose'
			])
			expect(logged.mock.calls.map(([e]) => e.message)).toEqual([
				'throw',
				'reject'
			])
		} finally {
			logged.mockRestore()
		}
	})
})
