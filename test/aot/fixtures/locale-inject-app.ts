import * as type from 'typebox/type'
import {
	Arguments,
	Environment,
	Hashing,
	Memory,
	Settings
} from 'typebox/system'

import { Elysia, t, TypeSystem, setupTypebox } from '../../../src'

// a `system` without `.System`, as `TypeboxTypeNamespaces['system']` permits
const settings = { ...Settings }
setupTypebox({
	typebox: {
		type,
		system: { Arguments, Environment, Hashing, Memory, Settings: settings }
	}
})

export const app = new Elysia().post(
	'/',
	{ body: t.Object({ name: t.String() }) },
	({ body }) => body.name
)

if (!process.env.ELYSIA_AOT_BUILD)
	console.log(
		JSON.stringify([
			TypeSystem.Settings === settings,
			Object.keys(TypeSystem.Locale).length
		])
	)
