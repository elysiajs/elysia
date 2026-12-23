import { describe, expect, it } from 'bun:test'

import { t } from '../../src'
import {
	aotReconstructHandle,
	jitHandle,
	precompileHandle,
	type Define
} from '../differential/lanes'

// a query or path value is always a string: without the conversion that the
// keys of a t.Object get, no request could satisfy a record of numbers

const define: Define = (app: any) => {
	const echo = ({ query }: any) => query

	return app
		.get('/number', { query: t.Record(t.String(), t.Number()) }, echo)
		.get('/integer', { query: t.Record(t.String(), t.Integer()) }, echo)
		.get('/boolean', { query: t.Record(t.String(), t.Boolean()) }, echo)
		.get(
			'/ranged',
			{ query: t.Record(t.String(), t.Number({ minimum: 5 })) },
			echo
		)
		.get(
			'/params/:id',
			{ params: t.Record(t.String(), t.Number()) },
			({ params }: any) => params
		)
}

const cases: [path: string, status: number, body?: unknown][] = [
	['/number?a=1&b=2.5', 200, { a: 1, b: 2.5 }],
	['/number?a=x', 422],
	['/integer?a=1', 200, { a: 1 }],
	['/integer?a=1.5', 422],
	['/boolean?a=true&b=false', 200, { a: true, b: false }],
	['/ranged?a=5', 200, { a: 5 }],
	['/ranged?a=4', 422],
	['/params/1', 200, { id: 1 }],
	['/params/x', 422]
]

for (const factory of [jitHandle, precompileHandle, aotReconstructHandle])
	describe(`t.Record in query and params (${factory.id})`, () => {
		it.each(cases)('%s answers %i', async (path, status, body) => {
			const lane = await factory.make(define)

			try {
				const response = await lane.handle(
					new Request(`http://localhost${path}`)
				)

				expect(response.status).toBe(status)
				if (status === 200) expect(await response.json()).toEqual(body)
			} finally {
				await lane.dispose()
			}
		})
	})
