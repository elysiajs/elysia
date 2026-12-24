import { afterEach, describe, expect, it, spyOn } from 'bun:test'

import { Elysia, t } from '../../src'
import { websocket } from '../../src/plugin/websocket'
import { signCookie } from '../../src/cookie/crypto'
import { Compiled } from '../../src/compile/aot'
import { Validator } from '../../src/validator'
import { captureArtifacts } from '../../src/plugin/aot/source'
import { evalRegistration } from '../aot/_manifest'
import typeboxPackage from '../../node_modules/typebox/package.json'

/**
 * a signing `t.Cookie` must behave like the inline form however it reaches a
 * route (model name, `t.Ref`, `$defs`, `t.Intersect` / `t.Union`, merge guard,
 * macro): a forged `session=admin` must not pass
 */

const SECRET = 'Fischl von Luftschloss Narfidort'

type App = Elysia<any, any, any, any, any, any, any, any>
type Form = [name: string, make: (schema: any) => App]

const handler = ({ cookie }: any) => {
	const seen = String(cookie.session.value)
	cookie.session.value = 'u1'
	return seen
}

const withCookie = (cookie: string) => ({ headers: { cookie } })

// sign `session` on the object, or give the field its own secret
const kinds: [
	kind: string,
	schema: (options?: Record<string, unknown>) => any,
	unsecret: () => any
][] = [
	[
		'object-level',
		(options) =>
			t.Cookie(
				{ session: t.Optional(t.String()) },
				{ secrets: SECRET, sign: ['session'], ...options }
			),
		() =>
			t.Cookie({ session: t.Optional(t.String()) }, { sign: ['session'] })
	],
	[
		'per-field',
		(options) =>
			t.Object({
				session: t.Cookie(t.Optional(t.String()), {
					secrets: SECRET,
					...options
				})
			}),
		() =>
			t.Object({
				session: t.Cookie(t.Optional(t.String()), { sign: true })
			})
	]
]

const forms: Form[] = [
	['inline', (s) => new Elysia().get('/', { cookie: s }, handler)],
	[
		'a model name',
		(s) =>
			new Elysia()
				.model({ Session: s })
				.get('/', { cookie: 'Session' }, handler)
	],
	[
		't.Ref to a model',
		(s) =>
			new Elysia()
				.model({ Session: s })
				.get('/', { cookie: t.Ref('Session') as any }, handler)
	],
	[
		'a model registered after the route',
		(s) =>
			new Elysia()
				.get('/', { cookie: 'Session' } as any, handler)
				.model({ Session: s })
	],
	[
		'a model aliasing another',
		(s) =>
			new Elysia()
				.model({ Session: s })
				.model({ Alias: t.Ref('Session') as any })
				.get('/', { cookie: 'Alias' } as any, handler)
	],
	[
		'a model registered by a plugin',
		(s) =>
			new Elysia()
				.use(new Elysia().model({ Session: s }))
				.get('/', { cookie: 'Session' } as any, handler)
	],
	[
		'a model that is a t.Cyclic',
		(s) =>
			new Elysia()
				.model({
					Session: t.Cyclic(
						{ Inner: s, Entry: t.Ref('Inner') },
						'Entry'
					) as any
				})
				.get('/', { cookie: 'Session' } as any, handler)
	],
	[
		't.Ref to a model that is a t.Cyclic',
		(s) =>
			new Elysia()
				.model({
					Session: t.Cyclic(
						{ Inner: s, Entry: t.Ref('Inner') },
						'Entry'
					) as any
				})
				.get('/', { cookie: t.Ref('Session') as any }, handler)
	],
	[
		't.Ref to a model registered by name',
		(s) =>
			new Elysia()
				.model('Session', s)
				.get('/', { cookie: t.Ref('Session') as any }, handler)
	],
	[
		't.Ref to a schema object',
		(s) => new Elysia().get('/', { cookie: t.Ref(s) as any }, handler)
	],
	[
		'a t.Cyclic alias chain',
		(s) =>
			new Elysia().get(
				'/',
				{
					cookie: t.Cyclic(
						{ Alias: t.Ref('Session'), Session: s },
						'Alias'
					) as any
				},
				handler
			)
	],
	[
		't.Intersect',
		(s) =>
			new Elysia().get(
				'/',
				{ cookie: t.Intersect([s, t.Object({})]) as any },
				handler
			)
	],
	// a union can't say which member matched: every member's signing applies
	[
		't.Union',
		(s) =>
			new Elysia().get(
				'/',
				{
					cookie: t.Union([s, t.Object({ theme: t.String() })]) as any
				},
				handler
			)
	],
	[
		'a guard naming a model',
		(s) =>
			new Elysia()
				.model({ Session: s })
				.guard({ cookie: 'Session' }, (app) => app.get('/', handler))
	],
	[
		'a merge guard',
		(s) =>
			new Elysia().guard({ schema: 'merge', cookie: s }, (app) =>
				app.get('/', handler)
			)
	],
	[
		'a merge guard beside the route cookie',
		(s) =>
			new Elysia().guard({ schema: 'merge', cookie: s }, (app) =>
				app.get(
					'/',
					{ cookie: t.Object({ theme: t.Optional(t.String()) }) },
					handler
				)
			)
	],
	[
		'a merge guard naming a model',
		(s) =>
			new Elysia()
				.model({ Session: s })
				.guard({ schema: 'merge', cookie: 'Session' } as any, (app) =>
					app.get('/', handler)
				)
	],
	[
		'a macro',
		(s) =>
			new Elysia()
				.macro({ auth: { cookie: s } })
				.get('/', { auth: true } as any, handler)
	],
	[
		'a function macro',
		(s) =>
			new Elysia()
				.macro({ auth: () => ({ cookie: s }) } as any)
				.get('/', { auth: true } as any, handler)
	]
]

