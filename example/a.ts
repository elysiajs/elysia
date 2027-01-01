import { Elysia, inAotBuild, Manifest, t, HTTPError } from '../src'

class NoBook extends HTTPError.id('NO_BOOK', 404) {
	detail = `Book id ${this.id} doesn't exist`

	constructor(public id: string) {
		super()
	}
}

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
