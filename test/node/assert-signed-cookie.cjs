// Bun never signs with `node:crypto`, so only Node can check that signer. The
// signature is the one Bun makes: a cookie must survive a change of runtime
module.exports = async (Elysia, format) => {
	const app = new Elysia({ cookie: { secrets: 'secret', sign: ['session'] } })
		.get('/set', ({ cookie: { session } }) => {
			session.value = 'himari'
		})
		.get('/get', ({ cookie: { session } }) => session.value)

	// the fallback for a runtime without `node:crypto`
	const { subtle } = globalThis.crypto
	subtle.sign = () => {
		throw new Error(`❌ ${format} Node.js signed with WebCrypto`)
	}

	const signed =
		'session=himari.MG%2BueQSuH8jzDIlucwoJCqf73DxdtEipaHm5WfQEuRo'
	const set = await app.handle(new Request('http://localhost/set'))
	const get = async (cookie) => {
		const response = await app.handle(
			new Request('http://localhost/get', { headers: { cookie } })
		)

		return `${response.status} ${await response.text()}`
	}

	const cookie = set.headers.get('set-cookie')
	if (cookie !== `${signed}; Path=/`)
		throw new Error(`❌ ${format} Node.js signed a cookie as ${cookie}`)

	if ((await get(signed)) !== '200 himari')
		throw new Error(`❌ ${format} Node.js rejected its own signature`)

	if (!(await get(signed.replace('himari', 'mika'))).startsWith('400'))
		throw new Error(`❌ ${format} Node.js accepted a forged cookie`)

	delete subtle.sign

	console.log(`✅ ${format} Node.js signs cookies as Bun does`)
}
