import { describe, expect, it } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Elysia, file } from '../../src'
import {
	mapCompactResponse,
	mapResponse
} from '../../src/adapter/web-standard/handler'
import { formDataToObject } from '../../src/adapter/web-standard/utils'

describe('multipart JSON sibling with files', () => {
	const json = JSON.stringify({ name: 'saltyaom' })
	const a = new File(['a'], 'a.txt')
	const b = new File(['b'], 'b.txt')

	const form = (...entries: (string | File)[]) => {
		const data = new FormData()
		for (const entry of entries) data.append('payload', entry)
		return formDataToObject(data).payload as Record<string, unknown>
	}

	// FormData copies each File, compare by name
	const names = (files: unknown) => (files as File[]).map((f) => f.name)

	// a JSON part sent next to its upload is one logical object: the file
	// must land inside it, or the handler loses either the metadata or the file
	it('attaches a single file as `file`', () => {
		const payload = form(json, a)

		expect(payload.name).toBe('saltyaom')
		expect((payload.file as File).name).toBe('a.txt')
		expect(payload.files).toBeUndefined()
	})

	it('attaches several files as `files` in order', () => {
		const payload = form(json, a, b)

		expect(payload.name).toBe('saltyaom')
		expect(names(payload.files)).toEqual(['a.txt', 'b.txt'])
		expect(payload.file).toBeUndefined()
	})

	// never overwrite a key the client sent itself
	it('falls back to `files` when the JSON already has `file`', () => {
		const payload = form(JSON.stringify({ file: 'keep' }), a)

		expect(payload.file).toBe('keep')
		expect(names(payload.files)).toEqual(['a.txt'])
	})
})

describe('file() content-type', () => {
	// An extension Elysia has no mime entry for must not clobber the
	// content-type the handler chose (nor force application/octet-stream)
	it('keeps the user content-type for an unknown extension', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'elysia-file-'))
		const path = join(dir, 'data.elysiaunknown')
		await writeFile(path, 'hi')

		const app = new Elysia().get('/', ({ set }) => {
			set.headers['content-type'] = 'application/x-custom'
			return file(path)
		})

		const response = await app.handle('/')

		expect(response.headers.get('content-type')).toBe(
			'application/x-custom'
		)
		expect(await response.text()).toBe('hi')
	})

	// `text/plain` or `application/octet-stream` on an upload is what stops a
	// stored .html from running in the visitor's browser
	it('keeps the user content-type for a known extension', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'elysia-file-'))
		const path = join(dir, 'upload.html')
		await writeFile(path, '<script>alert(1)</script>')

		const app = new Elysia()
			.get('/', ({ set }) => {
				set.headers['content-type'] = 'text/plain'
				return file(path)
			})
			.get('/cased', ({ set }) => {
				set.headers['Content-Type'] = 'text/plain'
				return file(path)
			})

		for (const route of ['/', '/cased'])
			expect((await app.handle(route)).headers.get('content-type')).toBe(
				'text/plain'
			)
	})

	it('types a known extension', async () => {
		const app = new Elysia().get('/', () =>
			file('test/images/aris-yuzu.jpg')
		)

		expect((await app.handle('/')).headers.get('content-type')).toBe(
			'image/jpeg'
		)
	})
})

// Header names are case-insensitive: a second, lowercase copy of a header the
// handler set is joined to it, `text/csv, application/problem+json`
describe('header set in another casing', () => {
	const type = async (app: { handle(path: string): any }, path = '/') =>
		(await app.handle(path)).headers.get('content-type')

	it('is one content-type on every exit that adds its own', async () => {
		const app = new Elysia()
			.onRequest(({ set }) => {
				set.headers['Content-Type'] = 'text/csv'
			})
			.get('/stream', function* () {
				yield 'a'
			})
			.get('/problem', ({ problem }) => problem(400))

		expect(await type(app, '/missing')).toBe('text/csv')
		expect(await type(app, '/stream')).toBe('text/csv')
		expect(await type(app, '/problem')).toBe('application/problem+json')
	})

	it('keeps a Set-Cookie beside the cookie jar', async () => {
		const app = new Elysia().get('/', ({ set, cookie }) => {
			set.headers['Set-Cookie'] = 'a=1'
			cookie.b.value = '2'
			return 'ok'
		})

		expect((await app.handle('/')).headers.getSetCookie()).toEqual([
			'a=1',
			'b=2; Path=/'
		])
	})

	it('keeps a Set-Cookie beside the one of a returned Response', async () => {
		const app = new Elysia().get('/', ({ set }) => {
			set.headers['Set-Cookie'] = 'a=1'
			return new Response('ok', { headers: { 'set-cookie': 'b=2' } })
		})

		expect((await app.handle('/')).headers.getSetCookie()).toEqual([
			'b=2',
			'a=1'
		])
	})
})

describe('Promise subclass response', () => {
	// e.g. an un-awaited Bun.sql `Query`: an unknown constructor name that
	// is still a thenable must be awaited, not stringified. Handlers await
	// it first, so map directly (mapResponse hooks, afterHandle values)
	class Query<T> extends Promise<T> {}

	it('awaits it on the compact lane', async () => {
		const response = await mapCompactResponse(Query.resolve('compact'))

		expect(await response.text()).toBe('compact')
	})

	it('awaits it on the set lane', async () => {
		const response = await mapResponse(Query.resolve({ lane: 'set' }), {
			headers: { 'x-lane': 'set' },
			status: 200
		} as any)

		expect(response.headers.get('x-lane')).toBe('set')
		expect(await response.json()).toEqual({ lane: 'set' })
	})
})

