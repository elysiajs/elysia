/**
 * Synchronous `require` resolving from the CALLER's module: pass its own
 * `import.meta.url`, the one `import.meta` read every CJS build rewrites
 * (Bun's leaves any other in place, a syntax error in its CJS output)
 *
 * Never swapped by the AOT build plugin
 */
export const syncRequire = (
	url: string
): ((specifier: string) => any) | undefined =>
	(globalThis as any).process
		?.getBuiltinModule?.('module')
		?.createRequire(url)
