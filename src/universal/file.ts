import { type createReadStream as CreateReadStream } from 'fs'
import { type readFile as ReadFile, type stat as Stat } from 'fs/promises'
import type { BunFile } from 'bun'

import { isBun } from './constants'
import { isElysiaFile, markElysiaFile } from './file-brand'

const text = 'text/'
const application = 'application/'
const image = 'image/'
const msft365 = 'application/vnd.openxmlformats-officedocument.'

export const mime = {
	// web
	html: `${text}html`,
	htm: `${text}html`,
	css: `${text}css`,
	js: `${application}javascript`,
	ts: `${application}typescript`,
	json: `${application}json`,
	xml: `${application}xml`,

	// images
	jpg: `${image}jpeg`,
	jpeg: `${image}jpeg`,
	png: `${image}png`,
	gif: `${image}gif`,
	webp: `${image}webp`,
	avif: `${image}avif`,
	svg: `${image}svg+xml`,
	ico: `${image}x-icon`,

	// video
	mp4: 'video/mp4',
	webm: 'video/webm',

	// audio
	mp3: 'audio/mpeg',
	wav: 'audio/x-wav',

	// fonts
	woff: 'font/woff',
	woff2: 'font/woff2',
	ttf: 'font/ttf',
	otf: 'font/otf',

	// docs
	pdf: `${application}pdf`,
	txt: `${text}plain`,
	csv: `${text}csv`,

	// archive
	zip: `${application}zip`,

	// office
	doc: `${application}msword`,
	docx: `${msft365}wordprocessingml.document`,
	xls: `${application}vnd.ms-excel`,
	xlsx: `${msft365}spreadsheetml.sheet`,
	ppt: `${application}vnd.ms-powerpoint`,
	pptx: `${msft365}presentationml.presentation`
} as const

/**
 * Serve a file from a path as the response.
 */
export const file = (path: string) => new ElysiaFile(path)

let createReadStream: typeof CreateReadStream
let stat: typeof Stat
let readFile: typeof ReadFile

function warnMissing() {
	console.warn(
		new Error(
			'[Elysia] `file` require `fs` which is not available in this environment'
		)
	)
}

export class ElysiaFile {
	static {
		Object.defineProperty(this, 'name', { value: 'ElysiaFile' })
	}

	readonly #value?: BunFile

	constructor(public path: string) {
		markElysiaFile(this)
		if (isBun) this.#value = Bun.file(path)
		else {
			// Browser
			if (!createReadStream || !stat) {
				// @ts-ignore
				if (typeof window !== 'undefined') {
					console.warn('Browser environment does not support file')
					return
				}

				if (
					typeof process === 'undefined' ||
					typeof process.getBuiltinModule !== 'function'
				) {
					warnMissing()
					return
				}

				const fs = process.getBuiltinModule('fs')
				if (
					!fs ||
					typeof fs.createReadStream !== 'function' ||
					typeof fs.promises?.stat !== 'function'
				) {
					warnMissing()
					return
				}

				createReadStream = fs.createReadStream
				stat = fs.promises.stat
				readFile = fs.promises.readFile
			}
		}
	}

	/**
	 * Brand check on the WeakSet: true for subclasses, and unlike
	 * `instanceof` it never walks the prototype chain, so no user trap runs
	 */
	static isElysiaFile(value: unknown): value is ElysiaFile {
		return isElysiaFile(value)
	}

	get stats() {
		if (isBun || !stat) return

		const value = stat(this.path)
		value.catch(() => {})

		return value
	}

	get value() {
		if (isBun) return this.#value

		const stream = createReadStream?.(this.path)
		stream?.on?.('error', () => {})

		return stream
	}

	async read() {
		return new File(
			[await readFile(this.path)],
			this.path.split(/[\\/]/).pop()!,
			{ type: this.type }
		)
	}

	slice(start: number, end: number) {
		if (isBun) return this.#value?.slice(start, end)

		const stream = createReadStream?.(this.path, {
			start,
			end: end - 1
		})
		stream?.on?.('error', () => {})

		return stream
	}

	get type() {
		const index = this.path.lastIndexOf('.')
		const extension =
			index === -1 ? '' : this.path.slice(index + 1).toLowerCase()

		return (
			// @ts-ignore
			mime[extension] || 'application/octet-stream'
		)
	}
}
