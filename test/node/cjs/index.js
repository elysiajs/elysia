if ('Bun' in globalThis) throw new Error('❌ Use Node.js to run this test!')

setTimeout(() => {
	console.log('❌ CJS Node.js timed out')
	process.exit(1)
}, 5000)

const { Elysia, ElysiaFile, file, form, status, t } = require('elysia')
const adapterUtils = require('elysia/adapter/utils')
const compiled = require('elysia/compiled')
const { trace } = require('elysia/trace')
const { autoHead } = require('elysia/auto-head')
const assertListenError = require('../assert-listen-error.cjs')
const assertTrace = require('../assert-trace.cjs')
const assertNullBodyStatus = require('../assert-null-body-status.cjs')
const assertReturnedFunction = require('../assert-returned-function.cjs')
const assertDefaultHeaders = require('../assert-default-headers.cjs')
const assertCleanResponse = require('../assert-clean-response.cjs')
const assertSignedCookie = require('../assert-signed-cookie.cjs')
const assertFormFile = require('../assert-form-file.cjs')
const assertBodyCancel = require('../assert-body-cancel.cjs')
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')

if (
	typeof adapterUtils.createResponseHandler !== 'function' ||
	typeof adapterUtils.createStreamHandler !== 'function'
)
	throw new Error('❌ CommonJS Node.js adapter/utils subpath failed')

if (!('validators' in compiled) || !('handlers' in compiled))
	throw new Error('❌ CommonJS Node.js compiled subpath failed')

assertListenError(Elysia, 'CommonJS')

const app = new Elysia().get(
	'/',
	{
		response: t.String()
	},
	() => 'Node.js'
)

