import { describe, expect, it } from 'bun:test'

import { Elysia } from '../../../src'

describe('set.headers written while a stream body runs', () => {
	it('keeps generator headers when two or more cookies are set', async () => {
		const app = new Elysia()
			.onBeforeHandle(({ cookie, query }) => {
				const count = Number(query.cookies)
				if (count >= 1) cookie.a.value = '1'
				if (count >= 2) cookie.b.value = '2'
			})
			.get('/', async function* ({ set }) {
				set.headers['content-type'] = 'application/x-ndjson'
				set.headers['x-custom'] = 'yes'
				yield '{"a":1}\n'
			})

		for (const count of [0, 1, 2]) {
			const response = await app.handle(
				new Request(`http://localhost/?cookies=${count}`)
			)
			expect(response.headers.get('content-type')).toBe(
				'application/x-ndjson'
			)
			expect(response.headers.get('x-custom')).toBe('yes')
			expect(response.headers.getSetCookie().length).toBe(count)
		}
	})
})
