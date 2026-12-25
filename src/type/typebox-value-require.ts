import { syncRequire } from './sync-require'
import type { TypeboxNamespaces } from './typebox-value'
import type { TypeboxTypeNamespaces } from './typebox-type'
import { typeNamespace } from './typebox-type-require'

const fromOps = (
	ops: typeof import('./typebox-value-ops')
): TypeboxNamespaces => ({
	value: ops,
	schema: {
		Compile: ops.SchemaCompile,
		Build: ops.Build,
		NextStack: ops.NextStack,
		Resolve: { Ref: ops.ResolveRef },
		Stack: ops.Stack
	},
	compile: { Compile: ops.Compile },
	guard: { IsMultipleOf: ops.IsMultipleOf }
})

/* eslint-disable @typescript-eslint/no-require-imports -- lazy load bundlers can follow */
export const requireTypebox = (): TypeboxNamespaces | undefined => {
	// a foreign global `require` that throws falls back to the caller's loader
	if (typeof require === 'function')
		try {
			return fromOps(require('./typebox-value-ops'))
		} catch {}

	// ESM on Node has no `require`, a bundle finds the installed file by name
	const req = syncRequire(import.meta.url)
	if (req)
		try {
			return fromOps(req('elysia/value-ops'))
		} catch (error) {
			const { code } = error as NodeJS.ErrnoException

			// only a bundle can run without it
			if (
				code !== 'MODULE_NOT_FOUND' &&
				code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED'
			)
				throw error
		}
}

// A computed specifier here made bundled servers load a second, unbundled
// TypeBox from node_modules on listen (+40 ms, +20 MB)
//
// One at a time, smallest graph first (system ⊂ type ⊂ value): parallel roots
// fan out all ~680 modules at once, ~2 MB more RSS and ~12 ms slower on Bun
export const importTypebox: () =>
	| Promise<[TypeboxTypeNamespaces, TypeboxNamespaces]>
	| undefined = async () => {
	const system = await import('./typebox-system-lite')
	const type = typeNamespace(system.Memory)
	const ops = await import('./typebox-value-ops')

	return [{ type, system }, fromOps(ops)]
}
