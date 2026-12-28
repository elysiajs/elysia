import { Elysia, t } from '../../../src'
import { websocket } from '../../../src/plugin/websocket'

export const app = new Elysia()
	.use(websocket())
	.ws('/plain', {
		message(ws, message) {
			ws.send(message)
		}
	})
	.onTransform(({ set }) => {
		set.headers['x-transform'] = 'ran'
	})
	.ws('/transform', {
		message(ws, message) {
			ws.send(message)
		}
	})
	.get('/', () => 'hello')
	.get('/user/:id', { params: t.Object({ id: t.Numeric() }) }, ({ params }) => ({
		id: params.id
	}))
