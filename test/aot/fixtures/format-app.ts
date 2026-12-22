import { Elysia, t } from 'elysia'

export const app = new Elysia().post(
	'/',
	{ body: t.Object({ email: t.String({ format: 'email' }) }) },
	({ body }) => body.email
)
