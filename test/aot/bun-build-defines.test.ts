import { expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const requirePublic = createRequire(import.meta.url)

it.each(['esm', 'cjs'] as const)(
	'captures shared imports with the Bun.build defines of each entry (%s)',
	async (format) => {
		const cjs = format === 'cjs'
		const ext = cjs ? 'cjs' : 'ts'
		const { aot } = cjs
			? (requirePublic(
					'elysia/plugin/aot/bun'
				) as typeof import('../../src/plugin/aot/bun'))
			: await import('elysia/plugin/aot/bun')

		const dir = await mkdtemp(join(import.meta.dir, '_shared-define-'))
		try {
			await writeFile(
				join(dir, 'settings.' + ext),
				cjs
					? 'exports.version = BUILD_VERSION'
					: 'export const version = BUILD_VERSION'
			)
			// The second entry is new to the plugin but its settings module
			// would still be cached with the first build's route.
			for (const version of ['first', 'second']) {
				const entry = join(dir, version + '.' + ext)
				await writeFile(
					entry,
					(cjs
						? "const { Elysia } = require('elysia')\nconst { version } = require('./settings.cjs')\n"
						: "import { Elysia } from 'elysia'\nimport { version } from './settings'\n") +
						"const app = new Elysia().get('/' + version + '/:id', ({ params }) => params.id)\n" +
						(cjs ? 'module.exports = { app }' : 'export { app }')
				)
				const result = await Bun.build({
					entrypoints: [entry],
					outdir: join(dir, 'out'),
					target: 'bun',
					format,
					define: { BUILD_VERSION: JSON.stringify(version) },
					plugins: [aot(entry, { strip: true, target: 'bun' })]
				})
				expect(result.success, String(result.logs)).toBe(true)
				const run = Bun.spawnSync({
					timeout: 15_000,
					cmd: [
						process.execPath,
						'--no-install',
						'--eval',
						`const mod = await import(${JSON.stringify(result.outputs[0]!.path)})
					const app = mod.app ?? mod.default.app
					const response = await app.handle(new Request('http://localhost/${version}/ok'))
					console.log(response.status, await response.text())`
					]
				})
				expect(run.exitCode, run.stderr.toString()).toBe(0)
				expect(
					run.stdout.toString().trim(),
					run.stderr.toString()
				).toBe('200 ok')
			}
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	}
)