describe('iterator-like object response', () => {
	// A hand-written iterator (callable `next`, no Symbol.asyncIterator) is
	// a stream, not data: the compact lane (route never touches `set`) must
	// stream it exactly like the set lane does instead of serializing `{}`
	const iterator = (onReturn?: () => void) => {
		let i = 0

		return {
			next: () =>
				i++ < 2
					? { value: `c${i}`, done: false }
					: { value: undefined, done: true },
			return() {
				onReturn?.()

				return { value: undefined, done: true }
			}
		}
	}

	const app = new Elysia()
		.get('/compact', () => iterator())
		.get('/set', ({ set }) => {
			set.headers['x-lane'] = 'set'

			return iterator()
		})
		.get('/not-iterator', () => ({ next: 'not callable' }))
		.get('/object', () => ({ name: 'Shiroko', id: 1 }))

	it('streams it on the compact lane like the set lane', async () => {
		const compact = await app.handle(
			new Request('http://localhost/compact')
		)
		const set = await app.handle(new Request('http://localhost/set'))

		expect(compact.headers.get('content-type')).toBe(
			set.headers.get('content-type')
		)
		expect(await compact.text()).toBe('c1c2')
		expect(await set.text()).toBe('c1c2')

		const direct = await mapCompactResponse(iterator())
		expect(await direct.text()).toBe('c1c2')
	})

	it('returns the iterator when the compact stream is cancelled', async () => {
		let returned = 0
		const response = await mapCompactResponse(iterator(() => returned++))

		await response.body!.cancel()

		expect(returned).toBe(1)
	})

	it('serializes an object whose `next` is not callable as JSON', async () => {
		const response = await app.handle(
			new Request('http://localhost/not-iterator')
		)

		expect(response.headers.get('content-type')).toStartWith(
			'application/json'
		)
		expect(await response.text()).toBe('{"next":"not callable"}')
	})

	// a custom async iterator may answer `next()` with any thenable; later
	// pulls already await one, but the first was awaited only when it was a
	// native Promise, so the thenable itself was taken as the result: no
	// `done`, no chunks, an empty body
	const thenables = (first: (result: unknown) => unknown) => {
		let i = 0
		const step = () =>
			i++ < 2
				? { value: `c${i}`, done: false }
				: { value: undefined, done: true }

		return {
			next: () =>
				i === 0
					? first(step())
					: { then: (resolve: Function) => resolve(step()) }
		}
	}

	it('awaits a foreign thenable from the first next()', async () => {
		const app = new Elysia()
			.get('/compact', () =>
				thenables((result) => ({
					then: (resolve: Function) => resolve(result)
				}))
			)
			.get('/set', ({ set }) => {
				set.headers['x-lane'] = 'set'

				return thenables((result) => ({
					then: (resolve: Function) => resolve(result)
				}))
			})

		for (const path of ['/compact', '/set'])
			expect(
				await app
					.handle(new Request(`http://localhost${path}`))
					.then((x) => x.text())
			).toBe('c1c2')
	})

	it('awaits a native Promise whose own `then` is shadowed', async () => {
		// native first: an own non-callable `then` must not demote a real
		// Promise to a plain result
		const app = new Elysia().get('/', () =>
			thenables((result) =>
				Object.assign(Promise.resolve(result), { then: 'shadowed' })
			)
		)

		expect(
			await app
				.handle(new Request('http://localhost/'))
				.then((x) => x.text())
		).toBe('c1c2')
	})

	it('keeps a plain object JSON response byte-identical', async () => {
		const response = await app.handle(
			new Request('http://localhost/object')
		)

		expect(response.headers.get('content-type')).toBe(
			'application/json;charset=utf-8'
		)
		expect(await response.text()).toBe('{"name":"Shiroko","id":1}')
	})
})

// A returned function is called, as in 1.x. An async or a generator function
// was sent as its own source text, which the app never meant to publish
describe('returned function', () => {
	const kinds: Record<string, Function> = {
		sync: () => 'called',
		async: async () => 'called',
		generator: function* () {
			yield 'called'
		},
		'async-generator': async function* () {
			yield 'called'
		}
	}

	const routes = () => {
		const app = new Elysia()

		for (const kind in kinds)
			app.get(`/${kind}`, () => kinds[kind]).get(
				`/${kind}/set`,
				({ set }) => {
					set.headers['x-set'] = '1'

					return kinds[kind]
				}
			)

		return app
	}

	it.each(Object.keys(kinds))('calls a %s function', async (kind) => {
		const app = routes()

		expect(await (await app.handle(`/${kind}`)).text()).toBe('called')

		const set = await app.handle(`/${kind}/set`)
		expect(set.headers.get('x-set')).toBe('1')
		expect(await set.text()).toBe('called')
	})

	it('calls it through the Bun server', async () => {
		const app = routes().listen(0)

		try {
			// twice: Bun's native lane answers from the second request on
			for (let i = 0; i < 2; i++)
				for (const kind in kinds)
					for (const path of [`/${kind}`, `/${kind}/set`]) {
						const response = await fetch(
							`http://localhost:${app.server!.port}${path}`
						)

						expect(await response.text()).toBe('called')
					}
		} finally {
			await app.stop()
		}
	})
})
