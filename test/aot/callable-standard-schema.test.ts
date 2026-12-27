import { describe, it, expect } from 'bun:test'
import { Elysia } from '../../src'
import {
	isStandardSchema,
	buildFrozenRouteValidator
} from '../../src/compile/handler/frozen-validator'

const standard = {
	version: 1 as const,
	vendor: 'repro',
	validate: (value: any) =>
		typeof value?.name === 'string'
			? { value }
			: { issues: [{ message: 'name must be a string' }] }
}

// ArkType-style: a callable object that carries `~standard`
const callable: any = Object.assign(() => {}, { '~standard': standard })
const plain: any = { '~standard': standard }

describe('Standard Schema detection accepts callable schemas', () => {
	it('only matches objects and functions that carry ~standard', () => {
		expect(isStandardSchema(plain)).toBe(true)
		expect(isStandardSchema(callable)).toBe(true)
		expect(isStandardSchema(() => {})).toBe(false)
		expect(isStandardSchema(null)).toBe(false)
	})

	it('freezes a route whose body is a callable Standard Schema', async () => {
		const app = new Elysia().post(
			'/u',
			{ body: callable } as any,
			({ body }: any) => body
		)

		const frozen = buildFrozenRouteValidator(
			{ body: callable } as any,
			app as any,
			'POST',
			'/u'
		)

		expect(frozen?.body?.constructor.name).toBe('StandardValidator')

		const post = (value: unknown) =>
			app.handle(
				new Request('http://localhost/u', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(value)
				})
			)

		const ok = await post({ name: 'x' })
		expect(ok.status).toBe(200)
		expect(await ok.json()).toEqual({ name: 'x' })
		expect((await post({ name: 1 })).status).toBe(422)
	})
})
