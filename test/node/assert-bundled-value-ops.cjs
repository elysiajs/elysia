const { cp, mkdir, mkdtemp, rm, symlink, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

const root = join(__dirname, '../..')

// A plain Rollup bundle on Node has no `require` and no file of Elysia next to it.
// It finds the installed one, or it would clean with TypeBox's own functions
module.exports = async () => {
	const dir = await mkdtemp(join(tmpdir(), 'elysia-bundled-'))

	const answer = async (name, install) => {
		const app = join(dir, name)
		const installed = join(app, 'node_modules/elysia')

		await cp(join(root, 'dist'), join(app, 'dist'), {
			recursive: true,
			filter: (file) => !/typebox-value-ops\.m?js$/.test(file)
		})
		await mkdir(join(app, 'node_modules'))
		await install(installed)

		const { Elysia, t } = await import(join(app, 'dist/index.mjs'))
		const day = t
			.Codec(t.String())
			.Decode((value) => new Date(value))
			.Encode((value) => value.toISOString().slice(0, 10))

		const response = await new Elysia()
			.get(
				'/',
				{
					response: t.Union([
						t.Object({ at: t.String(), user: t.Any() }),
						t.Object({ at: day, user: t.Object({ id: t.String() }) })
					])
				},
				() => ({ at: new Date(0), user: { id: '1', passwordHash: 'x' } })
			)
			.handle(new Request('http://localhost/'))

		return `${response.status} ${await response.text()}`
	}

	try {
		await symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'junction')

		const bundled = await answer('bundled', (installed) =>
			symlink(root, installed, 'junction')
		)
		if (bundled !== '200 {"at":"1970-01-01","user":{"id":"1"}}')
			throw new Error(`❌ bundled for Node.js answered ${bundled}`)

		const broken = await answer('broken', async (installed) => {
			await mkdir(installed)
			await writeFile(
				join(installed, 'package.json'),
				'{"name":"elysia","exports":{"./value-ops":"./broken.mjs"}}'
			)
			await writeFile(join(installed, 'broken.mjs'), 'throw new Error("broken")')
		})
		if (!/^500 .*Failed to compile route/.test(broken))
			throw new Error(`❌ a broken install on Node.js answered ${broken}`)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}

	console.log('✅ bundled for Node.js sends declared fields only')
}
