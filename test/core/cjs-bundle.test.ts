import { describe, it, expect } from 'bun:test'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'

const ELYSIA = resolve(import.meta.dir, '../../src')

// elysiajs/elysia#1973: Bun's CommonJS output rewrites `import.meta.url` and
// leaves any other `import.meta` as written, which Node refuses to parse and
// `bun build --compile --bytecode` refuses to compile. The bundle of an app
// with a schema, which loads TypeBox and exact-mirror lazily, must have none
describe('CommonJS bundle', () => {
	it('has no import.meta left for the runtime to reject', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'elysia-cjs-bundle-'))
		const entry = join(directory, 'app.ts')

		try {
			await writeFile(
				entry,
				`import { Elysia, t } from ${JSON.stringify(ELYSIA)}\n` +
					`const app = new Elysia().post('/', { body: t.Object({ a: t.String() }) }, ({ body }) => body)\n` +
					`app.handle(new Request('http://localhost/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":"x","b":1}' })).then((r) => r.text()).then(console.log)\n`
			)

			const result = await Bun.build({
				entrypoints: [entry],
				outdir: directory,
				format: 'cjs',
				target: 'node'
			})

			expect(result.success).toBe(true)

			const output = result.outputs[0]!
			expect(await output.text()).not.toContain('import.meta')

			const run = Bun.spawnSync({
				cmd: [process.execPath, '--no-install', output.path],
				cwd: directory
			})

			expect(run.stderr.toString()).toBe('')
			expect(run.stdout.toString().trim()).toBe('{"a":"x"}')
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	})
})