/** `session` signed the way the inline form signs and accepts it */
const signedAs = async (value: string) =>
	encodeURIComponent(await signCookie(value, SECRET, 'session'))

// `declared: false` when the picked schema may drop `session` (it strips the
// verified value): only the status is read
async function expectSigning(app: App, declared = true) {
	const issued = await app.handle('/')
	expect(issued.status).toBe(200)
	// what the handler sets goes out signed
	expect(issued.headers.get('set-cookie')).toInclude(
		`session=${await signedAs('u1')}`
	)

	// a forged, unsigned credential never reaches the handler
	const forged = await app.handle('/', withCookie('session=admin'))
	expect(forged.status).toBe(400)
	await expect(forged.text()).resolves.not.toBe('admin')

	// positive control: the 400 is the signature check, not the schema
	const genuine = await app.handle(
		'/',
		withCookie(`session=${await signedAs('admin')}`)
	)
	expect(genuine.status).toBe(200)
	if (declared) await expect(genuine.text()).resolves.toBe('admin')
}

const ambiguous =
	/`\$ref` is unresolvable or ambiguous|\$(dynamic|recursive)Ref isn't supported/

// exact-mirror warns about the references it can't mirror either
const expectUnfollowable = (app: App) => {
	const warn = spyOn(console, 'warn').mockImplementation(() => {})
	try {
		expect(() => app.compile()).toThrow(ambiguous)
	} finally {
		warn.mockRestore()
	}
}

