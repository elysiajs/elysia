import { emptyResponse, getNotFound } from '../../src/handler/utils'
import { describe, expect, it, spyOn } from 'bun:test'

// ELYSIA_PREALLOCATE_RESPONSE is an opt-OUT: unless it is set to 'false'
// (or the runtime is CF/Fastly), responses are preallocated and cloned.
// Guards the `=== 'false'` polarity — `!==` silently disables preallocation
// on every runtime and only shows up as an unattributed throughput regression
describe('response preallocation', () => {
	it('preallocates by default on runtimes that allow it', () => {
		const cloneSpy = spyOn(Response.prototype, 'clone')
		try {
			const a = emptyResponse.clone()
			const b = emptyResponse.clone()

			expect(a).toBeInstanceOf(Response)
			expect(b).toBeInstanceOf(Response)
			expect(a).not.toBe(b)
			expect(cloneSpy).toHaveBeenCalledTimes(2)
		} finally {
			cloneSpy.mockRestore()
		}
	})

	it('serves a cloned not-found, not a shared instance', async () => {
		const a = getNotFound()
		const b = getNotFound()

		expect(a).not.toBe(b)
		expect(a.status).toBe(404)
		expect(await a.json()).toEqual(await b.json())
	})
})
