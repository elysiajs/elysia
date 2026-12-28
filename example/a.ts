import { Elysia, inAotBuild, Manifest, t } from '../src'

const q = new Elysia()
	.decorate("a", "A")

const app = new Elysia()
	.guard({
		derive: () => ({ b: 'b' })
	})
	.get(
		'/',
		{
			derive: () => ({ c: 'c' }),
			cookie: t.Optional(
				t.Object({
					a: t
						.Codec(t.String())
						.Decode((v) => v)
						.Encode((v) => v + '!')
				})
			)
		},
		({ cookie: { a } }) => (a.value = 'yes')
)
	.get('/b', ({ status }) => status(401))
	.listen(3000)
