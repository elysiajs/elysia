/** Runs captured validators with the TypeBox bridge deliberately unwired. */
import { readFileSync } from 'node:fs'

import { type CapturedValidator } from '../../../src/compile/aot'
import { buildFrozenRouteValidator } from '../../../src/compile/handler/frozen-validator'
import { coercesForSlot, isBridgeLive } from '../../../src/type/bridge'
import { claimManifest, materialise } from '../_manifest'

const out = (tag: string, data: unknown) =>
	console.log(tag, JSON.stringify(data))

// The bridge must remain unwired for this process to isolate frozen reconstruction.
try {
	coercesForSlot('body', { '~kind': 'Object' } as any)
	out('BRIDGE', 'wired')
	process.exit(2)
} catch {
	out('BRIDGE', 'unwired')
}

// The liveness fast path must report a dead bridge here
out('LIVE', isBridgeLive())

const payload = JSON.parse(readFileSync(process.env.PAYLOAD!, 'utf8')) as {
	captured: CapturedValidator[]
	schema: unknown
	cases: unknown[]
	method: string
	path: string
}

const claimed = claimManifest({ validators: materialise(payload.captured) })

const hook = { body: payload.schema } as any
const root = { ...claimed, '~config': {}, '~ext': {} } as any

// A live RouteValidator must fail here, proving success uses frozen reconstruction.
if (process.env.USE_LIVE_VALIDATOR === '1') {
	const { RouteValidator } = await import('../../../src/validator/route')
	try {
		// eslint-disable-next-line no-new
		new RouteValidator(hook, {
			aot: { method: payload.method, path: payload.path }
		} as any)
		out('RESULT', { liveValidatorThrew: false })
	} catch (error: any) {
		out('RESULT', {
			liveValidatorThrew: true,
			message: String(error?.message).slice(0, 60)
		})
	}
	process.exit(0)
}

const validator = buildFrozenRouteValidator(
	hook,
	root,
	payload.method as any,
	payload.path
)

if (!validator || !(validator as any).body) {
	out('RESULT', { reconstructed: false })
	process.exit(0)
}

const results = payload.cases.map((value) => {
	try {
		return { ok: true, value: (validator as any).body.From(value, 'body') }
	} catch (error: any) {
		return { ok: false, status: error?.status ?? 500 }
	}
})

out('RESULT', { reconstructed: true, results })

// Exercise the actual detour site: with a dead bridge `Reconstruct.validator`
// must return a frozen validator without throwing, and must not wire the
// bridge as a side effect
const { Reconstruct } = await import('../../../src/compile/handler/reconstruct')
const detour = Reconstruct.validator(
	hook,
	root,
	payload.method as any,
	payload.path
)
out('RECONSTRUCT', {
	frozen: !!detour && !!(detour as any).body,
	liveAfter: isBridgeLive()
})
