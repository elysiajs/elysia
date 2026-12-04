import { describe, it, expect } from 'bun:test'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'

const REGISTER_FROM = resolve(import.meta.dir, '../../src/compile/aot.ts')
const ROUTE_SHAPE_FROM = resolve(
	import.meta.dir,
	'../../src/compile/handler/route-shape.ts'
)

const fixture = (name: string) =>
	resolve(import.meta.dir, 'fixtures', `define-${name}-app.ts`)

// #1994: capture evaluates the entry in the build process, where the bundler
// has replaced nothing yet, so a constant from `define` was a ReferenceError
describe('AOT define', () => {
	it("captures an entry that reads Bun.build's define", async () => {
		const { aot } = await import('../../src/plugin/aot/bun')
		const directory = await mkdtemp(join(tmpdir(), 'elysia-aot-define-'))
		const entry = resolve(import.meta.dir, 'fixtures/define-app.ts')

		try {
			const result = await Bun.build({
				entrypoints: [entry],
				outdir: directory,
				define: {
					BUILD_VERSION: '"1.2.3"',
					BUILD_FLAGS: '{"beta":true}'
				},
				plugins: [
					aot(entry, {
						registerFrom: REGISTER_FROM,
						routeShapeFrom: ROUTE_SHAPE_FROM
					})
				],
				target: 'bun'
			})

			expect(result.success).toBe(true)
			const run = Bun.spawnSync({
				cmd: [
					process.execPath,
					'--no-install',
					result.outputs[0]!.path
				],
				cwd: directory
			})

			expect(run.stderr.toString()).toBe('')
			expect(JSON.parse(run.stdout.toString())).toEqual({
				version: '1.2.3',
				beta: true
			})
		} finally {
			await rm(directory, { recursive: true, force: true })
		}

		// a build constant is not left behind in the build process
		expect('BUILD_VERSION' in globalThis).toBe(false)
		expect('BUILD_FLAGS' in globalThis).toBe(false)
	})

	it('gives the capture what the bundle gets, and takes it back', async () => {
		const { generateCompiledArtifacts } =
			await import('../../src/plugin/aot/core')
		const environment = process.env.NODE_ENV

		;(globalThis as any).SHADOWED = 'host'

		try {
			const { source } = await generateCompiledArtifacts(
				fixture('option'),
				{
					registerFrom: REGISTER_FROM,
					routeShapeFrom: ROUTE_SHAPE_FROM,
					define: {
						BUILD_VERSION: '"1.2.3"',
						// the bundler replaces the identifier whatever the
						// build process holds under that name
						SHADOWED: '"bundle"',
						// replaced in the bundle, undefined until then
						'process.env.NODE_ENV': '"production"',
						// not a value the build can produce
						NOT_JSON: 'someIdentifier'
					}
				}
			)

			expect(source).toContain('"/1.2.3/bundle"')
			expect((globalThis as any).SHADOWED).toBe('host')
			expect(process.env.NODE_ENV).toBe(environment)
			expect('NOT_JSON' in globalThis).toBe(false)
			expect('BUILD_VERSION' in globalThis).toBe(false)
		} finally {
			delete (globalThis as any).SHADOWED
		}
	})

	it('keeps the constants of two captures apart', async () => {
		const { generateCompiledArtifacts } =
			await import('../../src/plugin/aot/core')
		const capture = (tenant: string) =>
			generateCompiledArtifacts(fixture(`tenant-${tenant}`), {
				registerFrom: REGISTER_FROM,
				routeShapeFrom: ROUTE_SHAPE_FROM,
				define: { TENANT: JSON.stringify(tenant) }
			})

		const [a, b] = await Promise.all([capture('a'), capture('b')])

		expect(a.source).toContain('"/tenant/a"')
		expect(b.source).toContain('"/tenant/b"')
		expect('TENANT' in globalThis).toBe(false)
	})
})
