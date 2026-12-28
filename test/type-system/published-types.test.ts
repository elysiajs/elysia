import { describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import { Glob } from 'bun'

const DIST = resolve(import.meta.dir, '../../dist')

const publishedTypes = async () => {
	const files: [path: string, source: string][] = []
	for await (const path of new Glob('**/*.d.ts').scan(DIST))
		files.push([path, await Bun.file(resolve(DIST, path)).text()])

	return files
}

// reads the output of `bun run build`
describe('published types', () => {
	// an inferred return type is written out with whatever it is made of. In
	// another TypeBox version these internals take other parameters, the error
	// hides behind `skipLibCheck` and the user's type becomes `any`
	it("don't spell out TypeBox internals", async () => {
		const files = await publishedTypes()

		expect(files.length).toBeGreaterThan(0)
		expect(
			files.flatMap(([path, source]) =>
				/\bStatic(Type|Direction)</.test(source) ? path : []
			)
		).toEqual([])
	})

	// `bun publish` leaves a nested node_modules out of the tarball
	it("don't import from a vendored package", async () => {
		expect(
			(await publishedTypes()).flatMap(([path, source]) =>
				/from ["'][./]+node_modules\//.test(source) ? path : []
			)
		).toEqual([])
	})
})
