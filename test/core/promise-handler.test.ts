import { describe, expect, it } from 'bun:test'

import { t } from '../../src'
import {
	aotReconstructHandle,
	jitHandle,
	precompileHandle,
	type Define
} from '../differential/lanes'

// a promised value is typed like an async handler that returns it, a response
// schema and the hooks used to get the Promise itself

const seen: unknown[] = []
const see = ({ responseValue }: any) => void seen.push(responseValue)

const cases: [string, Define, number, string, unknown[]?][] = [
	[
		'a response schema',
		(app: any) =>
			app.get(
				'/',
				{ response: t.Object({ a: t.Number() }) },
				Promise.resolve({ a: 1, secret: 2 })
			),
		200,
		'{"a":1}'
	],
	[
		'a response schema it breaks',
		(app: any) =>
			app.get('/', { response: t.String() }, Promise.resolve(1)),
		500,
		'"status":500'
	],
	[
		'afterHandle and mapResponse',
		(app: any) =>
			app.get(
				'/',
				{ afterHandle: see, mapResponse: see },
				Promise.resolve('ok')
			),
		200,
		'ok',
		['ok', 'ok']
	],
	[
		'a Response, more than once',
		(app: any) => app.get('/', Promise.resolve(new Response('ok'))),
		200,
		'ok'
	]
]

for (const factory of [jitHandle, precompileHandle, aotReconstructHandle])
	describe(`a promised handler value (${factory.id})`, () => {
		it.each(cases)('%s', async (_, define, status, body, observed) => {
			const lane = await factory.make(define)

			try {
				for (let i = 0; i < 2; i++) {
					seen.length = 0
					const response = await lane.handle(
						new Request('http://localhost/')
					)

					expect(response.status).toBe(status)
					expect(await response.text()).toContain(body)
					if (Array.isArray(observed)) expect(seen).toEqual(observed)
				}
			} finally {
				await lane.dispose()
			}
		})
	})
