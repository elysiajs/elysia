import { Elysia, setFileTypeDetector, t } from 'elysia'

setFileTypeDetector(async (file) =>
	new Uint8Array(await file.arrayBuffer())[0] === 137
		? 'image/png'
		: 'text/plain'
)

export const app = new Elysia().post(
	'/upload',
	{ body: t.Object({ file: t.File({ type: 'image/png' }) }) },
	({ body }) => ({ received: true, name: body.file.name })
)
