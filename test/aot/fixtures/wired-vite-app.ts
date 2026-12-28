import { Elysia, t } from '../../../src'

// `normalize: false` leaves no mirror to freeze, so the build stays wired
export const app = new Elysia({ normalize: false })
	.get('/n', { query: t.Object({ n: t.Numeric() }) }, ({ query }) => query.n)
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
