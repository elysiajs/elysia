// ESM on Node has no `require`: it once ran TypeBox's own functions, not Elysia's,
// and sent fields no schema declares
module.exports = async (Elysia, t, format) => {
	const day = t
		.Codec(t.String())
		.Decode((value) => new Date(value))
		.Encode((value) => value.toISOString().slice(0, 10))
	const user = t.Object({ id: t.String() })
	const sent = { id: '1', passwordHash: 'x' }

	for (const [name, response, value, expected] of [
		[
			'a list of intersections with a codec',
			t.Array(t.Intersect([user, t.Object({ at: day })])),
			[{ ...sent, at: new Date(0) }],
			[{ id: '1', at: '1970-01-01' }]
		],
		[
			'a union a codec writes into',
			t.Union([
				t.Object({ at: t.String(), user: t.Any() }),
				t.Object({ at: day, user })
			]),
			{ at: new Date(0), user: sent },
			{ at: '1970-01-01', user: { id: '1' } }
		]
	])
		for (const normalize of [true, 'typebox']) {
			const answer = await new Elysia({ normalize })
				.get('/', { response }, () => value)
				.handle(new Request('http://localhost/'))
			const body = await answer.text()

			if (body !== JSON.stringify(expected))
				throw new Error(
					`❌ ${format} Node.js ${name}, normalize ${normalize}, answered ${answer.status} ${body}`
				)
		}

	console.log(`✅ ${format} Node.js sends declared fields only`)
}
