import { afterEach, describe, expect, it, spyOn } from 'bun:test'

import { Elysia, type AnyElysia } from '../../../src'

/** What `listen()` hands to `Bun.serve`, without opening a server */
function handedToBun(options: object, config?: object) {
	const serve = spyOn(Bun, 'serve').mockImplementation(() => {
		throw new Error('not opened')
	})
	try {
		expect(() =>
			new Elysia(config).get('/', 'ok').listen(options as any)
		).toThrow('not opened')

		return serve.mock.calls[0]![0] as Record<string, unknown>
	} finally {
		serve.mockRestore()
	}
}

// listen() names each option, `tsc` keeps the names the ones Bun types
describe('Bun.serve options', () => {
	let app: AnyElysia | undefined

	afterEach(async () => {
		await app?.stop(true)
		app = undefined
	})

	it('hands over each option under its own name', () => {
		const given: Record<string, unknown> = Object.fromEntries(
			Object.keys(handedToBun({ port: 0 })).map((name) => [
				name,
				{ name }
			])
		)
		expect(given).toContainKeys(['port', 'hostname', 'tls'])
		const received = handedToBun(given)

		// answered by Elysia, not passed through
		for (const name of ['fetch', 'error', 'routes']) {
			expect(received[name]).toBeDefined()
			delete given[name]
		}

		for (const name in given)
			expect([name, received[name]]).toEqual([name, given[name]])
	})

	it('reads options from config.serve, listen() wins', () => {
		expect(
			handedToBun(
				{ port: 0, idleTimeout: 7 },
				{ serve: { idleTimeout: 9, maxRequestBodySize: 64 } }
			)
		).toMatchObject({ idleTimeout: 7, maxRequestBodySize: 64 })
	})

	// Bun reads `host` and a top-level `cert` too, without typing them. Dropped
	// in silence, a private server is public and HTTPS is HTTP
	it('names an option it does not take instead of dropping it', async () => {
		const create = (config?: object) =>
			new Elysia(config).get('/', 'ok') as AnyElysia

		for (const name of ['hostnme', 'host', 'cert', 'static', 'app'])
			expect(() =>
				create().listen({ port: 0, [name]: '127.0.0.1' } as any)
			).toThrow(`"${name}"`)

		app = create({ serve: { idleTimeout: 7 } })
		expect(() => app!.listen({ port: 0, maxBody: 1 } as any)).toThrow(
			'"maxBody"'
		)
		expect(() =>
			create({ serve: { maxBody: 1 } }).listen({ port: 0 })
		).toThrow('"maxBody"')

		// nothing was opened, the same app can still listen
		expect(app.server).toBeFalsy()
		app.listen({ port: 0 })
		expect(await (await fetch(app.server!.url)).text()).toBe('ok')
	})
})
