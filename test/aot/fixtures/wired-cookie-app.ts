import { Elysia, t } from 'elysia'

// a cookie route keeps the cookie jar, `normalize: false` keeps the build wired
export const app = new Elysia({ normalize: false })
	.get('/', ({ cookie: { a } }) => a.value ?? 'none')
	.post(
		'/u',
		{
			body: t.Union([
				t.Object({ a: t.String() }),
				t.Object({ b: t.Number() })
			])
		},
		({ body }) => body
	)
