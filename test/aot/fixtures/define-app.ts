import { Elysia } from '../../../src'

declare const BUILD_VERSION: string
declare const BUILD_FLAGS: { beta: boolean }

// read while the module evaluates, as the capture does at build
const version = BUILD_VERSION
const beta = BUILD_FLAGS.beta

export const app = new Elysia().get('/build', () => ({ version, beta }))

if (!process.env.ELYSIA_AOT_BUILD)
	console.log(await (await app.handle('http://localhost/build')).text())
