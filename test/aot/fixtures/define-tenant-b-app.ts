import { Elysia } from '../../../src'

declare const TENANT: string

// reads after the capture of `define-tenant-a-app` has finished
await new Promise((resolve) => setTimeout(resolve, 40))

export const app = new Elysia().get(`/tenant/${TENANT}`, () => 'ok')
