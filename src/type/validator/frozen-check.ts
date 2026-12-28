import { Build } from '../typebox-value'
import type { CapturedValidator, CheckBuildResult } from '../../compile/aot'
import { alignBuildExternals, reconstructCheck } from '../../compile/aot-emit'
import { collectCustomErrorNodes, customErrorSchemas } from './custom-error'

export function buildFrozenCheck(
	build: CheckBuildResult | undefined,
	node: any
):
	| {
			identifier: string
			checkDefs: string
			checkValue: string
			external: boolean
	  }
	| undefined {
	if (!build?.functions?.length || !build.entry) return

	// the live schema must reproduce this build's externals
	const aligned = alignBuildExternals(build, node)
	if (!aligned) return
	const check = reconstructCheck(aligned)

	return {
		identifier: aligned.external.identifier,
		checkDefs: check.defs,
		checkValue: check.value,
		external: aligned.external.variables.length > 0
	}
}

export function captureCustomErrors(
	schema: unknown
): CapturedValidator['customErrors'] | undefined {
	const ceNodes = collectCustomErrorNodes(
		schema as any,
		[],
		[],
		new WeakSet()
	)
	if (!ceNodes.length) return

	return customErrorSchemas(ceNodes).map((node) => {
		try {
			return buildFrozenCheck(
				Build(node) as unknown as CheckBuildResult,
				node
			)
		} catch {}
	})
}
