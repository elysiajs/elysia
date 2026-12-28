import { describe, expect, it } from 'bun:test'

import { status, t } from '../../src'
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
	],
	// copied for the hooks, a hidden `toJSON` is lost. Without one, it isn't
	[
		'an object with a hidden toJSON',
		(app: any) =>
			app.get(
				'/',
				Promise.resolve(
					Object.defineProperty({ a: 1 }, 'toJSON', {
						value: () => ({ b: 2 })
					})
				)
			),
		200,
		'{"b":2}'
	]
]

class Money {
	constructor(public amount: number) {}

	toJSON() {
		return `$${this.amount}`
	}
}

const price = () => ({ price: new Money(5) })

// every request resolves to one value, so a write has to stay in its request
const shared: [string, () => unknown][] = [
	['an object', price],
	[
		'an object without a prototype',
		() => Object.assign(Object.create(null), price())
	],
	['a status', () => status(201, price())]
]

const signIn = ({ responseValue, query }: any) => {
	if (query.user) (responseValue.response ?? responseValue).user = query.user
}

for (const factory of [jitHandle, precompileHandle, aotReconstructHandle])
	describe(`a promised handler value (${factory.id})`, () => {
		for (const hook of ['afterHandle', 'mapResponse', 'afterResponse'])
			it.each(shared)(
				`is not shared through a write in ${hook}, %s`,
				async (_, value) => {
					const lane = await factory.make((app: any) =>
						app.get(
							'/',
							{ [hook]: signIn },
							Promise.resolve(value())
						)
					)

					try {
						await lane.handle(
							new Request('http://localhost/?user=alice')
						)
						await Bun.sleep(1)

						const response = await lane.handle(
							new Request('http://localhost/')
						)
						expect(await response.json()).toEqual({ price: '$5' })
					} finally {
						await lane.dispose()
					}
				}
			)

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