describe('cookie signing config reached through a schema reference', () => {
	for (const [kind, schema, unsecret] of kinds)
		for (const [form, make] of forms) {
			it(`${kind} via ${form} verifies and signs like inline`, () =>
				expectSigning(make(schema())))

			// a referenced `sign` without a secret fails loud like inline, never boots unsigned
			it(`${kind} via ${form} throws on compile without secrets`, () => {
				expect(() => make(unsecret()).compile()).toThrow(
					/`cookie.secrets`/
				)
			})
		}

	// route wins an attribute, a guard's `sign` still applies: no layer can unsign
	it('keeps a merge guard signing when the route cookie sets its own config', async () => {
		const app = new Elysia().guard(
			{ schema: 'merge', cookie: kinds[0]![1]() },
			(app) =>
				app.get(
					'/',
					{
						cookie: t.Cookie(
							{ theme: t.Optional(t.String()) },
							{ maxAge: 60, sign: ['theme'] }
						)
					},
					handler
				)
		)

		await expectSigning(app)
		expect((await app.handle('/')).headers.get('set-cookie')).toInclude(
			'Max-Age=60'
		)
	})

	// a nested guard is nearer the route than its parent
	it('lets the nearer merge guard win an attribute', async () => {
		const app = new Elysia().guard(
			{
				schema: 'merge',
				cookie: t.Cookie(
					{ session: t.Optional(t.String()) },
					{ secrets: SECRET, sign: ['session'], maxAge: 1 }
				)
			},
			(app) =>
				app.guard(
					{
						schema: 'merge',
						cookie: t.Cookie(
							{ theme: t.Optional(t.String()) },
							{ maxAge: 2 }
						)
					},
					(app) => app.get('/', handler)
				)
		)

		await expectSigning(app)
		expect((await app.handle('/')).headers.get('set-cookie')).toInclude(
			'Max-Age=2'
		)
	})

	// the field's own secret and defaults, and only that field
	it('applies field config held by a model a property references', async () => {
		const app = new Elysia()
			.model({
				SessionField: t.Cookie(t.Optional(t.String()), {
					secrets: SECRET,
					maxAge: 60
				})
			})
			.get(
				'/',
				// a second property beside a `t.Ref` fails to compile in any slot: `theme` stays out
				{ cookie: t.Object({ session: t.Ref('SessionField') }) as any },
				({ cookie }: any) => {
					cookie.theme.value = 'dark'
					return handler({ cookie })
				}
			)

		await expectSigning(app)
		expect((await app.handle('/')).headers.getSetCookie()).toEqual([
			'theme=dark; Path=/',
			`session=${await signedAs('u1')}; Max-Age=60; Path=/`
		])
	})

	it('keeps an outer t.Cookie config around a referenced model', async () => {
		const app = new Elysia()
			.model({ Session: kinds[1]![1]() })
			.get(
				'/',
				{ cookie: t.Cookie(t.Ref('Session') as any, { maxAge: 60 }) },
				handler
			)

		await expectSigning(app)
		expect((await app.handle('/')).headers.get('set-cookie')).toInclude(
			'Max-Age=60'
		)
	})

	// an outer t.Cookie adds to the config of the t.Cookie it wraps: replacing
	// it drops `secrets` / `sign`, and a forged `session=admin` passes
	const wraps: [
		kind: string,
		wrap: (
			inner: Record<string, unknown>,
			outer: Record<string, unknown>
		) => any
	][] = [
		[
			'object-level',
			(inner, outer) =>
				t.Cookie(
					t.Cookie(
						{ session: t.Optional(t.String()) },
						{ sign: ['session'], ...inner }
					),
					outer
				)
		],
		[
			'per-field',
			(inner, outer) =>
				t.Object({
					session: t.Cookie(
						t.Cookie(t.Optional(t.String()), inner),
						outer
					)
				})
		]
	]

	for (const [kind, wrap] of wraps) {
		it(`keeps the ${kind} config of a t.Cookie wrapped by another`, async () => {
			const app = new Elysia().get(
				'/',
				{
					cookie: wrap(
						{ secrets: SECRET, httpOnly: true },
						{ maxAge: 300 }
					)
				},
				handler
			)

			await expectSigning(app)

			// the wrapped attribute and the added one both apply
			const issued = (await app.handle('/')).headers.get('set-cookie')
			expect(issued).toInclude('HttpOnly')
			expect(issued).toInclude('Max-Age=300')
		})

		// what the outer call sets wins instead of failing the compile
		it(`signs a wrapped ${kind} t.Cookie with the outer secret`, async () => {
			const wrapped = 'Prinzessin der Verurteilung'
			const app = new Elysia().get(
				'/',
				{ cookie: wrap({ secrets: wrapped }, { secrets: SECRET }) },
				handler
			)

			await expectSigning(app)

			const stale = await app.handle(
				'/',
				withCookie(
					`session=${encodeURIComponent(await signCookie('admin', wrapped, 'session'))}`
				)
			)
			expect(stale.status).toBe(400)
		})

		it(`reads the outer legacySignature of a wrapped ${kind} t.Cookie`, async () => {
			const legacy = withCookie(
				`session=${encodeURIComponent(await signCookie('admin', SECRET))}`
			)
			const reading = (inner: boolean, outer: boolean) =>
				new Elysia()
					.get(
						'/',
						{
							cookie: wrap(
								{ secrets: SECRET, legacySignature: inner },
								{ legacySignature: outer }
							)
						},
						handler
					)
					.handle('/', legacy)

			expect((await reading(false, true)).status).toBe(200)
			expect((await reading(true, false)).status).toBe(400)
		})
	}

	it('adds the outer `sign` names to the wrapped ones', async () => {
		const app = new Elysia().get(
			'/',
			{
				cookie: t.Cookie(
					t.Cookie(
						{
							session: t.Optional(t.String()),
							theme: t.Optional(t.String())
						},
						{ secrets: SECRET, sign: ['session'] }
					),
					{ sign: ['theme'] }
				)
			},
			({ cookie }) => {
				cookie.theme.value = 'dark'
				return handler({ cookie })
			}
		)

		await expectSigning(app)
		expect((await app.handle('/')).headers.getSetCookie()).toContain(
			`theme=${encodeURIComponent(await signCookie('dark', SECRET, 'theme'))}; Path=/`
		)
	})

	// TypeBox rebuilds a module member from its enumerable keys: the wrapped
	// signing has to sit in `config` itself
	it('keeps a wrapped t.Cookie config through t.Module', async () => {
		const module: any = t.Module({
			Session: t.Cookie(kinds[0]![1](), { maxAge: 300 })
		})
		const app = new Elysia().get('/', { cookie: module.Session }, handler)

		await expectSigning(app)
		expect((await app.handle('/')).headers.get('set-cookie')).toInclude(
			'Max-Age=300'
		)
	})

	it('reads the config a t.Cyclic cookie holds in its $defs', () =>
		expectSigning(
			new Elysia().get(
				'/',
				{
					cookie: t.Cyclic(
						{ Session: kinds[0]![1]() },
						'Session'
					) as any
				},
				handler
			)
		))

	// a property's `$ref` resolves in the enclosing schema's `$defs`
	it('reads field config a property references in the parent $defs', () =>
		expectSigning(
			new Elysia().get(
				'/',
				{
					cookie: t.Cyclic(
						{
							Session: t.Object({
								session: t.Optional(t.Ref('Field'))
							}),
							Field: t.Cookie(t.String(), { secrets: SECRET })
						},
						'Session'
					) as any
				},
				handler
			)
		))

	// which `Target` a name resolves to depends on TypeBox's document assembly:
	// `$id`s match across it, last wins, so key order matters. Undecidable
	// without TypeBox at runtime, so schemas a name may mean must agree or
	// compiling fails loud
	const plain = () => t.Object({ bad: t.Optional(t.String()) })
	// two members may share one definition node: `Target` resolves differently in each
	const sharing = (first: unknown, second: unknown) => {
		const a: any = t.Cyclic(
			{ Target: first, Entry: t.Ref('Target') },
			'Entry'
		)
		const b: any = t.Cyclic(
			{ Target: second, Entry: t.Ref('Target') },
			'Entry'
		)
		b.$defs.Entry = a.$defs.Entry

		return t.Union([a, b])
	}
	for (const [name, cookie] of [
		[
			'an outer alias reached through an inner t.Cyclic',
			() =>
				t.Cyclic(
					{
						Target: kinds[0]![1](),
						Alias: t.Ref('Target'),
						Inner: t.Cyclic(
							{ Target: plain(), Entry: t.Ref('Alias') },
							'Entry'
						)
					},
					'Inner'
				)
		],
		[
			'an outer alias defined after an inner t.Cyclic',
			() =>
				t.Cyclic(
					{
						Inner: t.Cyclic(
							{ Target: plain(), Entry: t.Ref('Alias') },
							'Entry'
						),
						Alias: t.Ref('Target'),
						Target: kinds[0]![1]()
					},
					'Inner'
				)
		],
		[
			'an inner t.Cyclic shadowing a later outer name',
			() =>
				t.Cyclic(
					{
						Inner: t.Cyclic(
							{ Entry: t.Ref('Target'), Target: plain() },
							'Entry'
						),
						Target: kinds[0]![1]()
					},
					'Inner'
				)
		],
		[
			'an inner t.Cyclic shadowing an earlier outer name',
			() =>
				t.Cyclic(
					{
						Target: kinds[0]![1](),
						Inner: t.Cyclic(
							{ Entry: t.Ref('Target'), Target: plain() },
							'Entry'
						)
					},
					'Inner'
				)
		],
		[
			'a definition shared by union members, plain first',
			() => sharing(plain(), kinds[0]![1]())
		],
		[
			'a definition shared by union members, signed first',
			() => sharing(kinds[0]![1](), plain())
		]
	] as const)
		it(`throws on compile for ${name}`, () => {
			const app = new Elysia().get(
				'/',
				{ cookie: cookie() as any },
				handler
			)

			expect(() => app.compile()).toThrow(ambiguous)
		})

	// a local definition shadows a same-named model: guessing could open the route
	it('throws on compile for a local definition beside a same-named model', () => {
		const app = new Elysia()
			.model({ Session: kinds[0]![1]() })
			.get(
				'/',
				{ cookie: t.Cyclic({ Session: plain() }, 'Session') as any },
				handler
			)

		expect(() => app.compile()).toThrow(ambiguous)
	})

	// borrowing an unused candidate would weaken the cookie in use (`Secure` dropped)
	it('throws on compile when same-named schemas disagree on attributes', () => {
		const target = (options: Record<string, unknown>) =>
			kinds[0]![1](options)
		const app = new Elysia()
			.model({ Target: target({ secure: false, maxAge: 99 }) })
			.get(
				'/',
				{
					cookie: t.Cyclic(
						{ Target: target({ secure: true, maxAge: 1 }) },
						'Target'
					) as any
				},
				handler
			)

		expect(() => app.compile()).toThrow(ambiguous)
	})

	// schemas agreeing on everything but `sign` are not ambiguous: signing adds up
	it('signs through same-named schemas that agree', () =>
		expectSigning(
			new Elysia().model({ Session: kinds[0]![1]({ sign: [] }) }).get(
				'/',
				{
					cookie: t.Cyclic(
						{ Session: kinds[0]![1]() },
						'Session'
					) as any
				},
				handler
			)
		))

	it('signs through same-named schemas listing their options apart', () =>
		expectSigning(
			new Elysia()
				.model({
					Session: t.Cookie(
						{ session: t.Optional(t.String()) },
						{ maxAge: 60, sign: ['session'], secrets: SECRET }
					)
				})
				.get(
					'/',
					{
						cookie: t.Cyclic(
							{ Session: kinds[0]![1]({ maxAge: 60 }) },
							'Session'
						) as any
					},
					handler
				)
		))

	// a cookie may be called `sign`: only the option is left out of the comparison
	it('throws on compile when same-named schemas disagree on a cookie named sign', () => {
		const target = (options: Record<string, unknown>) =>
			t.Object({
				sign: t.Cookie(t.Optional(t.String()), {
					secrets: SECRET,
					...options
				})
			})
		const app = new Elysia()
			.model({ Target: target({ secure: false, maxAge: 99 }) })
			.get(
				'/',
				{
					cookie: t.Cyclic(
						{ Target: target({ secure: true, maxAge: 1 }) },
						'Target'
					) as any
				},
				handler
			)

		expect(() => app.compile()).toThrow(ambiguous)
	})

	// a field that only adds `sign` differs in nothing but signing
	it('signs through same-named schemas differing in a field sign only', () =>
		expectSigning(
			new Elysia()
				.model({
					Session: t.Cookie(
						{ session: t.Optional(t.String()) },
						{ secrets: SECRET }
					)
				})
				.get(
					'/',
					{
						cookie: t.Cyclic(
							{
								Session: t.Cookie(
									{
										session: t.Cookie(
											t.Optional(t.String()),
											{
												sign: true
											}
										)
									},
									{ secrets: SECRET }
								)
							},
							'Session'
						) as any
					},
					handler
				)
		))

	it('signs through same-named schemas listing their fields apart', () => {
		const field = () =>
			t.Cookie(t.Optional(t.String()), { secrets: SECRET })

		return expectSigning(
			new Elysia()
				.model({
					Session: t.Object({ theme: field(), session: field() })
				})
				.get(
					'/',
					{
						cookie: t.Cyclic(
							{
								Session: t.Object({
									session: field(),
									theme: field()
								})
							},
							'Session'
						) as any
					},
					handler
				)
		)
	})

	// `'k'` and `['k']` name the same secret, across candidates as layers
	it('signs through same-named schemas naming one secret apart', () =>
		expectSigning(
			new Elysia()
				.model({ Session: kinds[0]![1]({ secrets: [SECRET] }) })
				.get(
					'/',
					{
						cookie: t.Cyclic(
							{ Session: kinds[0]![1]() },
							'Session'
						) as any
					},
					handler
				)
		))

	// `null` and `[null]` both ask a field to sign without a usable key, yet
	// are not one `secrets`: candidates naming one each disagree
	for (const [first, second] of [
		[null, [null]],
		[[null], null]
	])
		it(`throws on compile for same-named secrets ${JSON.stringify(first)} and ${JSON.stringify(second)}`, () => {
			const target = (secrets: unknown) =>
				t.Object({
					session: t.Cookie(t.Optional(t.String()), {
						secrets
					} as any)
				})
			const app = new Elysia().model({ Session: target(first) }).get(
				'/',
				{
					cookie: t.Cyclic(
						{ Session: target(second) },
						'Session'
					) as any
				},
				handler
			)

			expect(() => app.compile()).toThrow(ambiguous)
		})

	// on the cookie object an unset `secrets` asks for nothing: it must not
	// set a candidate apart from one without options, the app secret signs
	it('signs through same-named schemas when one has an unset object secret', () =>
		expectSigning(
			new Elysia({ cookie: { secrets: SECRET, sign: ['session'] } })
				.model({
					Session: t.Cookie(
						t.Object({ session: t.Optional(t.String()) }),
						{ secrets: undefined }
					)
				})
				.get(
					'/',
					{
						cookie: t.Cyclic(
							{
								Session: t.Object({
									session: t.Optional(t.String())
								})
							},
							'Session'
						) as any
					},
					handler
				)
		))

	// on a field it asks to sign, which like `sign` adds up across
	// candidates: the one without options can't leave the field unsigned
	it('throws on compile for same-named schemas when one has an unset field secret', () => {
		const app = new Elysia()
			.model({
				Session: t.Object({
					session: t.Cookie(t.Optional(t.String()), {
						secrets: undefined
					})
				})
			})
			.get(
				'/',
				{
					cookie: t.Cyclic(
						{
							Session: t.Object({
								session: t.Optional(t.String())
							})
						},
						'Session'
					) as any
				},
				handler
			)

		expect(() => app.compile()).toThrow(/`cookie.secrets`/)
	})

	// a model name is matched whole, only an `$id` by its last segment
	it('signs through t.Ref to a model named with a path', () =>
		expectSigning(
			new Elysia()
				.model({ 'pkg/Session': kinds[0]![1]() })
				.get('/', { cookie: t.Ref('pkg/Session') as any }, handler)
		))

	// each candidate is read whole, a part it shares with another included
	it('signs through same-named schemas sharing a signed part', () => {
		const signed = kinds[0]![1]()
		const share = (schema: any) => {
			schema.$defs.Target = t.Intersect([signed], { $id: 'Target' })
			return schema
		}

		return expectSigning(
			new Elysia().get(
				'/',
				{
					cookie: t.Union([
						share(
							t.Cyclic(
								{
									Target: t.Object({}),
									Entry: t.Ref('Target')
								},
								'Entry'
							)
						),
						share(
							t.Cyclic(
								{
									Target: t.Object({}),
									Entry: t.Ref('Target')
								},
								'Entry'
							)
						)
					]) as any
				},
				handler
			)
		)
	})

	// a `$ref` resolved by pointer, anchor or dynamic scope reaches the
	// signed schema only in the validator: compiling fails, not unsigned
	const cyclic = (patch: (schema: any) => void) => () => {
		const schema: any = t.Cyclic({ Target: kinds[0]![1]() }, 'Target')
		patch(schema)
		return schema
	}
	const fieldDefs = (field: Record<string, unknown>) => () =>
		t.Object({ session: field as any }, {
			$defs: {
				F: t.Cookie(t.Optional(t.String()), { secrets: SECRET })
			}
		} as any)
	for (const [name, cookie] of [
		['a JSON pointer', cyclic((s) => (s.$ref = '#/$defs/Target'))],
		['a field JSON pointer', fieldDefs({ $ref: '#/$defs/F' })],
		[
			'an $anchor',
			cyclic((s) => {
				s.$defs.Target.$anchor = 'signed'
				s.$ref = '#signed'
			})
		],
		[
			'a $dynamicRef',
			cyclic((s) => {
				s.$defs.Target.$dynamicAnchor = 'signed'
				delete s.$ref
				s.$dynamicRef = '#signed'
			})
		],
		['a $recursiveRef', fieldDefs({ $recursiveRef: '#/$defs/F' })],
		['a name nothing defines', () => t.Ref('Missing')]
	] as const)
		it(`throws on compile for ${name}`, () => {
			const app = new Elysia().get(
				'/',
				{ cookie: cookie() as any },
				handler
			)

			expectUnfollowable(app)
		})

	it('throws on compile for a JSON pointer inside a model', () => {
		const app = new Elysia()
			.model({ Session: cyclic((s) => (s.$ref = '#/$defs/Target'))() })
			.get('/', { cookie: 'Session' } as any, handler)

		expectUnfollowable(app)
	})

	// TypeBox matches a `$ref` against the `$id` by URL path: `Target` and
	// `http://unknown/Target` meet up to 1.3.28, not from 1.3.29 (base
	// `urn:typebox:root`), so every request fails validation there
	for (const [name, patch] of [
		[
			'a name matching a URL $id',
			(s: any) => (s.$defs.Target.$id = 'http://unknown/Target')
		],
		['an absolute URL', (s: any) => (s.$ref = 'http://unknown/Target')]
	] as const)
		it(`signs through ${name}`, async () => {
			const app = new Elysia().get(
				'/',
				{ cookie: cyclic(patch)() as any },
				handler
			)
			if (!Bun.semver.satisfies(typeboxPackage.version, '>=1.3.29'))
				return expectSigning(app)

			const forged = await app.handle('/', withCookie('session=admin'))
			expect(forged.status).toBe(400)
			await expect(forged.text()).resolves.not.toBe('admin')

			const genuine = await app.handle(
				'/',
				withCookie(`session=${await signedAs('admin')}`)
			)
			expect(genuine.status).toBe(422)
		})

	// TypeBox reaches these on every version: `Target?x` is the path
	// `Target`, `$id: ''` matches any name
	for (const [name, patch] of [
		[
			'a $ref with a query',
			(s: any) => {
				s.$defs.Target.$id = 'Target?x'
				s.$ref = 'Target?x'
			}
		],
		['an empty $id', (s: any) => (s.$defs.Target.$id = '')]
	] as const)
		it(`signs through ${name}`, () =>
			expectSigning(
				new Elysia().get(
					'/',
					{ cookie: cyclic(patch)() as any },
					handler
				)
			))

	// every model is searched for an `$id`, data included: one that isn't a
	// URL must not break an unrelated cookie
	it('signs past an $id that is not a URL', () =>
		expectSigning(
			new Elysia()
				.model({ Data: { const: { $id: 'http://[' } } as any })
				.get('/', { cookie: cyclic(() => {})() as any }, handler)
		))

	// from 1.3.29 TypeBox reaches it by its text, before it throws on it
	it('signs through a $ref naming an $id that is not a URL', () => {
		const app = new Elysia().get(
			'/',
			{
				cookie: cyclic((s) => {
					s.$defs.Target.$id = 'http://[ x'
					s.$ref = 'http://[ x'
				})() as any
			},
			handler
		)
		if (Bun.semver.satisfies(typeboxPackage.version, '>=1.3.29'))
			return expectSigning(app)

		expect(() => app.compile()).toThrow('Invalid URL')
	})

	// the signed `$id`, last, is the one TypeBox picks, an unsigned one Elysia
	// must not settle for: compiling fails, whichever TypeBox is installed
	for (const [name, id, decoy, ref] of [
		// `urn:typebox:root:Target` from 1.3.29, `http://x/Target` before:
		// both are taken, even where TypeBox only follows the URL one
		['a URN', 'urn:typebox:root:Target', 'http://x/Target', 'Target'],
		['a query', 'Target?x', 'Target', 'Target'],
		['an empty $id', '', 'Target', 'Target'],
		// `a b` is `/a%20b` in a URL path, kept as is in a URN
		['an encoded path', 'http://x/a%20b', 'urn:x:a b', 'a b'],
		// TypeBox matches `#x` itself, not the `Target` path
		['a fragment', '#x', 'Target', 'Target#x'],
		// `..` is a segment of the URL path, not a name
		['a dot segment', 'http://y/a:..', '', 'http://x/a:..']
	])
		it(`throws on compile for a signed $id behind ${name}`, () => {
			const schema: any = cyclic((s) => {
				const signed = s.$defs.Target
				delete s.$defs.Target
				s.$defs.Decoy = t.Object({ session: t.Optional(t.String()) })
				s.$defs.Decoy.$id = decoy
				s.$defs.Target = signed
				signed.$id = id
				s.$ref = ref
			})()

			expectUnfollowable(
				new Elysia().get('/', { cookie: schema }, handler)
			)
		})

	// a model is snapshotted at registration: editing it later must not turn signing off
	it('keeps the policy a model had when it was registered', async () => {
		const schema = kinds[0]![1]()
		const app = new Elysia()
			.model({ Session: schema })
			.get('/', { cookie: 'Session' }, handler)
		schema.config.sign = []

		await expectSigning(app)
	})

	// `legacySignature: false` retires signatures not bound to the cookie name;
	// losing it through a model or field re-opens the transposition
	for (const [kind, schema] of kinds)
		for (const [form, make] of forms.slice(0, 2))
			it(`keeps ${kind} legacySignature: false via ${form}`, async () => {
				const app = make(schema({ legacySignature: false }))
				const legacy = encodeURIComponent(
					await signCookie('admin', SECRET)
				)

				await expectSigning(app)
				expect(
					(await app.handle('/', withCookie(`session=${legacy}`)))
						.status
				).toBe(400)
			})

	// a cookie schema validates the jar up front even with `verify: 'lazy'`:
	// a route that never reads the cookie still rejects the forgery
	for (const verify of ['lazy', 'eager'] as const)
		it(`verifies a model cookie up front under app verify: '${verify}'`, async () => {
			const app = new Elysia({ cookie: { verify } })
				.model({ Session: kinds[0]![1]() })
				.get('/', { cookie: 'Session' }, handler)
				.get('/unread', { cookie: 'Session' }, () => 'ok')

			await expectSigning(app)
			expect(
				(await app.handle('/unread', withCookie('session=admin')))
					.status
			).toBe(400)
		})

	// without a cookie schema `lazy` defers the check to first read, `eager` rejects at parse
	for (const [verify, unread] of [
		['lazy', 200],
		['eager', 400]
	] as const)
		it(`app-level verify: '${verify}' checks an unread cookie: ${unread}`, async () => {
			const app = new Elysia({
				cookie: { secrets: SECRET, sign: ['session'], verify }
			})
				.get('/read', ({ cookie }) => String(cookie.session.value))
				.get('/unread', ({ cookie }) => (cookie, 'ok'))

			expect(
				(await app.handle('/unread', withCookie('session=admin')))
					.status
			).toBe(unread)
			expect(
				(await app.handle('/read', withCookie('session=admin'))).status
			).toBe(400)
		})

	// an error response carries the jar too: what was set must go out signed
	it('signs a model cookie on error responses', async () => {
		const app = new Elysia()
			.model({ Session: kinds[0]![1]() })
			.onError(({ cookie, path }: any) => {
				if (path !== '/hook') return
				cookie.session.value = 'u1'
				return new Response('handled', { status: 418 })
			})
			.get('/status', { cookie: 'Session' }, ({ cookie, status }) => {
				cookie.session.value = 'u1'
				return status(401, 'no')
			})
			.get('/throw', { cookie: 'Session' }, ({ cookie }) => {
				cookie.session.value = 'u1'
				throw new Error('boom')
			})
			.get('/hook', { cookie: 'Session' }, () => {
				throw new Error('boom')
			})

		for (const [path, code] of [
			['/status', 401],
			['/throw', 500],
			['/hook', 418]
		] as const) {
			const response = await app.handle(path)

			expect(response.status).toBe(code)
			expect(response.headers.get('set-cookie')).toInclude(
				`session=${await signedAs('u1')}`
			)
		}
	})

	// one key and one legacy policy serve every merged schema: differing ones fail loud
	it('throws on compile when merged schemas disagree on secrets', () => {
		const app = new Elysia().guard(
			{ schema: 'merge', cookie: kinds[0]![1]() },
			(app) =>
				app.get(
					'/',
					{
						cookie: t.Cookie(
							{ theme: t.Optional(t.String()) },
							{ secrets: 'another key', sign: ['theme'] }
						)
					},
					handler
				)
		)

		expect(() => app.compile()).toThrow(/disagree on `secrets`/)
	})

	it('throws on compile when merged schemas disagree on legacySignature', () => {
		const app = new Elysia().guard(
			{
				schema: 'merge',
				cookie: t.Cookie(
					{ session: t.Optional(t.String()) },
					{
						secrets: SECRET,
						sign: ['session'],
						legacySignature: false
					}
				)
			},
			(app) =>
				app.get(
					'/',
					{
						cookie: t.Cookie(
							{ theme: t.Optional(t.String()) },
							{ legacySignature: true }
						)
					},
					handler
				)
		)

		expect(() => app.compile()).toThrow(/disagree on `legacySignature`/)
	})

	it('accepts merged schemas naming the same secret', async () => {
		const app = new Elysia().guard(
			{ schema: 'merge', cookie: kinds[0]![1]() },
			(app) =>
				app.get(
					'/',
					{
						cookie: t.Cookie(
							{ theme: t.Optional(t.String()) },
							{ secrets: [SECRET] }
						)
					},
					handler
				)
		)

		await expectSigning(app)
	})

	// an empty field secret (`COOKIE_SECRET=` in `.env`) must fail at boot, not unsign
	it('throws on compile for an empty field secret', () => {
		const app = new Elysia().get(
			'/',
			{
				cookie: t.Object({
					session: t.Cookie(t.Optional(t.String()), { secrets: '' })
				})
			},
			handler
		)

		expect(() => app.compile()).toThrow(/`cookie.secrets`/)
	})

	// `secrets: process.env.COOKIE_SECRET` with the variable unset is still a
	// field asking to sign: it must fail at boot, not accept a forged cookie
	for (const secrets of [undefined, null]) {
		const field = () =>
			t.Object({
				session: t.Cookie(t.Optional(t.String()), { secrets } as any)
			})

		it(`throws on compile for a field secret left ${secrets}`, async () => {
			const app = () =>
				new Elysia().get('/', { cookie: field() }, handler)

			expect(() => app().compile()).toThrow(/`cookie.secrets`/)

			// nor is the route served unsigned when nothing compiled it ahead
			const forged = await app().handle('/', withCookie('session=admin'))
			expect(forged.status).toBe(500)
		})

		// the app secret is the fallback of a signed field without its own
		it(`signs a field secret left ${secrets} with the app secret`, () =>
			expectSigning(
				new Elysia({ cookie: { secrets: SECRET } }).get(
					'/',
					{ cookie: field() },
					handler
				)
			))
	}
})

