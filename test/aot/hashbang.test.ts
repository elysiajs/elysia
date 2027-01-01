import { expect, it } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import * as esbuild from 'esbuild'

const hashbang = '#!/usr/bin/env bun'

it.each(['bun', 'esbuild'])(
	'keeps the hashbang first in a stripped %s bundle',
	async (bundler) => {
		const directory = await mkdtemp(join(import.meta.dir, '_hashbang-'))
		const cjs = bundler === 'esbuild'
		const entry = join(directory, cjs ? 'app.cjs' : 'app.ts')
		const outdir = join(directory, 'dist')
		const bundle = join(outdir, 'app.js')

		try {
			// esbuild's reader keeps the BOM whereas Bun.file().text() strips it.
			await writeFile(
				entry,
				(cjs
					? `\uFEFF${hashbang}\r\n(() => {})()\nconst { Elysia } = require('elysia')\n`
					: `${hashbang}\nimport { Elysia } from 'elysia'\n`) +
					"const app = new Elysia().get('/:name', ({ params }) => params.name)\n" +
					(cjs ? 'module.exports = { app }' : 'export { app }')
			)
			if (cjs) {
				const { aot } = createRequire(import.meta.url)(
					'elysia/plugin/aot/esbuild'
				) as typeof import('../../src/plugin/aot/esbuild')
				await esbuild.build({
					entryPoints: [entry],
					outfile: bundle,
					platform: 'node',
					format: 'cjs',
					bundle: true,
					logLevel: 'silent',
					plugins: [aot(entry, { strip: true, target: 'bun' })]
				})
			} else {
				const { aot } = await import('elysia/plugin/aot/bun')
				const result = await Bun.build({
					entrypoints: [entry],
					outdir,
					target: 'bun',
					plugins: [aot(entry, { strip: true, target: 'bun' })]
				})
				expect(result.success, String(result.logs)).toBe(true)
			}

			expect(
				(await readFile(bundle, 'utf8')).startsWith(hashbang + '\n')
			).toBe(true)
			const mod = await import(bundle)
			const response = await (mod.app ?? mod.default.app).handle('/hello')
			expect(response.status).toBe(200)
			expect(await response.text()).toBe('hello')
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	}
)
