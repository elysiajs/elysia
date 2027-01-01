import { describe, expect, it } from 'bun:test'
import * as v from 'valibot'
import { StandardValidator, Validator } from '../../src/validator'

describe('Standard Schema Check', () => {
	it('rejects Valibot failures even when they retain a value', () => {
		const schema = v.object({ ok: v.boolean() })
		const value = { ok: 'not a boolean' }
		const result = schema['~standard'].validate(value)
		expect(result).toHaveProperty('value')
		expect(result).toHaveProperty('issues')

		const validator = new StandardValidator(schema)
		expect(validator.Check(value)).toBe(false)
		expect(validator.Errors(value)).not.toHaveLength(0)
		expect(validator.Check({ ok: true })).toBe(true)
	})

	it('rejects a failing Valibot member in a merged validator', () => {
		const validator = Validator.create(v.unknown(), {
			schemas: [v.boolean()]
		})

		expect(validator.Check('not a boolean')).toBe(false)
		expect(validator.Check(false)).toBe(true)
	})

	it('accepts a success result with an undefined issues property', () => {
		const schema = {
			'~standard': {
				version: 1,
				types: undefined,
				vendor: 'test',
				validate: (value: unknown) => ({ value, issues: undefined })
			}
		}

		expect(new StandardValidator(schema).Check(undefined)).toBe(true)
	})
})
