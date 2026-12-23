import { describe, expect, it } from 'bun:test'

import { Elysia, t } from '../../src'
import { TypeBoxValidator } from '../../src/type/validator'
import { post, json } from '../utils'

describe('Sanitize', () => {
	it('sanitizes bodies whether additionalProperties is false or true', async () => {
		const sanitize = (value: unknown) =>
			typeof value === 'string' ? value.replaceAll('<', '&lt;') : value
		const app = new Elysia({ sanitize })
			.post(
				'/closed',
				{
					body: t.Object(
						{ value: t.String() },
						{ additionalProperties: false }
					)
				},
				({ body }) => body
			)
			.post(
				'/open',
				{
					body: t.Object(
						{ value: t.String() },
						{ additionalProperties: true }
					)
				},
				({ body }) => body
			)

		const responses = await Promise.all(
			['/closed', '/open'].map((path) =>
				app
					.handle(path, json({ value: '<script>' }))
					.then((x) => x.json())
			)
		)

		expect(responses).toEqual([
			{ value: '&lt;script>' },
			{ value: '&lt;script>' }
		])
	})

	it('FromAsync sanitizes a body with additionalProperties false', async () => {
		const validator = new TypeBoxValidator(
			t.Object({ value: t.String() }, { additionalProperties: false }),
			{
				sanitize: (value) =>
					typeof value === 'string'
						? value.replaceAll('<', '&lt;')
						: value
			}
		)

		await expect(
			validator.FromAsync({ value: '<script>' })
		).resolves.toEqual({
			value: '&lt;script>'
		})
	})

	it('handle single sanitize', async () => {
		const app = new Elysia({
			sanitize: (v) => (v === 'a' ? 'ok' : v)
		}).post(
			'/',
			{
				body: t.Object({
					a: t.String(),
					b: t.String(),
					c: t.String()
				})
			},
			({ body }) => body
		)

		const response = await app
			.handle(
				'/',
				json({
					a: 'a',
					b: 'b',
					c: 'c'
				})
			)
			.then((x) => x.json())

		expect(response).toEqual({ a: 'ok', b: 'b', c: 'c' })
	})

	it('multiple sanitize', async () => {
		const app = new Elysia({
			sanitize: [
				(v) => (v === 'a' ? 'ok' : v),
				(v) => (v === 'b' ? 'ok' : v)
			]
		}).post(
			'/',
			{
				body: t.Object({
					a: t.String(),
					b: t.String(),
					c: t.String()
				})
			},
			({ body }) => body
		)

		const response = await app
			.handle(
				'/',
				json({
					a: 'a',
					b: 'b',
					c: 'c'
				})
			)
			.then((x) => x.json())

		expect(response).toEqual({ a: 'ok', b: 'ok', c: 'c' })
	})

	it('handle sanitize in plugin from main', async () => {
		const plugin = new Elysia().post(
			'/',
			{
				body: t.Object({
					a: t.String(),
					b: t.String(),
					c: t.String()
				})
			},
			({ body }) => body
		)

		const app = new Elysia({
			sanitize: (v) => (v === 'a' ? 'ok' : v)
		}).use(plugin)

		const response = await app
			.handle(
				'/',
				json({
					a: 'a',
					b: 'b',
					c: 'c'
				})
			)
			.then((x) => x.json())

		expect(response).toEqual({ a: 'ok', b: 'b', c: 'c' })
	})

	// it was accepted and did nothing, XSS protection that is silently off
	it("sanitizes under normalize: 'typebox'", async () => {
		const app = new Elysia({
			normalize: 'typebox',
			sanitize: [(v) => v + '1', (v) => v + '2']
		}).post(
			'/',
			{
				body: t.Object({ a: t.String(), n: t.Numeric() }),
				response: t.Object({ a: t.String(), n: t.Number() })
			},
			({ body }) => body
		)

		const response = await app
			.handle('/', json({ a: 'x', n: '1', extra: 'x' }))
			.then((x) => x.json())

		expect(response).toEqual({ a: 'x1212', n: 1 })
	})

	// each matching pattern describes the value, so one that declares nothing
	// must not hide a string that another one declares
	it('escapes a string under any pattern its key matches', async () => {
		const app = new Elysia({ sanitize: (v) => v + '!' }).post(
			'/',
			{
				body: t.Object({
					labels: t.Unsafe<Record<string, unknown>>({
						type: 'object',
						patternProperties: {
							'^x-': t.Object({}, { additionalProperties: true }),
							'-name$': t.Object({ text: t.String() })
						},
						additionalProperties: false
					})
				})
			},
			({ body }) => body
		)

		const response = await app.handle(
			'/',
			json({ labels: { 'x-name': { text: 'a' } } })
		)

		expect(await response.json()).toEqual({
			labels: { 'x-name': { text: 'a!' } }
		})
	})

	it('handle top-level string', async () => {
		const app = new Elysia({
			sanitize: (v) => (v === 'a' ? 'ok' : v)
		}).post(
			'/',
			{
				body: t.String()
			},
			({ body }) => body
		)

		const response = await app
			.handle(
				new Request('http://localhost', {
					method: 'POST',
					headers: {
						'Content-Type': 'text/plain'
					},
					body: 'a'
				})
			)
			.then((x) => x.text())

		expect(response).toBe('ok')
	})
})
