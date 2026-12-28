/** A handler-JIT entry point the frozen replay can trip over. */
export type JITProbeReason =
	| 'sucrose'
	| 'handler:new-function'
	| 'handler:indexed-duplicate'

export interface JITProbeResult {
	/** No route needs sucrose, handler codegen, or indexed duplicate replay. */
	jit: boolean
	reasons: JITProbeReason[]
}

let reasons: Set<JITProbeReason> | undefined

export const recordJitProbe = (reason: JITProbeReason) => {
	reasons?.add(reason)
}

export abstract class JITProbe {
	static readonly record = recordJitProbe

	static begin() {
		reasons = new Set()
	}

	static end(): JITProbeResult {
		const fired = reasons ? [...reasons] : []
		reasons = undefined

		return { jit: fired.length === 0, reasons: fired }
	}
}
