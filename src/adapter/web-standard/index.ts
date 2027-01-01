import { mapCompactResponse, mapResponse } from './handler'
import { parse } from './parse'

import type { ElysiaAdapter } from '..'

export const WebStandardAdapter = {
	parse,
	response: {
		map: mapResponse,
		supportsDefaultHeaderSink: true,
		compact: mapCompactResponse
	}
} as const satisfies ElysiaAdapter
