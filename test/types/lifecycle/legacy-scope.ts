import { Elysia } from '../../../src'

// 1.x `{ as }` hook options were removed in 2.0 in favor of literal scopes
{
	const app = new Elysia()

	// @ts-expect-error 1.x `{ as }` object scope removed in 2.0
	app.derive({ as: 'scoped' }, () => ({ name: 'hare' as const }))
	// @ts-expect-error 1.x `{ as }` object scope removed in 2.0
	app.mapDerive({ as: 'global' }, () => ({ name: 'hare' as const }))
	// @ts-expect-error 1.x `{ as }` object scope removed in 2.0
	app.onBeforeHandle({ as: 'scoped' }, () => {})
	// @ts-expect-error 1.x `{ as }` object scope removed in 2.0
	app.onTransform({ as: 'local' }, () => {})
	// @ts-expect-error 1.x `{ as }` object scope removed in 2.0
	app.onError({ as: 'global' }, () => {})
	// @ts-expect-error 1.x `{ as }` object scope removed in 2.0
	app.trace({ as: 'scoped' }, () => {})
}

// The unprefixed 2.0-beta names are gone.
{
	const app = new Elysia()

	// @ts-expect-error renamed to onRequest
	app.request(() => {})
	// @ts-expect-error renamed to onParse
	app.parse(() => {})
	// @ts-expect-error renamed to onTransform
	app.transform(() => {})
	// @ts-expect-error renamed to onBeforeHandle
	app.beforeHandle(() => {})
	// @ts-expect-error renamed to onAfterHandle
	app.afterHandle(() => {})
	// @ts-expect-error renamed to onAfterResponse
	app.afterResponse(() => {})
	// @ts-expect-error renamed to onError
	app.error(() => {})
	// @ts-expect-error renamed to onStart
	app.setup(() => {})
	// @ts-expect-error renamed to onStop
	app.cleanup(() => {})
}

export {}