// the async verifier, selected without a synchronous HMAC, in its own process
it('verifies and signs referenced schemas on the WebCrypto lane', async () => {
	const child = Bun.spawn(
		[
			process.execPath,
			import.meta.dir + '/signing-schema-reference.fixture.ts'
		],
		{ stdout: 'pipe', stderr: 'pipe' }
	)
	const timeout = setTimeout(() => child.kill(), 10_000)
	try {
		const [exit, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text()
		])
		expect(stderr).toBe('')
		expect(exit).toBe(0)
		expect(stdout.trim()).toBe('6 WebCrypto cases passed')
	} finally {
		clearTimeout(timeout)
	}
})

const upgradeHeaders = (cookie: string) => ({
	upgrade: 'websocket',
	connection: 'Upgrade',
	'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
	'sec-websocket-version': '13',
	cookie
})

describe('WebSocket cookie signing config reached through a schema reference', () => {
	const message = (ws: any) => ws.send('ok')
	const wsForms: Form[] = [
		[
			'inline',
			(s) =>
				new Elysia().use(websocket()).ws('/s', { cookie: s, message })
		],
		[
			'a model name',
			(s) =>
				new Elysia()
					.use(websocket())
					.model({ Session: s })
					.ws('/s', { cookie: 'Session', message } as any)
		],
		[
			't.Ref to a model',
			(s) =>
				new Elysia()
					.use(websocket())
					.model({ Session: s })
					.ws('/s', { cookie: t.Ref('Session'), message } as any)
		],
		[
			'a model registered by a plugin',
			(s) =>
				new Elysia()
					.use(websocket())
					.use(new Elysia().model({ Session: s }))
					.ws('/s', { cookie: 'Session', message } as any)
		],
		[
			'a merge guard',
			(s) =>
				new Elysia()
					.use(websocket())
					.guard({ schema: 'merge', cookie: s }, (app) =>
						app.ws('/s', { message })
					)
		],
		[
			'a macro',
			(s) =>
				new Elysia()
					.use(websocket())
					.macro({ auth: { cookie: s } })
					.ws('/s', { auth: true, message } as any)
		]
	]

	for (const [kind, schema] of kinds)
		for (const [form, make] of wsForms)
			it(`${kind} via ${form} rejects a forged upgrade`, async () => {
				const app = make(schema()).listen(0)
				const { hostname, port } = app.server!
				const upgrade = async (cookie: string) =>
					(
						await fetch(`http://${hostname}:${port}/s`, {
							headers: upgradeHeaders(cookie)
						})
					).status

				try {
					expect(await upgrade('session=admin')).toBe(400)
					expect(
						await upgrade(`session=${await signedAs('admin')}`)
					).toBe(101)
				} finally {
					app.stop(true)
				}
			})
})

