// argv: <bundle> <hidden | visible> <paths, `ws:` to upgrade>. Prints the answers
const [bundle, source, ...paths] = process.argv.slice(2)

// what `bun build --compile --aot --no-compile-function-source` leaves of it
if (source === 'hidden')
	Function.prototype.toString = function () {
		return 'function () {\n    [native code]\n}'
	}

const { app } = await import(bundle!)
app.listen(0)
await app.modules

const http = async (path: string) => {
	const response = await fetch(`http://localhost:${app.server.port}${path}`)

	return [
		response.status,
		response.headers.get('x-transform'),
		await response.text()
	]
}

const upgrade = (path: string) =>
	new Promise((resolve) => {
		const ws = new WebSocket(`ws://localhost:${app.server.port}${path}`, {
			headers: { cookie: 'name=himari' }
		} as any)
		ws.onopen = () => ws.send('ping')
		ws.onmessage = (event) => resolve(event.data)
		ws.onerror = () => resolve('upgrade rejected')
	})

const answers: unknown[] = []
for (const path of paths)
	answers.push(
		await (path.startsWith('ws:') ? upgrade(path.slice(3)) : http(path))
	)

console.log(JSON.stringify(answers))
process.exit(0)
