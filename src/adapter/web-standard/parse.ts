import { formDataToObject } from './utils'

import { parseQuery } from '../../parse-query'
import type { Context } from '../../context'
import type { ElysiaAdapterOptions } from '../types'

function parseFormData(context: Context) {
	// @ts-ignore
	return context.request.formData().then(formDataToObject)
}

const arrayBuffer = (context: Context) => context.request.arrayBuffer()
const json = (context: Context) => context.request.json() as any
const text = (context: Context) => context.request.text()
const urlencoded = (context: Context) => context.request.text().then(parseQuery)

// Own module: only the body-parse links (`pf`/`pj`/`pu`/`pa`/`pt`/`pd`) and
// the handler JIT read it, an AOT strip build without them stubs it
export const parse: ElysiaAdapterOptions['parse'] = {
	arrayBuffer,
	formData: parseFormData,
	json,
	text,
	urlencoded,
	default(context, ct) {
		switch (ct.charCodeAt(12)) {
			case 106:
				if (ct === 'application/json') return json(context)
				break

			case 120:
				if (ct === 'application/x-www-form-urlencoded')
					return urlencoded(context)
				break

			case 111:
				if (ct === 'application/octet-stream')
					return arrayBuffer(context)
				break

			case 114:
				if (ct === 'multipart/form-data') return parseFormData(context)
		}

		if (ct.charCodeAt(0) === 116 && ct.startsWith('text/'))
			return text(context)

		// RFC 6839 structured syntax suffix
		if (ct.endsWith('+json')) return json(context)
	}
}
