// Static on purpose: a lazy `require` resolves against the wrong module graph
// once Elysia is inlined by a pipeline that keeps `require` as-is (plain
// Rollup output, Vite's SSR module runner), and no sync fallback can fix that.
// Named imports only: a namespace import makes Rolldown pull its runtime,
// which imports `node:module`, into browser and workerd bundles
import { primitiveOverrides } from './elysia/primitives'
import { extendedOverrides } from './elysia/extended'
import { setupTypebox } from './compat'
import { TypeBoxValidator } from './validator/index'
import { fileType, setFileTypeDetector } from './elysia/file-type'
import { loadTypeNamespace, markTypeUsed } from './typebox-type'
import { typeSystem } from './typebox-system-require'
import { snapshotHookSchemas, snapshotSchema } from '../schema-snapshot'

export const loadPrimitives = () => ({ primitiveOverrides })
export const loadExtended = () => ({ extendedOverrides })
export const loadCompat = () => ({ setupTypebox })
export const loadValidator = () => ({ TypeBoxValidator })
export const isValidatorLoaded = () => true
export const loadFileType = () => ({ fileType, setFileTypeDetector })
export const loadTypeboxType = () => ({ loadTypeNamespace, markTypeUsed })
export const isTypeboxTypeLoaded = () => true
export const loadTypeboxSystemRequire = (): {
	typeSystem: typeof typeSystem
} => ({ typeSystem })
export const loadSchemaSnapshot = () => ({
	snapshotHookSchemas,
	snapshotSchema
})
