// Node's Response (undici) throws on a body with a null-body status where Bun
// drops it: `set.status = 204` + a returned value must still answer 204
module.exports = async (Elysia, status, format) => {
	let released = 0

	const app = new Elysia()
		.get('/204', ({ set }) => {
			set.status = 204
			return 'ignored'
		})
		.get('/304', ({ set }) => {
			set.status = 304
			return { ignored: true }
		})
		.get('/response', ({ set }) => {
			set.status = 204
			return new Response('ignored', { headers: { 'x-kept': '1' } })
		})
		.get('/override', ({ set }) => {
			set.status = 204
			return status(200, 'kept')
		})
		// a generator sets its status on the first step, after it is mapped
		.get('/generator', function* ({ set }) {
			try {
				set.status = 204
				yield 'ignored'
			} finally {
				released++
			}
		})
		.get('/async-generator', async function* ({ set }) {
			try {
				set.status = 304
				yield 'ignored'
			} finally {
				released++
			}
		})
		.get('/yielded-stream', function* ({ set }) {
			set.status = 205
			yield new ReadableStream({
				cancel() {
					released++
				}
			})
		})

	for (const [path, expected, body] of [
		['/204', 204, ''],
		['/304', 304, ''],
		['/response', 204, ''],
		['/override', 200, 'kept'],
		['/generator', 204, ''],
		['/async-generator', 304, ''],
		['/yielded-stream', 205, '']
	]) {
		const response = await app.handle(
			new Request(`http://localhost${path}`)
		)
		const text = await response.text()

		if (response.status !== expected || text !== body)
			throw new Error(
				`❌ ${format} Node.js ${path} answered ${response.status} ${JSON.stringify(text)}`
			)

		if (response.headers.has('transfer-encoding'))
			throw new Error(
				`❌ ${format} Node.js ${path} frames a body it does not have`
			)
	}

	// what the generator holds is released though its body is never read
	if (released !== 3)
		throw new Error(
			`❌ ${format} Node.js null-body generators released ${released} of 3`
		)

	// Node adds a content-type to text itself: a cased one is not a second value
	const cased = await new Elysia()
		.get('/', ({ set }) => {
			set.headers['Content-Type'] = 'text/html'
			return '<h1>hi</h1>'
		})
		.handle(new Request('http://localhost/'))
	if (cased.headers.get('content-type') !== 'text/html')
		throw new Error(
			`❌ ${format} Node.js content-type is ${cased.headers.get('content-type')}`
		)

	console.log(`✅ ${format} Node.js null-body statuses drop the body`)
}
