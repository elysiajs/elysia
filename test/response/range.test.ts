import { describe, expect, it } from 'bun:test'

import { Elysia } from '../../src'

// Regression test for https://github.com/elysiajs/elysia/issues/1790
// Range header was ignored; always returned bytes 0-N/N instead of the requested slice.
describe('Range header', () => {
	const content = '12345'
	const app = new Elysia().get('/file', () => new Blob([content]))

	it('returns full file without Range header', async () => {
		const res = await app.handle('/file')
		expect(res.status).toBe(200)
		await expect(res.text()).resolves.toBe(content)
	})

	it('handles bytes=start- (open-ended range)', async () => {
		const res = await app.handle('/file', {
			headers: { range: 'bytes=3-' }
		})
		expect(res.status).toBe(206)
		expect(res.headers.get('content-range')).toBe('bytes 3-4/5')
		expect(res.headers.get('content-length')).toBe('2')
		await expect(res.text()).resolves.toBe('45')
	})

	it('handles bytes=start-end (bounded range)', async () => {
		const res = await app.handle('/file', {
			headers: { range: 'bytes=1-3' }
		})
		expect(res.status).toBe(206)
		expect(res.headers.get('content-range')).toBe('bytes 1-3/5')
		expect(res.headers.get('content-length')).toBe('3')
		await expect(res.text()).resolves.toBe('234')
	})

	it('handles bytes=-suffix (last N bytes)', async () => {
		const res = await app.handle('/file', {
			headers: { range: 'bytes=-2' }
		})
		expect(res.status).toBe(206)
		expect(res.headers.get('content-range')).toBe('bytes 3-4/5')
		expect(res.headers.get('content-length')).toBe('2')
		await expect(res.text()).resolves.toBe('45')
	})

	it('clamps end beyond file size to last byte', async () => {
		const res = await app.handle('/file', {
			headers: { range: 'bytes=2-999' }
		})
		expect(res.status).toBe(206)
		expect(res.headers.get('content-range')).toBe('bytes 2-4/5')
		await expect(res.text()).resolves.toBe('345')
	})

	it('returns 416 when start is out of range', async () => {
		const res = await app.handle('/file', {
			headers: { range: 'bytes=99-' }
		})
		expect(res.status).toBe(416)
		expect(res.headers.get('content-range')).toBe('bytes */5')
	})

	it('returns 416 for invalid "bytes=-" (both positions empty)', async () => {
		const res = await app.handle('/file', { headers: { range: 'bytes=-' } })
		expect(res.status).toBe(416)
		expect(res.headers.get('content-range')).toBe('bytes */5')
	})

	it('ignores subsequent ranges in multi-range requests, uses first range only', async () => {
		// Multi-range (e.g. bytes=0-1,3-4) is not supported; only the first range is applied.
		const res = await app.handle('/file', {
			headers: { range: 'bytes=0-1,3-4' }
		})
		expect(res.status).toBe(206)
		expect(res.headers.get('content-range')).toBe('bytes 0-1/5')
		await expect(res.text()).resolves.toBe('12')
	})

	it('sends no content-length for a body it does not send on 416', async () => {
		// Node reads the size first and declared it on the empty 416: a client
		// waits for bytes that never come
		const app = new Elysia().get('/', ({ set }) => {
			set.headers['content-length'] = 5
			return new Blob([content])
		})
		const res = await app.handle('/', { headers: { range: 'bytes=99-' } })

		expect(res.status).toBe(416)
		expect(res.headers.get('content-length')).toBe('0')
	})

	it('ignores a unit it does not know', async () => {
		const res = await app.handle('/file', {
			headers: { range: 'items=bytes=0-1' }
		})
		expect(res.status).toBe(200)
		await expect(res.text()).resolves.toBe(content)
	})

	// A client resuming a download sends the validator of the bytes it holds.
	// Serving a slice of a newer file would splice two versions together
	it('sends the whole file when If-Range names another version', async () => {
		const app = new Elysia().get('/', ({ set }) => {
			set.headers.etag = '"new"'
			set.headers['last-modified'] = 'Wed, 23 Dec 2026 00:00:00 GMT'
			return new Blob([content])
		})
		const get = async (validator: string) => {
			const res = await app.handle('/', {
				headers: { range: 'bytes=3-', 'if-range': validator }
			})
			return [res.status, await res.text()]
		}

		expect(await get('"old"')).toEqual([200, content])
		expect(await get('Tue, 22 Dec 2026 00:00:00 GMT')).toEqual([
			200,
			content
		])
		// a weak validator does not promise the same bytes
		expect(await get('W/"new"')).toEqual([200, content])

		expect(await get('"new"')).toEqual([206, '45'])
		expect(await get('Wed, 23 Dec 2026 00:00:00 GMT')).toEqual([206, '45'])
	})

	it('does not slice a part the handler already cut', async () => {
		const app = new Elysia().get('/', ({ set }) => {
			set.status = 206
			set.headers['content-range'] = 'bytes 2-3/5'
			return new Blob([content]).slice(2, 4)
		})
		const res = await app.handle('/', { headers: { range: 'bytes=2-3' } })

		expect(res.status).toBe(206)
		expect(res.headers.get('content-range')).toBe('bytes 2-3/5')
		await expect(res.text()).resolves.toBe(content.slice(2, 4))
	})
})
