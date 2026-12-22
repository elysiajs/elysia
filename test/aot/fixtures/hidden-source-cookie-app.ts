import { Elysia } from '../../../src'
import { websocket } from '../../../src/plugin/websocket'

export const app = new Elysia().use(websocket()).ws('/cookie', {
	message(ws) {
		ws.send(String(ws.cookie.name!.value))
	}
})
