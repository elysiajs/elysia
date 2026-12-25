/* eslint-disable @typescript-eslint/no-unused-vars */
import { t, Elysia, form, file } from '../../src'
import { expectTypeOf } from 'expect-type'
import z from 'zod'

// ? ArrayString
{
	new Elysia().post(
		'/',
		{
			body: t.ArrayString(t.String())
		},
		({ body }) => {
			expectTypeOf<typeof body>().toEqualTypeOf([] as string[])
		}
	)
}

// ? Form
{
	new Elysia()
		.get(
			'/',
			{
				response: t.Form({
					name: t.String(),
					file: t.File()
				})
			},
			() =>
				form({
					name: 'Misono Mika',
					file: file('example/kyuukurarin.mp4')
				})
		)
		.get(
			'/',
			{
				response: t.Form({
					name: t.String(),
					file: t.File()
				})
			},
			// @ts-expect-error
			() =>
				form({
					file: 'a'
				})
		)
}

// Request form bodies decode to plain field objects.
{
	new Elysia().post(
		'/',
		{
			body: t.Form({
				name: t.String(),
				file: t.File(),
				files: t.Files()
			})
		},
		({ body }) => {
			expectTypeOf<typeof body.name>().toEqualTypeOf<string>()
			expectTypeOf<typeof body.file>().toEqualTypeOf<File>()
			expectTypeOf<typeof body.files>().toEqualTypeOf<File[]>()
		}
	)
}

// Files
{
	new Elysia().get(
		'/',
		{
			body: t.Object({
				images: t.Files({
					maxSize: '4m',
					type: 'image'
				})
			})
		},
		({ body }) => {
			expectTypeOf<typeof body>().toEqualTypeOf<{
				images: File[]
			}>()
		}
	)
}

// use StaticDecode to unwrap type parameter
{
	function addTwo(num: number) {
		return num + 2
	}

	new Elysia().get(
		'',
		{
			query: t.Object({
				foo: t
					.Codec(t.String())
					.Decode((x) => 12)
					.Encode((x) => x.toString())
			})
		},
		async ({ query: { foo } }) => addTwo(foo)
	)
}

// handle Elysia.Ref
{
	const Model = new Elysia().model({
		hello: t.Number()
	})

	new Elysia().use(Model).get(
		'',
		{
			body: Model.Ref('hello')
		},
		async ({ body }) => {
			expectTypeOf<typeof body>().toEqualTypeOf<number>()
		}
	)
}

// Registered model references resolve in route schemas.

// Models can reference other registered models.
{
	const Model = new Elysia().model({
		inner: t.Object({ v: t.String() }),
		outer: t.Object({ a: t.Number(), child: t.Ref('inner') })
	})

	Model.post('/', { body: 'outer' }, ({ body }) => {
		expectTypeOf<typeof body>().toEqualTypeOf<{
			a: number
			child: { v: string }
		}>()
	})
}

// Recursive models resolve structurally.
{
	const Model = new Elysia().model({
		category: t.Object({
			name: t.String(),
			parent: t.Optional(t.Ref('category'))
		})
	})

	Model.post('/', { body: 'category' }, ({ body }) => {
		expectTypeOf<
			typeof body extends { name: string } ? true : false
		>().toEqualTypeOf<true>()
		expectTypeOf<
			undefined extends (typeof body)['parent'] ? true : false
		>().toEqualTypeOf<true>()
	})
}

// `t.Module` supports self-references in route schemas.
{
	const Module = t.Module({
		User: t.Object({ name: t.String(), friend: t.Optional(t.Ref('User')) })
	})

	new Elysia()
		.model({ z: t.Number() })
		.post('/', { body: Module.User }, ({ body }) => {
			expectTypeOf<
				typeof body extends { name: string } ? true : false
			>().toEqualTypeOf<true>()
			expectTypeOf<
				undefined extends (typeof body)['friend'] ? true : false
			>().toEqualTypeOf<true>()
		})
}

// Transform Tuple<ElysiaFile> to Files[]
{
	new Elysia().get(
		'/test',
		{
			response: t.Form({
				files: t.Files(),
				text: t.String()
			})
		},
		() => {
			return form({
				files: [file('test.png'), file('test.png')],
				text: 'hello'
			})
		}
	)
}

// ArrayBuffer, Uint8Array and NumericEnum are hand-built schemas; their
// handler types must come from the schema, not an `any` return
{
	type IsAny<T> = 0 extends 1 & T ? true : false

	enum E {
		A = 1,
		B = 2
	}

	expectTypeOf<
		IsAny<ReturnType<typeof t.ArrayBuffer>>
	>().toEqualTypeOf<false>()
	expectTypeOf<
		IsAny<ReturnType<typeof t.Uint8Array>>
	>().toEqualTypeOf<false>()
	expectTypeOf<
		IsAny<ReturnType<typeof t.NumericEnum<typeof E>>>
	>().toEqualTypeOf<false>()

	const app = new Elysia()
		.post('/array-buffer', { body: t.ArrayBuffer() }, ({ body }) => {
			expectTypeOf(body).toEqualTypeOf<ArrayBuffer>()
		})
		.post(
			'/array-buffer-limit',
			{ body: t.ArrayBuffer({ maxByteLength: 4 }) },
			({ body }) => {
				expectTypeOf(body).toEqualTypeOf<ArrayBuffer>()
			}
		)
		.post('/uint8-array', { body: t.Uint8Array() }, ({ body }) => {
			expectTypeOf(body).toEqualTypeOf<Uint8Array>()
		})
		.get(
			'/enum',
			{
				query: t.Object({
					e: t.NumericEnum(E),
					c: t.NumericEnum({ X: 1, Y: 2 } as const)
				})
			},
			({ query }) => {
				expectTypeOf(query.e).toEqualTypeOf<E>()
				expectTypeOf(query.c).toEqualTypeOf<1 | 2>()
			}
		)

	// a client sends a member as a number or its numeric string; the handler
	// sees `E`
	type Routes = (typeof app)['~Routes']
	expectTypeOf<Routes['enum']['get']['query']['e']>().toEqualTypeOf<
		E | `${E}`
	>()
	expectTypeOf<Routes['enum']['get']['query']['c']>().toEqualTypeOf<
		1 | 2 | '1' | '2'
	>()
}

