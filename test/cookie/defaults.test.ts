import { describe, expect, it } from 'bun:test'

import { compileCookieConfig } from '../../src/cookie/config'
import { InvalidCookie } from '../../src/cookie/error'
import { serialize } from '../../src/cookie/lib'
import { buildCookieJar } from '../../src/cookie/utils'

describe('cookie defaults', () => {
	it('isolates mutable defaults between request jars', () => {
		const shared = new Date('2030-01-01T00:00:00.000Z')
		const config = compileCookieConfig(undefined, { expires: shared })

		const first = buildCookieJar(
			{ headers: {}, cookie: {} },
			{ session: 'a' },
			config
		) as any
		first.session.expires.setUTCFullYear(1999)

		const second = buildCookieJar(
			{ headers: {}, cookie: {} },
			{ session: 'b' },
			config
		) as any

		expect(second.session.expires.getUTCFullYear()).toBe(2030)
		expect(config.defaults.expires!.getUTCFullYear()).toBe(2030)
		expect(shared.getUTCFullYear()).toBe(2030)
	})

	it('isolates mutable defaults of a cookie the request did not send', () => {
		const shared = new Date('2030-01-01T00:00:00.000Z')
		const config = compileCookieConfig(undefined, { expires: shared })
		const jar = () =>
			buildCookieJar({ headers: {}, cookie: {} }, {}, config) as any

		jar().session.expires.setUTCFullYear(1999)

		expect(jar().session.expires.getUTCFullYear()).toBe(2030)
		expect(shared.getUTCFullYear()).toBe(2030)
	})

	// Options also come from env or JSON, where the type can't help. `Lax` was
	// dropped without a word, so the cookie went out with no protection
	it('writes SameSite and Priority in any casing', () => {
		for (const [sameSite, written] of [
			['Lax', 'Lax'],
			['STRICT', 'Strict'],
			['none', 'None'],
			[true, 'Strict']
		] as const)
			expect(
				serialize('a', 'b', { sameSite, priority: 'High' } as any)
			).toBe(`a=b; Priority=High; SameSite=${written}`)

		expect(serialize('a', 'b', { sameSite: false })).toBe('a=b')
	})

	it('refuses an attribute it can not write', () => {
		for (const options of [
			{ sameSite: 'laxx' },
			{ sameSite: 'constructor' },
			{ priority: 'urgent' },
			{ expires: new Date(NaN) }
		])
			expect(() => serialize('a', 'b', options as any)).toThrow(
				InvalidCookie
			)
	})

	it('merges app and route attributes with route values taking precedence', () => {
		const schema = { config: { path: '/route', httpOnly: false } }
		const config = compileCookieConfig(schema as any, {
			path: '/app',
			httpOnly: true,
			domain: 'example.com'
		})

		expect(config.defaults.path).toBe('/route')
		expect(config.defaults.httpOnly).toBe(false)
		expect(config.defaults.domain).toBe('example.com')
	})
})
