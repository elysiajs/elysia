// `.headers()` marks its shared defaults with a hidden key. Node's Response reads
// hidden keys too, so every answer but a string was a 500
module.exports = async (Elysia, format) => {
	const app = new Elysia()
		.headers({ 'x-powered-by': 'elysia' })
		.get('/text', () => 'text')
		.get('/json', () => ({ a: 1 }))
		.get('/number', () => 1)
		.get('/null', () => null)
		.get('/set', ({ set }) => {
			set.headers['x-powered-by'] = 'route'

			return [1]
		})

	for (const [path, body, poweredBy] of [
		['/text', 'text', 'elysia'],
		['/number', '1', 'elysia'],
		['/null', '', 'elysia'],
		['/set', '[1]', 'route'],
		// after `/set`: what one request sets is not the next one's default
		['/json', '{"a":1}', 'elysia']
	]) {
		const response = await app.handle(
			new Request(`http://localhost${path}`)
		)
		const text = await response.text()

		if (
			response.status !== 200 ||
			text !== body ||
			response.headers.get('x-powered-by') !== poweredBy
		)
			throw new Error(
				`❌ ${format} Node.js ${path} with .headers() answered ${response.status} ${text}`
			)
	}

	console.log(`✅ ${format} Node.js sends the defaults of .headers()`)
}
