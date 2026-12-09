import { describe, expect, it } from 'bun:test'

import { flattenChain, type ChainNode } from '../../src/utils'

describe('flattenChain schema fields', () => {
	it('keeps the current schema marker as a scalar value', () => {
		const parent: ChainNode = {
			added: { schema: 'override' as any },
			parent: undefined
		}
		const child: ChainNode = {
			added: { schema: 'merge' as any },
			parent
		}

		const flat = flattenChain(child) as any

		expect(Array.isArray(flat.schema)).toBe(false)
		expect(flat.schema).toBe('merge')
	})

	it('accumulates schemas from each chain node', () => {
		const schemaA = { body: { type: 'string' } }
		const schemaB = { query: { type: 'string' } }
		const parent: ChainNode = {
			added: { schemas: [schemaA] as any },
			parent: undefined
		}
		const child: ChainNode = {
			added: { schemas: [schemaB] as any },
			parent
		}

		const flat = flattenChain(child) as any

		expect(Array.isArray(flat.schemas)).toBe(true)
		expect(flat.schemas).toHaveLength(2)
	})

	it('walks combine over-before-combine layers and deduplicates keyed registrations across layers', () => {
		const outerOnly = () => {}
		const sharedKey = () => {}
		const innerOnly = () => {}

		const over: ChainNode = {
			added: { beforeHandle: [sharedKey] },
			key: 'p:1',
			parent: {
				added: { beforeHandle: outerOnly },
				parent: undefined,
				refs: false
			},
			refs: false
		}
		const combine: ChainNode = {
			added: { beforeHandle: innerOnly },
			parent: {
				added: { beforeHandle: sharedKey },
				key: 'p:1',
				parent: undefined,
				refs: false
			},
			refs: false
		}
		const root: ChainNode = { combine, over, refs: false }

		const flat = flattenChain(root) as any
		expect(flat.beforeHandle).toEqual([outerOnly, sharedKey, innerOnly])
	})

	it('shadows earlier duplicate keys within a dup chain and respects slot-0 start bit', () => {
		const firstStart = () => {}
		const secondStart = () => {}
		const earlier: ChainNode = {
			added: { start: firstStart },
			key: 'dup:0',
			parent: undefined,
			refs: false
		}
		const later: ChainNode = {
			added: { start: secondStart },
			key: 'dup:0',
			dup: true,
			parent: earlier,
			refs: false
		}

		const flat = flattenChain(later) as any
		expect(flat.start).toEqual([secondStart])
	})

	it('preserves schema scope precedence within a layer and resets ranks across layers', () => {
		const globalBody = { type: 'string' } as any
		const localBody = { type: 'number' } as any
		const innerGlobalBody = { type: 'boolean' } as any

		const over: ChainNode = {
			added: { body: globalBody },
			scope: 'global',
			parent: {
				added: { body: localBody },
				scope: 'local',
				parent: undefined,
				refs: false
			},
			refs: false
		}
		const combine: ChainNode = {
			added: { body: innerGlobalBody },
			scope: 'global',
			parent: undefined,
			refs: false
		}

		// Within `over`, local beats later global; in `combine`, inner layer overrides outer
		expect((flattenChain(over) as any).body).toBe(localBody)
		expect((flattenChain({ combine, over, refs: false }) as any).body).toBe(
			innerGlobalBody
		)
	})

	it('merges detail objects instead of collecting them as event arrays', () => {
		const parent: ChainNode = {
			added: { detail: { tags: ['a'], summary: 'one' } },
			key: 'd:1',
			parent: undefined,
			refs: false
		}
		const child: ChainNode = {
			added: { detail: { tags: ['b'], description: 'two' } },
			key: 'd:2',
			parent,
			refs: false
		}

		const flat = flattenChain(child) as any
		expect(Array.isArray(flat.detail)).toBe(false)
		expect(flat.detail).toEqual({
			tags: ['a', 'b'],
			summary: 'one',
			description: 'two'
		})
	})

	it('tracks a single function appearing as both plain beforeHandle and derive', () => {
		const dual = () => ({ x: 1 })
		const plain = () => {}
		const node: ChainNode = {
			added: {
				beforeHandle: [dual, plain, dual],
				'~deriveEntries': [[dual, 'beforeHandle'], dual]
			} as any,
			key: 'mix:1',
			parent: undefined,
			refs: false
		}

		const flat = flattenChain(node) as any
		expect(flat.beforeHandle).toEqual([dual, plain, dual])
		expect(flat['~deriveEntries']).toEqual([
			[dual, 'beforeHandle'],
			dual
		])
	})
})
