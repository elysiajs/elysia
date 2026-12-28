import { clearSucroseCache } from './sucrose'
import { clearContextCache } from './context'
import { clearSchemaInternCache } from './schema-snapshot'

import { isBun } from './constants'
import { Validator } from './validator'

export function flushMemory() {
	clearSucroseCache()
	clearContextCache()
	clearSchemaInternCache()
	Validator.clear()

	if (isBun) Bun.gc()
	else globalThis.gc?.()
}