// BooleanString, Numeric and IntegerString build their constrained form with
// one shared helper that returns `any`; the declared return type of each is
// all that keeps a handler's value typed
{
	new Elysia().get(
		'/',
		{
			query: t.Object({
				flag: t.Optional(t.BooleanString()),
				only: t.BooleanString({ const: true }),
				n: t.Numeric({ minimum: 1 }),
				i: t.IntegerString({ minimum: 1 })
			})
		},
		({ query }) => {
			expectTypeOf(query.flag).toEqualTypeOf<boolean | undefined>()
			expectTypeOf(query.only).toEqualTypeOf<boolean>()
			expectTypeOf(query.n).toEqualTypeOf<number>()
			expectTypeOf(query.i).toEqualTypeOf<number>()
		}
	)
}

// A builder Elysia adds to `t` is typed by hand: one that returns `any` still
// compiles, and every handler value it feeds turns `any` without an error
{
	type IsAny<T> = 0 extends 1 & T ? true : false

	type Builder =
		| Exclude<keyof typeof t, keyof typeof import('typebox/type')>
		// typed by hand as well, under a TypeBox name
		| 'Array'
		| 'Boolean'
		| 'Integer'
		| 'Intersect'
		| 'Number'
		| 'Object'
		| 'Optional'
		| 'String'
		| 'Union'

	expectTypeOf<{
		[K in Builder]: IsAny<ReturnType<(typeof t)[K]>>
	}>().toEqualTypeOf<{ [K in Builder]: false }>()
}

// Accelerate validates a foreign schema's JSON Schema with TypeBox: a handler
// sees the schema's output side, as the JSON Schema's defaults are applied
// before it runs
{
	new Elysia().post(
		'/',
		{
			body: t.Accelerate(
				z.object({
					name: z.string(),
					role: z.string().default('user')
				})
			)
		},
		({ body }) => {
			expectTypeOf<typeof body>().toEqualTypeOf<{
				name: string
				role: string
			}>()
		}
	)
}

// A builder that still compiles but lost its type reaches a handler as
// `unknown`: one field per builder pins what a handler reads
{
	const base = t.Object({ a: t.String(), b: t.Optional(t.Number()) })

	new Elysia().post(
		'/',
		{
			body: t.Object({
				string: t.String(),
				number: t.Number(),
				integer: t.Integer(),
				boolean: t.Boolean(),
				array: t.Array(t.String()),
				object: t.Object({ a: t.String() }),
				optional: t.Optional(t.String()),
				union: t.Union([t.String(), t.Number()]),
				intersect: t.Intersect([
					t.Object({ a: t.String() }),
					t.Object({ b: t.Number() })
				]),
				date: t.Date(),
				objectString: t.ObjectString({ a: t.Number() }),
				unionEnum: t.UnionEnum(['a', 'b']),
				nullable: t.Nullable(t.String()),
				maybeEmpty: t.MaybeEmpty(t.String()),
				noValidate: t.NoValidate(t.Object({ a: t.String() })),
				composite: t.Composite(
					t.Object({ a: t.String() }),
					t.Object({ b: t.Number() })
				),
				evaluate: t.Evaluate(
					t.Intersect([
						t.Object({ a: t.String() }),
						t.Object({ b: t.Number() })
					])
				),
				interface: t.Interface([base], { c: t.Boolean() }),
				mapped: t.Mapped(
					t.Identifier('K'),
					t.KeyOf(base),
					t.Ref('K'),
					t.Boolean()
				),
				omit: t.Omit(base, ['b']),
				pick: t.Pick(base, ['b']),
				partial: t.Partial(base),
				required: t.Required(base),
				readonlyObject: t.ReadonlyObject(base)
			}),
			cookie: t.Object({
				session: t.Cookie(t.String(), { sign: true })
			})
		},
		({ body, cookie }) => {
			expectTypeOf<typeof body>().toEqualTypeOf<{
				string: string
				number: number
				integer: number
				boolean: boolean
				array: string[]
				object: { a: string }
				optional?: string
				union: string | number
				intersect: { a: string } & { b: number }
				date: Date
				objectString: { a: number }
				unionEnum: 'a' | 'b'
				nullable: string | null
				maybeEmpty?: string | null
				noValidate: { a: string }
				composite: { a: string; b: number }
				evaluate: { a: string; b: number }
				interface: { a: string; b?: number; c: boolean }
				mapped: { a: boolean; b: boolean }
				omit: { a: string }
				pick: { b?: number }
				partial: { a?: string; b?: number }
				required: { a: string; b: number }
				readonlyObject: { readonly a: string; readonly b?: number }
			}>()

			expectTypeOf(cookie.session.value).toEqualTypeOf<string>()
		}
	)
}
