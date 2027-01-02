import { describe, it, expect } from 'bun:test'

import { handleFile, responseToSetHeaders } from '../../../src/adapter/utils'

describe('Adapter utils - handleFile & responseToSetHeaders', () => {
	it('adds default range headers when set.headers is a Headers instance', () => {
		const headers = new Headers({ 'x-custom': '1' })
		const res = handleFile(new Blob(['hello']), {
			headers: headers as any,
			status: 200
		})

		expect(res.headers.get('accept-ranges')).toBe('bytes')
		expect(res.headers.get('content-range')).toBe('bytes 0-4/5')
		expect(res.headers.get('x-custom')).toBe('1')
	})

	it('does not overwrite existing Headers entries or append undefined content-range for empty blobs', () => {
		const headers = new Headers({ 'accept-ranges': 'none' })
		const res = handleFile(new Blob([]), {
			headers: headers as any,
			status: 200
		})

		expect(res.headers.get('accept-ranges')).toBe('none')
		expect(res.headers.get('content-range')).toBeNull()
	})

	it('copies all response headers in responseToSetHeaders when Headers.toJSON is unavailable', () => {
		const baseHeaders = new Headers({
			'content-type': 'application/json',
			'x-custom': 'ok',
			'content-encoding': 'gzip'
		})
		const fakeResponse = {
			status: 201,
			headers: {
				entries: () => baseHeaders.entries()
			}
		} as unknown as Response

		const withoutSet = responseToSetHeaders(fakeResponse)
		expect(withoutSet.headers['content-type']).toBe('application/json')
		expect(withoutSet.headers['x-custom']).toBe('ok')
		expect(withoutSet.headers['content-encoding']).toBeUndefined()

		const withSet = responseToSetHeaders(fakeResponse, {
			headers: { 'x-existing': 'keep' },
			status: 200
		})
		expect(withSet.headers['x-existing']).toBe('keep')
		expect(withSet.headers['content-type']).toBe('application/json')
		expect(withSet.headers['x-custom']).toBe('ok')
		expect(withSet.headers['content-encoding']).toBeUndefined()
		expect(withSet.status).toBe(201)
	})
})
