// @ts-nocheck
// The context's name is a binding, not a word: a property spelled the same is not the context, and
// the context stored anywhere but a new local escapes, so everything must be built for it
import { describe, expect, it } from 'bun:test'

import { sucrose } from '../../src/sucrose'

const reads = (fn) =>
	Object.entries(sucrose(undefined, { beforeHandle: [fn] }))
		.filter(([, value]) => value)
		.map(([key]) => key)
		.sort()

const everything = [
	'afterResponse',
	'body',
	'cookie',
	'headers',
	'query',
	'request',
	'route',
	'set',
	'url'
]

let kept
const frame = {}

describe('sucrose alias', () => {
	it('reads a property named like the context as a property', () => {
		expect(
			reads((ctx) => {
				frame.ctx = 1
				return ctx.query
			})
		).toEqual(['query'])
		expect(reads((ctx) => frame?.ctx ?? ctx.headers)).toEqual(['headers'])
	})

	it('treats the context stored on an object as escaping', () => {
		expect(
			reads((ctx) => {
				frame.ctx = ctx
			})
		).toEqual(everything)
		expect(
			reads((ctx) => {
				frame['ctx'] = ctx
			})
		).toEqual(everything)
	})

	// the native lane leaves `path` unset when no one is seen reading it
	it('treats a name read above its alias as escaping', () => {
		expect(
			reads((ctx) => {
				const read = () => x.path
				const x = ctx
				return read()
			})
		).toEqual(everything)
		expect(
			reads((ctx) => {
				const read = () => rest.path
				const { set, ...rest } = ctx
				return read()
			})
		).toEqual(everything)
		expect(
			reads((ctx) => {
				const x = ctx
				const read = () => x.query
				return read()
			})
		).toEqual(['query'])
	})

	it('treats the context stored in an outer variable as escaping', () => {
		expect(
			reads((ctx) => {
				kept = ctx
			})
		).toEqual(everything)
	})

	// a line break could end the statement, so the name after it is not declared by it
	it('does not take a statement after a line break as part of the declaration', () => {
		expect(
			reads(
				new Function(
					'ctx',
					'const a = 1\nframe, kept = ctx\nreturn a'
				)
			)
		).toEqual(everything)
	})

	// a name past `=`, `?`, `=>`, `yield` or `in` is assigned inside the initializer, not declared
	it('takes only a declarator slot as declaring the name', () => {
		for (const body of [
			'const x = y = ctx; return x.body',
			'const b = ctx.query ? kept = ctx : 0',
			'const save = () => kept = ctx; save()',
			'for (const k in kept = ctx);',
			'for (const k in frame, kept = ctx);'
		])
			expect(reads(new Function('ctx', body))).toEqual(everything)
	})

	it('treats the rest of the context kept in an outer variable as escaping', () => {
		expect(reads(new Function('ctx', '({ ...kept } = ctx)'))).toEqual(
			everything
		)
		expect(
			reads(new Function('ctx', 'const { ...rest } = ctx; return rest.body'))
		).toEqual(['body', 'url'])
	})

	it('ends a statement at every line terminator', () => {
		for (const terminator of ['\r', ' ', ' '])
			expect(
				reads(new Function('ctx', `const a = 1${terminator}kept = ctx`))
			).toEqual(everything)
	})

	it('follows every name of one declaration', () => {
		expect(
			reads((ctx) => {
				const a = 1,
					b = ctx
				return b.query
			})
		).toEqual(['query'])
		expect(
			reads(
				new Function('c', 'const a=c,b=a;return b.body')
			)
		).toEqual(['body'])
	})

	it('still follows a new local that holds the context', () => {
		expect(
			reads((ctx) => {
				const a = ctx
				return a.body
			})
		).toEqual(['body'])
		expect(
			reads((ctx) => {
				const { cookie } = ctx
				return cookie
			})
		).toEqual(['cookie'])
	})
})
