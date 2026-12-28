// A returned function is called, as in 1.x. Node's Response turns a function
// into its source text, which the app never meant to publish
module.exports = async (Elysia, format) => {
	const kinds = {
		sync: () => 'called',
		async: async () => 'called',
		generator: function* () {
			yield 'called'
		},
		'async-generator': async function* () {
			yield 'called'
		}
	}

	const app = new Elysia()
	for (const kind in kinds) app.get(`/${kind}`, () => kinds[kind])

	for (const kind in kinds) {
		const response = await app.handle(
			new Request(`http://localhost/${kind}`)
		)
		const text = await response.text()

		if (text !== 'called')
			throw new Error(
				`❌ ${format} Node.js returned ${kind} function was sent as ${JSON.stringify(text)}`
			)
	}

	console.log(`✅ ${format} Node.js calls a returned function`)
}
