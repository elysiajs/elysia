import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { aot } from '../../src/plugin/aot/bun'

/**
 * `bun build --compile --aot --no-compile-function-source` turns every
 * `fn.toString()` into `[native code]`. A stripped app must replay what the
 * build read from the source: inferring again reads "uses everything", which
 * needs the cookie modules the build removed, and hashes a route differently
 * from its own manifest
 */
const RUN = resolve(import.meta.dir, 'fixtures/hidden-source-run.ts')
const SRC = resolve(import.meta.dir, '../../src/compile')

const COOKIE_STUB = 'cookie support was stripped'

let dir: string

beforeAll(async () => {
	dir = await mkdtemp(join(import.meta.dir, '_hidden-source-'))
})

afterAll(() => rm(dir, { recursive: true, force: true }))

async function build(name: string) {
	const entry = `test/aot/fixtures/${name}.ts`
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
		const code = await result.outputs[0]!.text()
		const file = join(dir, `${name}.mjs`)
		await Bun.write(file, code)

		return { code, file }
	} finally {
		if (previous === undefined) delete process.env.ELYSIA_AOT_BUILD
		else process.env.ELYSIA_AOT_BUILD = previous
	}
}

async function run(
	file: string,
	source: 'hidden' | 'visible',
	...paths: string[]
) {
	const child = Bun.spawn([process.execPath, RUN, file, source, ...paths], {
		stdout: 'pipe',
		stderr: 'pipe'
	})
	const [stdout, stderr] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text()
	])

	return { stderr, answers: stdout && JSON.parse(stdout) }
}

describe('stripped AOT app without function source', () => {
	it('serves WebSocket and transform routes with cookies stripped', async () => {
		const { code, file } = await build('hidden-source-app')
		// a build that kept cookie support would hide a wrong cookie inference
		expect(code).toContain(COOKIE_STUB)

		for (const source of ['hidden', 'visible'] as const)
			expect(
				await run(
					file,
					source,
					'/',
					'/user/1',
					'ws:/plain',
					'ws:/transform'
				)
			).toEqual({
				stderr: '',
				answers: [
					[200, 'ran', 'hello'],
					[200, 'ran', '{"id":1}'],
					'ping',
					'ping'
				]
			})
	})

	it('still gives a WebSocket route the cookies it reads', async () => {
		const { code, file } = await build('hidden-source-cookie-app')
		expect(code).not.toContain(COOKIE_STUB)

		for (const source of ['hidden', 'visible'] as const)
			expect(await run(file, source, 'ws:/cookie')).toEqual({
				stderr: '',
				answers: ['himari']
			})
	})
})
