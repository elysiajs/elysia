import { Elysia, t } from '../../../src'

export const app = new Elysia().post(
	'/',
	{ body: t.Object({ name: t.String() }) },
	({ body }) => body.name
)

if (!process.env.ELYSIA_AOT_BUILD) {
	const send = (body: unknown) =>
		app.handle(
			new Request('http://localhost', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			})
		)

	console.log(
		JSON.stringify([
			(await send({ name: 'a' })).status,
			(await send({})).status
		])
	)
}
