import { afterAll, describe, expect, it } from 'bun:test'

import { Elysia } from '../../src'
import { sucrose } from '../../src/sucrose'

// `defer(fn)` hands `fn` the same context an `afterResponse` hook gets. What the
// handler itself never read was not parsed, so an access log lost its data

type Entry = Record<string, unknown>

const entries: Entry[] = []
const log = ({ query, headers, body, route, path }: any) => {
	entries.push({ a: query?.a, user: headers?.['x-user'], body, route, path })
}
const later = [log]

const raw = (source: string) => new Function('log', `return ${source}`)(log)

// strings, because the transpiler rewrites a function's source
const handlers: Record<string, string> = {
	named: `({ defer }) => { defer(log); return 'ok' }`,
	member: `(c) => { c.defer(log); return 'ok' }`,
	inline: `({ defer }) => { defer((c) => log(c)); return 'ok' }`,
	destructured: `({ defer }) => {
		defer(({ query, headers, body, route, path }) =>
			log({ query, headers, body, route, path })
		)
		return 'ok'
	}`,
	async: `({ defer }) => {
		defer(async ({ query, headers, body, route, path }) => {
			await 0
			log({ query, headers, body, route, path })
		})
		return 'ok'
	}`,
	'function expression': `({ defer }) => {
		defer(function (c) { log(c) })
		return 'ok'
	}`,
	conditional: `({ defer }) => { defer(true ? log : () => {}); return 'ok' }`,
	wrapped: `({ defer }) => {
		defer(((fn) => (c) => fn(c))(log))
		return 'ok'
	}`,
	renamed: `({ defer: after }) => { after(log); return 'ok' }`,
	stored: `(c) => { const after = c.defer; after(log); return 'ok' }`,
	'handed to a helper': `({ defer }) => {
		const audit = ({ defer }) => defer(log)
		audit({ defer })
		return 'ok'
	}`,
	'by a quoted key': `(c) => { c['defer'](log); return 'ok' }`,
	'second of two': `({ defer }) => {
		defer(() => {})
		defer((c) => log(c))
		return 'ok'
	}`
}

describe('defer callback', () => {
	const app = new Elysia().post(
		'/hook/:id',
		{ afterResponse: log },
		() => 'ok'
	)
	for (const name in handlers)
		app.post(`/${name.replaceAll(' ', '-')}/:id`, raw(handlers[name]!))
	app.listen(0)

	afterAll(() => app.stop(true))

	const send = async (path: string) => {
		entries.length = 0

		const response = await fetch(
			`http://localhost:${app.server!.port}${path}?a=1`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-user': 'u' },
				body: '{"b":2}'
			}
		)
		expect(await response.text()).toBe('ok')

		for (let i = 0; i < 100 && !entries.length; i++) await Bun.sleep(1)

		return entries[0]
	}

	it.each(['hook', ...Object.keys(handlers)])(
		'gets the whole context, %s',
		async (name) => {
			const path = `/${name.replaceAll(' ', '-')}`

			// Bun's router serves the second request
			for (let i = 0; i < 2; i++)
				expect(await send(`${path}/1`)).toEqual({
					a: '1',
					user: 'u',
					body: { b: 2 },
					route: `${path}/:id`,
					path: `${path}/1`
				})
		}
	)

	// parsing the body for a callback that never reads it takes it from the
	// handler that reads the request itself
	it('leaves the body to a handler that reads the request', async () => {
		const app = new Elysia().post('/', async ({ request, defer }) => {
			defer(({ responseValue }) => void responseValue)
			defer(() => void later)

			return request.text()
		})

		const response = await app.handle(
			new Request('http://localhost/', { method: 'POST', body: 'raw' })
		)

		expect(await response.text()).toBe('raw')
	})

	it('counts only what an inline arrow reads', () => {
		const reads = (source: string) => {
			const inference = sucrose(raw(source), undefined)

			return Object.keys(inference).filter(
				(key) => inference[key as keyof typeof inference]
			)
		}

		expect(reads(`({ defer }) => defer(() => {})`)).toEqual([
			'afterResponse'
		])
		expect(reads(`({ defer }) => defer(({ query }) => query.a)`)).toEqual([
			'query',
			'afterResponse'
		])
		expect(reads(`(c) => c.defer(async x => x.headers.a)`)).toEqual([
			'headers',
			'afterResponse'
		])
	})
})
