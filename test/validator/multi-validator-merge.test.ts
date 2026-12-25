import { afterEach, describe, expect, it } from 'bun:test'

import { t } from '../../src'
import { Validator } from '../../src/validator'

describe('MultiValidator array merging', () => {
	afterEach(() => {
		Validator.clear()
	})

	const answers = (value: unknown) =>
		({
			'~standard': {
				version: 1,
				vendor: 'test',
				validate: () => ({ value })
			}
		}) as any

	const merge = (value: unknown[], guard: unknown) =>
		(
			Validator.create(t.Array(t.Any()), {
				schemas: [answers(guard)]
			}) as any
		).From(value, 'body')

	// both members read the same list: joined, every item came twice
	it('merges two readings of one list item by item', () => {
		expect(merge([{ id: 1 }], [{ name: 'a' }])).toEqual([
			{ id: 1, name: 'a' }
		])
	})

	// copying the fields of an instance leaves its private ones behind
	it('keeps a class instance both members made whole', () => {
		class Money {
			#cents = 5

			get cents() {
				return this.#cents
			}
		}

		const [merged] = merge([new Money()], [new Money()])

		expect(merged.cents).toBe(5)
	})

	it("keeps the route's own list when the lengths differ", () => {
		expect(merge(['a', 'b', 'c'], ['from guard'])).toEqual(['a', 'b', 'c'])
	})
})
