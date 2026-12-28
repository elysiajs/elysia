import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { aot } from '../../src/plugin/aot/bun'

const SRC = resolve(import.meta.dir, '../../src/compile')
const entry = 'test/aot/fixtures/trim-app.ts'

const bun = async (...args: string[]) => {
	const child = Bun.spawn([process.execPath, ...args], {
		stdout: 'pipe',
		stderr: 'pipe'
	})
	const [stdout, stderr] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text()
	])

	return stdout + stderr
}

const canTrim = (await bun('compile', '--help')).includes('--trim')

let dir: string

beforeAll(async () => {
	dir = await mkdtemp(join(import.meta.dir, '_trim-'))
})

afterAll(() => rm(dir, { recursive: true, force: true }))

describe('bun compile --trim', () => {
	// one call Bun can't follow, eg. a spread into `Bun.serve` or a dynamic
	// `node:crypto`, keeps its bundler and interpreter: 54 MB instead of 37 MB
	it.skipIf(!canTrim)(
		'removes the bundler and interpreter from a signed-cookie app',
		async () => {
			const previous = process.env.ELYSIA_AOT_BUILD
			try {
				const result = await Bun.build({
					entrypoints: [entry],
					target: 'bun',
					plugins: [
						aot(entry, {
							registerFrom: `${SRC}/aot.ts`,
							routeShapeFrom: `${SRC}/handler/route-shape.ts`,
							strip: true
						})
					]
				})
				await Bun.write(join(dir, 'app.js'), result.outputs[0]!)
			} finally {
				if (previous === undefined) delete process.env.ELYSIA_AOT_BUILD
				else process.env.ELYSIA_AOT_BUILD = previous
			}

			const report = await bun(
				'compile',
				'--production',
				'--trim',
				'--explain=trim',
				'--disallow-code-generation-from-strings',
				`--outfile=${join(dir, 'app')}`,
				join(dir, 'app.js')
			)

			expect(
				report
					.split('\n')
					.filter((line) =>
						/trim: (blocked by|kept .*\((bundler|interpreter)\))/.test(
							line
						)
					)
			).toEqual([])
			expect(report).toContain('(bundler): unused')

			const cookie = await new Response(
				Bun.spawn([join(dir, 'app')], { stdout: 'pipe' }).stdout
			).text()
			expect(cookie).toStartWith('session=himari.')
		},
		60_000
	)
})
