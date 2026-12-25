import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { aot } from 'elysia/plugin/aot/bun'

/**
 * `bun build --compile --aot` resolves `elysia` to `src/` through the "aot"
 * export condition, the plugin itself runs from `dist/`. Taking `t.*` from the
 * plugin's copy gives the bundle two `file-type` modules: one collects the
 * content checks, the other queues them, and every upload passes unchecked
 */
const ENTRY = 'test/aot/fixtures/mode-file-app.ts'
const PNG = new Uint8Array([137, 80, 78, 71])
const SCRIPT = new TextEncoder().encode('<script>alert(1)</script>')

let dir: string

beforeAll(async () => {
	dir = await mkdtemp(join(import.meta.dir, '_single-copy-'))
})

afterAll(() => rm(dir, { recursive: true, force: true }))

async function build(copy: string, conditions: string[]) {
	const previous = process.env.ELYSIA_AOT_BUILD
	try {
		const result = await Bun.build({
			entrypoints: [ENTRY],
			target: 'bun',
			conditions,
			sourcemap: 'external',
			plugins: [aot(ENTRY)]
		})
		const [bundle, map] = result.outputs
		const file = join(dir, `${copy}.mjs`)
		await Bun.write(file, bundle!)

		return { file, sources: (await map!.json()).sources as string[] }
	} finally {
		if (previous === undefined) delete process.env.ELYSIA_AOT_BUILD
		else process.env.ELYSIA_AOT_BUILD = previous
	}
}

const upload = (app: any, content: Uint8Array) => {
	const body = new FormData()
	body.append(
		'file',
		new File([content as any], 'a.png', { type: 'image/png' })
	)

	return app
		.handle(new Request('http://localhost/upload', { method: 'POST', body }))
		.then((response: Response) => response.status)
}

describe('AOT plugin bundles one copy of Elysia', () => {
	for (const [copy, conditions] of [
		['dist', []],
		['src', ['aot']]
	] as [string, string[]][])
		it(`checks file contents when elysia resolves to ${copy}/`, async () => {
			const { file, sources } = await build(copy, conditions)
			const other = copy === 'dist' ? 'src' : 'dist'

			const { app } = await import(file)
			expect(await upload(app, SCRIPT)).toBe(422)
			expect(await upload(app, PNG)).toBe(200)

			expect(
				sources.some((x) => x.includes(`${copy}/type/elysia/file-type`))
			).toBe(true)
			expect(
				sources.filter((x) => x.includes(`${other}/type/`))
			).toEqual([])
		})
})
