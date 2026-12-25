import { Elysia, t, TypeSystem } from '../../../src'

// `normalize: false` keeps the build wired (validators run on live TypeBox),
// the only mode where `TypeSystem.Locale.Set` reaches validation messages
export const app = new Elysia({ normalize: false })
	.onError(({ error }) => (error as Error).message)
	.post(
		'/',
		{ body: t.Object({ name: t.String() }) },
		({ body }) => body.name
	)
	.post(
		'/union',
		{
			body: t.Union([
				t.Object({ a: t.String() }),
				t.Object({ b: t.Number() })
			])
		},
		({ body }) => body
	)

if (!process.env.ELYSIA_AOT_BUILD) {
	const send = async () =>
		(
			await app.handle(
				new Request('http://localhost', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ name: 1 })
				})
			)
		).text()

	const before = await send()
	TypeSystem.Locale.Set(TypeSystem.Locale.de_DE)

	console.log(JSON.stringify([before, await send()]))
}
