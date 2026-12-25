import { Elysia } from '../../../src'

export const app = new Elysia({
	cookie: { secrets: 'secret', sign: ['session'] }
}).get('/', ({ cookie: { session } }) => {
	session!.value = 'himari'

	return 'ok'
})

app.listen(0, async (server) => {
	const response = await fetch(server!.url)

	console.log(response.headers.get('set-cookie'))
	process.exit(0)
})
