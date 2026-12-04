import { Elysia } from '../../../src'

declare const TENANT: string

// reads while the capture of `define-tenant-b-app` is still waiting
await new Promise((resolve) => setTimeout(resolve, 10))

export const app = new Elysia().get(`/tenant/${TENANT}`, () => 'ok')
