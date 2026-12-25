import { Elysia } from '../../../src'

declare const BUILD_VERSION: string
declare const SHADOWED: string

export const app = new Elysia().get(`/${BUILD_VERSION}/${SHADOWED}`, () => 'ok')
