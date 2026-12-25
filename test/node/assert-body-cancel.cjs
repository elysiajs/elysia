// A host cancels the body when its client leaves, and autoHead cancels the
// body of every HEAD. On Node that has to close the file behind the body, and
// nothing may throw outside a promise: that ends the whole process
const { createReadStream, readdirSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { PassThrough, Readable } = require('node:stream')

const openFds = () => readdirSync('/dev/fd').length
const tick = () => new Promise((resolve) => setImmediate(resolve))
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

module.exports = async (
	{ Elysia, file, form, status },
	autoHead,
	directory,
	format
) => {
	const path = join(directory, 'cancel.txt')
	writeFileSync(path, 'x'.repeat(1000))

	// several chunks, so a Node stream reads ahead of whoever reads the body
	const big = join(directory, 'cancel-big.txt')
	writeFileSync(big, 'x'.repeat(300_000))

	const formData = () => {
		const body = new FormData()
		body.append('name', 'tea')

		return body
	}

	// a form of another Elysia copy, known by its symbol and not by its class
	class OtherForm {
		[Symbol.for('elysia.toFormData')]() {
			return formData()
		}
	}

	let cancelled = 0

	const app = new Elysia()
		.use(autoHead())
		.get('/file', () => file(path))
		.get('/big', () => file(big))
		.get('/readable', () => createReadStream(path))
		.get('/text', () => createReadStream(path, 'utf8'))
		.get('/missing', () => createReadStream(join(directory, 'missing.txt')))
		.get('/not-modified', ({ set }) => {
			set.status = 304

			return createReadStream(path)
		})
		.get('/not-modified-missing', ({ set }) => {
			set.status = 304

			return createReadStream(join(directory, 'missing.txt'))
		})
		.get('/no-content', () => status(204, createReadStream(path)))
		.get('/odd-pipe', ({ set }) => {
			set.status = 204

			return Object.defineProperty({}, 'pipe', {
				get() {
					throw new Error('not a stream')
				}
			})
		})
		.get('/not-modified-web', ({ set }) => {
			set.status = 304

			return new ReadableStream({
				cancel() {
					cancelled++
				}
			})
		})
		.get('/spent', () => {
			const stream = createReadStream(path)
			stream.destroy()

			return stream
		})
		.get('/buffered', () => {
			const stream = new PassThrough()
			stream.end('buffered')

			return stream
		})
		.get('/array-buffer', () =>
			Readable.from([new TextEncoder().encode('bytes').buffer])
		)
		.get('/pooled', () => Readable.from([Buffer.from('pooled')]))
		.get('/form', () => form({ name: 'tea', f: file(path) }))
		.get('/form-data', formData)
		.get('/form-other', () => new OtherForm())
		.get('/form-static', form({ name: 'tea' }))
		.get('/form-set', ({ set }) => {
			set.status = 201
			set.headers['x-kept'] = '1'

			return form({ name: 'tea' })
		})
	await app.modules

	const get = (path, init) =>
		app.handle(new Request(`http://localhost${path}`, init))
	const head = (path) => get(path, { method: 'HEAD' })
	const range = { headers: { range: 'bytes=0-9' } }

	// not awaited: a host does not wait for it either
	const unread = async (path, init) => {
		;(await get(path, init)).body.cancel().catch(() => {})
	}

	// the file has ended and the read that finds out is still pending
	const atEnd = async (path, init) => {
		const reader = (await get(path, init)).body.getReader()
		await reader.read()
		await tick()
		reader.read().catch(() => {})
		await reader.cancel()
	}

	// the reader comes late, takes one chunk and leaves
	const afterOneChunk = async (path, init) => {
		const response = await get(path, init)
		await wait(5)

		const reader = response.body.getReader()
		await reader.read()
		await reader.cancel()
	}

	const forms = [
		'/form',
		'/form-data',
		'/form-other',
		'/form-static',
		'/form-set'
	]

	const cases = [
		['file() cancelled unread', () => unread('/file')],
		['file() range cancelled unread', () => unread('/file', range)],
		['file() HEAD', () => head('/file')],
		['file() cancelled at its end', () => atEnd('/file')],
		['file() range cancelled at its end', () => atEnd('/file', range)],
		['file() cancelled after one chunk', () => afterOneChunk('/big')],
		[
			'file() range cancelled after one chunk',
			() =>
				afterOneChunk('/big', { headers: { range: 'bytes=0-199999' } })
		],
		['Readable cancelled unread', () => unread('/readable')],
		['Readable cancelled at its end', () => atEnd('/readable')],
		['Readable of strings cancelled unread', () => unread('/text')],
		['Readable with data cancelled unread', () => unread('/buffered')],
		['Readable with data HEAD', () => head('/buffered')],
		[
			'Readable of a missing file cancelled unread',
			() => unread('/missing')
		],
		['Readable of a missing file HEAD', () => head('/missing')],
		// a 304 has no body, so nobody else can close what the handler opened
		['Readable dropped for a 304', () => get('/not-modified')],
		[
			'Readable of a missing file dropped for a 304',
			() => get('/not-modified-missing')
		],
		['Readable dropped by status(204)', () => get('/no-content')],
		...forms.flatMap((path) => [
			[`${path} cancelled unread`, () => unread(path)],
			[`${path} HEAD`, () => head(path)]
		])
	]

	const errors = []
	const onError = (error) => errors.push(error)
	process.on('uncaughtException', onError)
	process.on('unhandledRejection', onError)

	try {
		for (const [name, run] of cases) {
			const before = openFds()
			for (let i = 0; i < 20; i++) await run()

			await wait(20)

			if (errors.length)
				throw new Error(
					`❌ ${format} Node.js ${name} threw outside a promise: ${errors[0]?.message}`
				)

			const leaked = openFds() - before
			if (leaked > 5)
				throw new Error(
					`❌ ${format} Node.js ${name} left ${leaked} files open`
				)
		}
	} finally {
		process.off('uncaughtException', onError)
		process.off('unhandledRejection', onError)
	}

	await get('/not-modified-web')
	if (cancelled !== 1)
		throw new Error(
			`❌ ${format} Node.js a stream dropped for a 304 was not cancelled`
		)

	// looking for a stream to drop must not turn an empty answer into an error
	const odd = await get('/odd-pipe')
	if (odd.status !== 204)
		throw new Error(
			`❌ ${format} Node.js a value that is not sent answered ${odd.status}`
		)

	// a Node stream may hand out strings, a body takes bytes
	for (const [path, expected] of [
		['/readable', 'x'.repeat(1000)],
		['/text', 'x'.repeat(1000)],
		['/buffered', 'buffered'],
		['/array-buffer', 'bytes']
	]) {
		const text = await (await get(path)).text()

		if (text !== expected)
			throw new Error(
				`❌ ${format} Node.js ${path} sent ${text.length} characters`
			)
	}

	// a small Buffer is a view on a pool that holds other data
	const { value } = await (await get('/pooled')).body.getReader().read()
	if (value.buffer.byteLength !== value.byteLength)
		throw new Error(
			`❌ ${format} Node.js a chunk of ${value.byteLength} bytes exposes ${value.buffer.byteLength}`
		)

	// a stream with nothing left to send is an error to report, not a 200
	// that breaks off
	const spent = await get('/spent')
	if (spent.status !== 500)
		throw new Error(
			`❌ ${format} Node.js a destroyed Readable answered ${spent.status}`
		)

	// the boundary in content-type is what lets the client parse the form
	for (const path of forms) {
		const response = await get(path)
		const type = response.headers.get('content-type')
		const name = (await response.formData()).get('name')

		if (
			!type.startsWith('multipart/form-data; boundary=') ||
			name !== 'tea'
		)
			throw new Error(
				`❌ ${format} Node.js ${path} answered ${type} with name ${name}`
			)
	}

	const set = await get('/form-set')
	if (set.status !== 201 || set.headers.get('x-kept') !== '1')
		throw new Error(
			`❌ ${format} Node.js form lost set: ${set.status} ${set.headers.get('x-kept')}`
		)

	console.log(`✅ ${format} Node.js cancelled bodies close and stay quiet`)
}
