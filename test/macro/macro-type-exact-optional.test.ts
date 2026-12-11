import { describe, it, expect } from 'bun:test'
import {
	existsSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../..')
const DIST_DTS = join(ROOT, 'dist/index.d.ts')
const TSC = join(ROOT, 'node_modules/.bin/tsc')

// #2072: `macroType<L>()` returns `L | undefined`, so `$type` declarations and
// `infer` patterns must accept `| undefined` under `exactOptionalPropertyTypes`.
describe('macroType under exactOptionalPropertyTypes', () => {
	it('applies function, object, option, and schema lambdas with exactOptionalPropertyTypes: true', () => {
		if (!existsSync(DIST_DTS)) {
			console.warn(
				'dist/ absent — skipping exactOptionalPropertyTypes check (run `bun run build` first)'
			)
			return
		}

		const dir = realpathSync(
			mkdtempSync(join(tmpdir(), 'elysia-macro-exact-optional-'))
		)

		try {
			writeFileSync(
				join(dir, 'repro.ts'),
				`import { Elysia, macroType, t, type MacroTypeLambda } from 'elysia'

interface Role extends MacroTypeLambda {
	output: Record<'role', this['input']>
}

// 1. Function form: output lambda applies
new Elysia()
	.macro({
		role: (role: 'admin' | 'member') => ({
			$type: macroType<Role>(),
			derive: () => ({ role })
		})
	})
	.get('/admin', { role: 'admin' }, ({ role }) => {
		const admin: 'admin' = role
		return admin
	})

// 2. Object form: accepted and output lambda applies
new Elysia()
	.macro({
		flag: { $type: macroType<Role>(), derive: () => ({}) }
	})
	.get('/flag', { flag: true }, ({ role }) => {
		const enabled: true = role
		return enabled
	})

// 3. Option lambda applies
interface LiveOption<Ctx> {
	topic?: (ctx: Ctx) => string
}
interface Live extends MacroTypeLambda {
	option: LiveOption<this['context']>
}
new Elysia()
	.decorate('db', 'sqlite' as const)
	.macro({
		live: (_option: LiveOption<any>) => ({
			$type: macroType<Live>(),
			beforeHandle() {}
		})
	})
	.get(
		'/live',
		{
			live: {
				topic: ({ db }) => {
					const name: 'sqlite' = db
					return name
				}
			}
		},
		() => 'ok'
	)

// 4. Schema lambda replaces erased response schema
interface RespLambda extends MacroTypeLambda {
	response: ReturnType<typeof t.String>
}
new Elysia()
	.macro({
		resp: (_enabled: true) => ({
			$type: macroType<RespLambda>(),
			response: t.Number()
		})
	})
	.get('/resp', { resp: true }, () => 'ok')
	// @ts-expect-error lambda response schema rejects non-string return
	.get('/resp-bad', { resp: true }, () => 123)

// 5. Annotated $type?: Lambda | undefined
const annotated: { $type?: Role | undefined; beforeHandle(): void } = {
	beforeHandle() {}
}
new Elysia()
	.macro({ annotated })
	.get('/annotated', { annotated: true }, ({ role }) => {
		const enabled: true = role
		return enabled
	})

// 6. Explicit $type: undefined without a lambda leaves macro types intact
new Elysia()
	.macro({
		plain: (_opt: { ok: boolean }) => ({
			$type: undefined,
			response: t.String(),
			derive: () => ({ val: 42 as const })
		})
	})
	.get('/plain', { plain: { ok: true } }, ({ val }) => {
		const n: 42 = val
		return String(n)
	})
	// @ts-expect-error response schema remains enforced
	.get('/plain-bad-resp', { plain: { ok: true } }, () => 123)
	// @ts-expect-error option type remains enforced
	.get('/plain-bad-opt', { plain: { ok: 'no' } }, () => 'ok')
`
			)

			writeFileSync(
				join(dir, 'tsconfig.json'),
				JSON.stringify({
					compilerOptions: {
						strict: true,
						exactOptionalPropertyTypes: true,
						skipLibCheck: true,
						noEmit: true,
						target: 'ES2022',
						lib: ['ESNext'],
						module: 'ESNext',
						moduleResolution: 'bundler',
						types: ['bun'],
						typeRoots: [join(ROOT, 'node_modules/@types')],
						paths: {
							elysia: [DIST_DTS],
							'elysia/*': [join(ROOT, 'dist/*')]
						}
					},
					include: ['repro.ts']
				})
			)

			const proc = Bun.spawnSync({
				cmd: [TSC, '-p', dir],
				cwd: dir,
				stdout: 'pipe',
				stderr: 'pipe'
			})

			const output = proc.stdout.toString() + proc.stderr.toString()
			expect(proc.exitCode, output).toBe(0)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
