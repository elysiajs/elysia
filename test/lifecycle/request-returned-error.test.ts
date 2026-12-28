import { describe, expect, it } from 'bun:test'
import { Elysia, HTTPError, status } from '../../src'
import { trace } from '../../src/plugin/trace'

class Limited extends HTTPError.id('LIMITED', 429) {}

describe('onRequest returning a pending HTTPError (#2037)', () => {
	for (const listen of [false, true])
		for (const traced of [false, true])
			it(`finalizes the error hook's response once (listen: ${listen}, trace: ${traced})`, async () => {
				const error = new Limited()
				const events: string[] = []
				const done = Promise.withResolvers<void>()
				let caught: unknown

				// Exercise the precompiled Bun route on the first request.
				const app = new Elysia({ precompile: true })
				if (traced)
					app.use(trace()).trace(({ onRequest }) =>
						onRequest(() => {})
					)

				app.onError(Limited, async (context) => {
					caught = context.error
					events.push(`error ${context.path}`)
					await Promise.resolve()
					return status(418, 'limited')
				})
					.onRequest(() => Promise.resolve(error))
					.onRequest(() => {
						events.push('next')
					})
					.onAfterResponse(({ set }) => {
						events.push(`after ${set.status}`)
						done.resolve()
					})
					.get('/items/:id', () => {
						events.push('route')
						return 'unreachable'
					})

				if (listen) app.listen({ hostname: '127.0.0.1', port: 0 })
				try {
					const response = listen
						? await fetch(new URL('/items/7', app.server!.url))
						: await app.handle('/items/7')

					expect(response.status).toBe(418)
					expect(await response.text()).toBe('limited')
					await done.promise
					expect(caught).toBe(error)
					expect(events).toEqual(['error /items/7', 'after 418'])
				} finally {
					if (listen) await app.stop(true)
				}
			})
})
