import { Elysia, t } from 'elysia'

// #2024: `normalize: false` keeps the build wired; nothing can set a cookie,
// so `cookie/*` is stubbed (see wired-cookie-app.ts)
export const app = new Elysia({ normalize: false }).get(
	'/',
	{
		response: t.Object({
			status: t.Union([t.Literal('ok'), t.Literal('degraded')])
		})
	},
	() => ({ status: 'ok' as const })
)