/** capture `build` as the AOT plugin does, replay it under `runtime`, count frozen routes served */
async function replay(build: () => App, runtime: () => App) {
	process.env.ELYSIA_AOT_BUILD = '1'
	let source: string
	try {
		;({ source } = await captureArtifacts(build()))
	} finally {
		delete process.env.ELYSIA_AOT_BUILD
	}

	const registration = evalRegistration(source)
	let frozen = 0
	for (const method in registration.handlers)
		for (const path in registration.handlers[method]) {
			const record = registration.handlers[method]![path]!
			const factory = record.f
			if (factory)
				registration.handlers[method]![path] = {
					...record,
					f: (...args: unknown[]) => {
						frozen++
						return factory(...args)
					}
				}
		}

	Compiled.clear()
	Validator.clear()
	Compiled.register(registration)

	const warn = spyOn(console, 'warn').mockImplementation(() => {})
	try {
		const app = runtime()
		app.compile()
		return {
			app,
			source,
			frozen,
			drifted: warn.mock.calls.some((call) =>
				String(call[0]).includes('differs from the AOT build')
			)
		}
	} finally {
		warn.mockRestore()
	}
}

describe('AOT replay of a cookie signing config reached through a schema reference', () => {
	afterEach(() => {
		Compiled.clear()
		Validator.clear()
	})

	// secret and attributes are read live at replay, so rotating them keeps the build
	for (const [kind, schema] of kinds)
		for (const [form, make] of forms)
			it(`replays ${kind} via ${form} across a secret and attribute change`, async () => {
				const replayed = await replay(
					() => make(schema({ secrets: 'build-secret', maxAge: 60 })),
					() => make(schema({ maxAge: 120 }))
				)

				expect(replayed.drifted).toBe(false)
				expect(replayed.frozen).toBeGreaterThan(0)
				expect(replayed.source).not.toContain('build-secret')
				await expectSigning(replayed.app)
				expect(
					(await replayed.app.handle('/')).headers.get('set-cookie')
				).toInclude('Max-Age=120')
			})

	// a model reached as a field then as the cookie is shaped as the cookie,
	// so a field attribute change keeps the build
	it('replays a model reached both as a field and as the cookie', async () => {
		const app = (options: Record<string, unknown>) => () =>
			new Elysia()
				.model({ Session: kinds[1]![1](options) })
				.guard({ schema: 'merge', cookie: 'Session' } as any, (app) =>
					app.get(
						'/',
						{
							cookie: t.Object({
								theme: t.Optional(t.Ref('Session'))
							}) as any
						},
						handler
					)
				)

		const replayed = await replay(app({ maxAge: 60 }), app({ maxAge: 120 }))

		expect(replayed.drifted).toBe(false)
		expect(replayed.frozen).toBeGreaterThan(0)
		await expectSigning(replayed.app)
	})

	// a replayed route on the async lane keeps a field's `legacySignature: false`
	it('keeps a field legacySignature: false on a replayed route', async () => {
		const app = () =>
			new Elysia()
				.model({ Session: kinds[1]![1]({ legacySignature: false }) })
				.get('/', { cookie: 'Session' }, handler)
		const replayed = await replay(app, app)
		const legacy = encodeURIComponent(await signCookie('admin', SECRET))

		expect(replayed.frozen).toBeGreaterThan(0)
		await expectSigning(replayed.app)
		expect(
			(await replayed.app.handle('/', withCookie(`session=${legacy}`)))
				.status
		).toBe(400)
	})

	// signing is read off every schema a name may mean, a nested `$id`
	// included: its change must invalidate the build
	it('never replays when a nested $id candidate starts signing', async () => {
		const app = (options: Record<string, unknown>) => () =>
			new Elysia()
				.model({
					Unrelated: t.Object({
						inner: t.Cookie(
							{ session: t.Optional(t.String()) },
							{ ...options, $id: 'Target' }
						)
					})
				})
				.get('/', { cookie: t.Ref('Target') as any }, handler)

		const replayed = await replay(
			app({}),
			app({ secrets: SECRET, sign: ['session'] })
		)

		expect(replayed.drifted).toBe(true)
		expect(replayed.frozen).toBe(0)
		expect(
			(await replayed.app.handle('/', withCookie('session=admin'))).status
		).toBe(400)
	})

	// signing changes the emitted lane: a signing runtime replays only a signing build
	for (const [form, make] of forms)
		it(`never replays an unsigned build via ${form}`, async () => {
			const replayed = await replay(
				() => make(kinds[0]![1]({ sign: [] })),
				() => make(kinds[0]![1]())
			)

			expect(replayed.drifted).toBe(true)
			expect(replayed.frozen).toBe(0)
			await expectSigning(replayed.app)
		})

	// a field secret left unset makes the field sign with the app secret:
	// the unsigned lane of a build without the option must not serve it
	it('never replays an unsigned build when a field secret is left unset', async () => {
		const app = (options: Record<string, unknown>) => () =>
			new Elysia({ cookie: { secrets: SECRET } }).get(
				'/',
				{
					cookie: t.Object({
						session: t.Cookie(t.Optional(t.String()), options)
					})
				},
				handler
			)

		const replayed = await replay(
			app({ maxAge: 60 }),
			app({ maxAge: 60, secrets: undefined })
		)

		expect(replayed.drifted).toBe(true)
		expect(replayed.frozen).toBe(0)
		await expectSigning(replayed.app)
	})
})
