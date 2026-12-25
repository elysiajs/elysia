import { Elysia } from '../../src'
import { trace } from '../../src/plugin/trace'
import { describe, expect, it } from 'bun:test'

// A span makes its `end` / `error` promises on first read: whenever that read
// happens, before or after the span ended, it must settle to the same values
describe('trace span promises', () => {
	const failure = new Error('declined')

	const collect = async (read: 'before' | 'after') => {
		const seen: Record<string, unknown> = {}
		const late: (() => void)[] = []
		const { promise: done, resolve } = Promise.withResolvers<void>()

		const app = new Elysia()
			.use(trace())
			.trace(({ onBeforeHandle, onAfterResponse }) => {
				onBeforeHandle((phase) => {
					phase.onEvent((child) => {
						const settle = async () => {
							seen[child.name] = {
								index: child.index,
								end: await child.end,
								stop: await child.onStop(),
								error: await child.error
							}
						}

						// `onStop` makes the `end` promise too: a late read
						// must be the first touch of the span
						if (read === 'after') late.push(settle)
						else {
							settle()
							child.onStop((detail) => {
								seen[child.name + ':detail'] = detail
							})
						}
					})
					phase.onStop(({ error }) => {
						seen.group = error
						for (const settle of late) settle()
					})
				})
				onAfterResponse(({ onStop }) => {
					onStop(() => resolve())
				})
			})
			.onError(() => 'handled')
			.get(
				'/',
				{
					beforeHandle: [
						function pass() {},
						function fail() {
							return failure as any
						}
					]
				},
				() => 'a'
			)

		await app.handle('/')
		await done
		await Bun.sleep(1)

		return seen as Record<string, any>
	}

	it.each(['before', 'after'] as const)(
		'settles a child read %s it ended',
		async (read) => {
			const seen = await collect(read)

			for (const [index, name, error] of [
				[0, 'pass', null],
				[1, 'fail', failure]
			] as const) {
				const { end, stop, ...rest } = seen[name]
				expect(rest).toEqual({ index, error })
				expect(end).toBeGreaterThan(0)
				expect(stop).toBe(end)

				const detail = seen[`${name}:detail`]
				if (read === 'before') {
					expect(detail).toMatchObject({ end, error })
					expect(detail.elapsed).toBeGreaterThanOrEqual(0)
				}
			}

			// a returned child error is the group's
			expect(seen.group).toBe(failure)
		}
	)

	it('exposes the same members on a phase and its child', async () => {
		let keys: string[][] = []

		await new Elysia()
			.use(trace())
			.trace(({ onBeforeHandle }) => {
				onBeforeHandle((phase) => {
					keys.push(Object.keys(phase).sort())
					phase.onEvent((child) => {
						keys.push(Object.keys(child).sort())
					})
				})
			})
			.get('/', { beforeHandle: () => {} }, () => 'a')
			.handle('/')

		const shared = [
			'begin',
			'end',
			'error',
			'event',
			'id',
			'name',
			'onStop'
		]
		expect(keys).toEqual([
			[...shared, 'onEvent', 'total'].sort(),
			[...shared, 'index'].sort()
		])
	})

	it('keeps a falsy thrown value as the error', async () => {
		const { promise, resolve } = Promise.withResolvers<unknown>()

		await new Elysia()
			.use(trace())
			.trace(({ onHandle }) => {
				onHandle(({ onStop }) => {
					onStop(({ error }) => resolve(error))
				})
			})
			.onError(() => 'handled')
			.get('/', () => {
				throw 0
			})
			.handle('/')

		expect(await promise).toBe(0)
	})
})