const main = async () => {
	await assertTrace(Elysia, trace, 'CommonJS')
	await assertNullBodyStatus(Elysia, status, 'CommonJS')
	await assertReturnedFunction(Elysia, 'CommonJS')
	await assertDefaultHeaders(Elysia, 'CommonJS')
	await assertCleanResponse(Elysia, t, 'CommonJS')
	await assertSignedCookie(Elysia, 'CommonJS')
	const response = await app.handle(new Request('http://localhost'))

	if ((await response.text()) !== 'Node.js') {
		throw new Error('❌ CommonJS Node.js failed')
	}

	console.log('✅ CommonJS Node.js works!')

	const streamApp = new Elysia().get('/stream', async function* () {
		yield 'hello'
		yield ' world'
	})

	const streamRes = await streamApp.handle(
		new Request('http://localhost/stream')
	)
	const reader = streamRes.body.getReader()
	const chunks = []

	while (true) {
		const { done, value } = await reader.read()
		if (done) break

		if (!(value instanceof Uint8Array))
			throw new Error(
				`❌ stream chunk is ${value?.constructor?.name ?? typeof value}, expected Uint8Array`
			)

		chunks.push(value)
	}

	const text = chunks.map((c) => new TextDecoder().decode(c)).join('')
	if (text !== 'hello world')
		throw new Error(`❌ stream text is "${text}", expected "hello world"`)

	console.log('✅ CommonJS Node.js stream chunks are Uint8Array')

	const disposed = []
	const disposeApp = new Elysia()
		.decorate('client', {
			[Symbol.dispose]() {
				disposed.push('decorator')
			}
		})
		.derive(() => ({
			tx: {
				[Symbol.dispose]() {
					disposed.push('derive')
				}
			}
		}))
		.get('/dispose', ({ tx }) => (tx ? 'ok' : 'missing'))

	const disposeRes = await disposeApp.handle(
		new Request('http://localhost/dispose')
	)
	const disposeBody = await disposeRes.text()
	if (disposeRes.status !== 200 || disposeBody !== 'ok')
		throw new Error(
			`❌ CommonJS Node.js disposable derive route returned ${disposeRes.status}: ${disposeBody}`
		)

	await new Promise((resolve) => setTimeout(resolve, 10))
	if (!disposed.includes('derive'))
		throw new Error('❌ CommonJS Node.js derive value was not disposed')

	// `listen()` needs an adapter on Node, so drive the generic stop lane
	disposeApp.server = { stop() {} }
	await disposeApp.stop()
	// the app does not own a value it was handed: `.onStop()` releases it
	if (disposed.includes('decorator'))
		throw new Error('❌ CommonJS Node.js decorator was disposed on stop')

	console.log('✅ CommonJS Node.js disposes derive but not decorate values')

	// named model resolution must not depend on Bun-only built-ins
	const modelApp = new Elysia()
		.model({ user: t.Object({ name: t.String() }) })
		.post('/', { body: 'user' }, ({ body }) => body.name)
	const postUser = (body) =>
		modelApp.handle(
			new Request('http://localhost', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			})
		)

	const validModel = await postUser({ name: 'Elysia' })
	const validModelBody = await validModel.text()
	if (validModel.status !== 200 || validModelBody !== 'Elysia')
		throw new Error(
			`❌ CommonJS Node.js named model returned ${validModel.status}: ${validModelBody}`
		)

	const invalidModel = await postUser({ name: 1 })
	if (invalidModel.status !== 422)
		throw new Error(
			`❌ CommonJS Node.js named model accepted invalid body: ${invalidModel.status}`
		)

	console.log('✅ CommonJS Node.js resolves named model references')

	const filePath = resolve(__dirname, '../../../package.json')
	const expectedFile = await readFile(filePath)
	const fileApp = new Elysia().get('/file', file(filePath))
	const fetchFile = async (range) => {
		const response = await fileApp.handle(
			new Request('http://localhost/file', {
				headers: range ? { range } : undefined
			})
		)
		const body = Buffer.from(await response.arrayBuffer())

		return { response, body }
	}

	for (const result of [await fetchFile(), await fetchFile()])
		if (result.response.status !== 200 || !result.body.equals(expectedFile))
			throw new Error('❌ CommonJS Node.js repeated file response failed')

	const concurrentFiles = await Promise.all([
		fetchFile(),
		fetchFile(),
		fetchFile()
	])
	if (concurrentFiles.some(({ body }) => !body.equals(expectedFile)))
		throw new Error('❌ CommonJS Node.js concurrent file response failed')

	const rangedFile = await fetchFile('bytes=2-11')
	if (
		rangedFile.response.status !== 206 ||
		rangedFile.response.headers.get('content-range') !==
			`bytes 2-11/${expectedFile.length}` ||
		!rangedFile.body.equals(expectedFile.subarray(2, 12))
	)
		throw new Error('❌ CommonJS Node.js file range response failed')

	const largeFilePath = resolve(__dirname, '../../images/aris-yuzu.jpg')
	const expectedLargeFile = await readFile(largeFilePath)
	const cancelFile = file(largeFilePath)
	const openFile = Object.getOwnPropertyDescriptor(
		Object.getPrototypeOf(cancelFile),
		'value'
	).get
	let openedFile
	let openedFiles = 0
	Object.defineProperty(cancelFile, 'value', {
		get: () => {
			openedFiles++
			return (openedFile = openFile.call(cancelFile))
		}
	})
	const cancelApp = new Elysia().get('/file', cancelFile)
	const cancelled = await cancelApp.handle(
		new Request('http://localhost/file')
	)
	const cancelledReader = cancelled.body.getReader()
	await cancelledReader.read()
	await cancelledReader.cancel()
	if (openedFiles !== 1)
		throw new Error(
			`❌ CommonJS Node.js first file response opened ${openedFiles} streams`
		)
	if (!openedFile.destroyed)
		throw new Error(
			'❌ CommonJS Node.js cancelled file stream was not destroyed'
		)
	const afterCancel = await cancelApp.handle(
		new Request('http://localhost/file')
	)
	if (!Buffer.from(await afterCancel.arrayBuffer()).equals(expectedLargeFile))
		throw new Error(
			'❌ CommonJS Node.js cancelled file response was reused'
		)
	if (openedFiles !== 2)
		throw new Error(
			`❌ CommonJS Node.js second file response opened ${openedFiles} total streams`
		)

	const temp = await mkdtemp(join(tmpdir(), 'elysia-file-'))
	await assertFormFile(Elysia, file, form, status, t, temp, 'CommonJS')
	await assertBodyCancel(
		{ Elysia, file, form, status },
		autoHead,
		temp,
		'CommonJS'
	)
	let unhandled
	const onUnhandled = (error) => (unhandled = error)
	try {
		const mutablePath = join(temp, 'mutable.txt')
		await writeFile(mutablePath, 'abc')
		const mutableApp = new Elysia().get('/file', file(mutablePath))
		await (
			await mutableApp.handle(new Request('http://localhost/file'))
		).text()
		await writeFile(mutablePath, 'abcdefghij')
		const changed = await mutableApp.handle(
			new Request('http://localhost/file')
		)
		if (
			changed.headers.get('content-length') !== '10' ||
			(await changed.text()) !== 'abcdefghij'
		)
			throw new Error('❌ CommonJS Node.js file metadata stayed stale')

		const emptyPath = join(temp, 'empty.txt')
		await writeFile(emptyPath, '')
		const empty = await new Elysia()
			.get('/file', file(emptyPath))
			.handle(new Request('http://localhost/file'))
		if (
			empty.status !== 200 ||
			empty.headers.get('content-range') !== null ||
			(await empty.text()) !== ''
		)
			throw new Error(
				'❌ CommonJS Node.js empty file sent a content-range'
			)

		// structuredClone isolation served a static file as JSON `{ "path": … }`
		class OtherFile extends ElysiaFile {}
		for (const value of [file(mutablePath), new OtherFile(mutablePath)])
			for (const hook of ['onAfterHandle', 'mapResponse']) {
				const hooked = await new Elysia()
					[hook]('global', () => {})
					.get('/file', value)
					.handle(new Request('http://localhost/file'))
				if ((await hooked.text()) !== 'abcdefghij')
					throw new Error(
						`❌ CommonJS Node.js static file with ${hook} lost its body`
					)
			}

		process.on('unhandledRejection', onUnhandled)
		const missingPath = join(temp, 'missing.txt')
		const missingApp = new Elysia().get('/file', file(missingPath))
		const missing = await missingApp.handle(
			new Request('http://localhost/file')
		)
		await new Promise(setImmediate)
		if (missing.status !== 500 || unhandled)
			throw new Error(
				'❌ CommonJS Node.js missing file handling leaked a rejection'
			)

		await writeFile(missingPath, 'recovered')
		const recovered = await missingApp.handle(
			new Request('http://localhost/file')
		)
		if (
			recovered.status !== 200 ||
			(await recovered.text()) !== 'recovered'
		)
			throw new Error('❌ CommonJS Node.js missing file did not recover')
	} finally {
		process.off('unhandledRejection', onUnhandled)
		await rm(temp, { recursive: true, force: true })
	}

	console.log(
		'✅ CommonJS Node.js file responses are repeatable and range-aware'
	)

	process.exit()
}
main()
