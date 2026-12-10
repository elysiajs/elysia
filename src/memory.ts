import { clearSucroseCache } from './sucrose'
import { clearContextCache } from './context'

import { isBun } from './constants'
import { Validator } from './validator'

export function flushMemory() {
	clearSucroseCache()
	clearContextCache()
	Validator.clear()

	if (isBun) Bun.gc()
	else globalThis.gc?.()
}
