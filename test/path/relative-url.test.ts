import { describe, expect, it } from 'bun:test'
import { connect } from 'node:net'

import { Elysia } from '../../src'

// A request without a usable `Host` (HTTP/1.0, an empty or a malformed one)
// reaches the app with a relative `request.url`, `/admin/secret`. The path is
// then the url itself: looking for the end of an authority that is not there
// drops the first segment, so `/x/admin/secret` would be routed and seen by
// hooks as `/admin/secret`, a path a proxy in front never let through

const get = (port: number, target: string, host: string | null) =>
	new Promise<{ status: number; body: string }>((resolve, reject) => {
		const socket = connect(port, '127.0.0.1')
		let raw = ''

		socket.on('connect', () =>
			socket.write(
				host === null
					? `GET ${target} HTTP/1.0\r\n\r\n`
					: `GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`
			)
		)
		socket.on('data', (chunk) => (raw += chunk))
		socket.on('error', reject)
		socket.on('close', () => {
			const head = raw.indexOf('\r\n\r\n')
			const body = raw.slice(head + 4)

			resolve({
				status: +raw.slice(9, 12),
				// chunked: the first chunk is all these routes send
				body: /transfer-encoding: chunked/i.test(raw.slice(0, head))
					? (body.split('\r\n')[1] ?? '')
					: body
			})
		})
	})

describe('relative request url', () => {
	const seen: string[] = []

	const app = new Elysia()
		.onRequest(({ path }) => {
			seen.push(path)
		})
		.get('/health', () => 'healthy')
		.get('/admin/secret', () => 'secret')
		.get('/admin/users/:id', ({ params }) => `user ${params.id}`)
		.get('/search', ({ query }) => `query ${query.q}`)
		.listen(0)

	const request = async (target: string, host: string | null) => {
		seen.length = 0
		const response = await get(app.server!.port!, target, host)

		return [response.status, response.body, seen[0]]
	}

	it('routes a request without Host by its whole path', async () => {
		expect(await request('/health', null)).toEqual([
			200,
			'healthy',
			'/health'
		])
		expect(await request('/admin/users/7', null)).toEqual([
			200,
			'user 7',
			'/admin/users/7'
		])
		expect(await request('/search?q=a/b', null)).toEqual([
			200,
			'query a/b',
			'/search'
		])
	})

	it('routes a request with an empty Host by its whole path', async () => {
		expect(await request('/admin/secret', '')).toEqual([
			200,
			'secret',
			'/admin/secret'
		])
	})

	it('never drops the first segment of a relative url', async () => {
		for (const host of [null, '', 'u@a.test'])
			for (const target of [
				'/x/admin/secret',
				'/x/admin/users/7',
				// `://` inside the path is not a scheme
				'/abcd://x/admin/secret',
				'/abc://x/admin/secret'
			]) {
				const [status, , path] = await request(target, host)

				expect([host, target, status]).toEqual([host, target, 404])
				expect([host, target, path]).toEqual([host, target, target])
			}
	})

	it('still reads the path after the authority of an absolute url', async () => {
		expect(await request('/admin/secret', 'localhost')).toEqual([
			200,
			'secret',
			'/admin/secret'
		])
		// a one character host is shorter than any fixed offset
		expect(await request('/admin/secret', 'a')).toEqual([
			200,
			'secret',
			'/admin/secret'
		])

		await app.stop(true)
	})
})
