import { describe, expect, it } from 'bun:test'
import { parseQuery, parseQueryFromURL } from '../../src/parse-query'
import { EmptyObject } from '../../src/utils'

// Differential parity for the ASCII fast loop in `parseQueryFromURL(..., multi = true)`
// against `parseQuery()` (`scanQuery` reference) and prototype safety checks.
describe('parseQueryFromURL multi-mode fast path parity', () => {
	const cases = [
		'',
		'a=1',
		'a=1&b=2&c=3',
		'a=1&a=2',
		'a=1&a=2&a=3',
		'flag',
		'flag&flag',
		'flag&flag=1&flag',
		'a=&b=&a=',
		'&a=1&&b=2&',
		'a=1=2&b==3',
		'k=a%20b&k=c+d',
		'a=1&a=2&b=x%2Fy',
		'__proto__=polluted&a=1',
		'constructor=1&toString=2&hasOwnProperty=3'
	]

	for (const qs of cases) {
		it(`matches scanQuery for ?${qs}`, () => {
			const url = qs ? `http://e.ly/path?${qs}` : 'http://e.ly/path'
			const fast = parseQueryFromURL(url, undefined, undefined, undefined, true)
			const ref = parseQuery(qs)

			expect(Object.getPrototypeOf(fast)).toBe(EmptyObject.prototype)
			expect(fast).toEqual(ref as any)
			expect(Object.keys(fast)).toEqual(Object.keys(ref))
		})
	}

	it('keeps single-value mode last-write-wins identical to prototype-safe object', () => {
		const res = parseQueryFromURL('http://e.ly/path?a=1&a=2&b=3')
		expect(Object.getPrototypeOf(res)).toBe(EmptyObject.prototype)
		expect(res).toEqual({ a: '2', b: '3' })
	})
})
