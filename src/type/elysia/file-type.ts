import type { FileType, FileUnit } from '../types'
import type { MaybeArray, MaybePromise } from '../../types'
import { ValidationError } from '../../error'
import { isAsyncFunction } from '../../utils'
import { isProduction } from '../../universal/is-production'
import { ASYNC_REFINE } from '../constants'
import { escapePointerSegment } from '../shared'

export type FileTypeDetector = (
	file: File
) => MaybePromise<string | { mime?: string } | null | undefined>

let fileTypeDetectors: FileTypeDetector[] | undefined

export function setFileTypeDetector(detector: MaybeArray<FileTypeDetector>) {
	fileTypeDetectors = Array.isArray(detector) ? detector : [detector]
}

let warnedMissingDetector = false

function warnMissingFileTypeDetector() {
	if (warnedMissingDetector || isProduction()) return

	warnedMissingDetector = true
	console.warn(
		'[elysia] missing file type detector, call setFileTypeDetector()'
	)
}

async function detectFileType(file: File): Promise<string | undefined> {
	for (let i = 0; i < fileTypeDetectors!.length; i++) {
		const result = await fileTypeDetectors![i](file)
		const mime = typeof result === 'string' ? result : result?.mime

		if (mime) return mime
	}
}

export async function fileType(
	file: MaybeArray<File | undefined>,
	type: MaybeArray<FileType>
): Promise<boolean> {
	if (Array.isArray(file)) {
		const results = await Promise.all(file.map((f) => fileType(f, type)))

		return results.every(Boolean)
	}

	if (!file) return false

	const types = typeof type === 'string' ? [type] : type
	if (!matchesAnyFileType(file.type, types)) return false

	if (!fileTypeDetectors) {
		warnMissingFileTypeDetector()

		return false
	}

	const mime = await detectFileType(file)
	if (mime && matchesAnyFileType(mime, types)) return true

	return false
}

let collecting = false
let collectEpoch = 0
let pendingFileTypeChecks: PendingFileTypeCheck[] | undefined

export interface PendingFileTypeCheck {
	check: Promise<true | string>
	/** kept so a failed detection can be located in the validated value
	 *  (identity walk on failure only) for a path-aware error */
	file: File
}

export const MAX_QUEUED_FILE_TYPE_CHECKS = 64

/** per-slot detector budget, reset on each validation pass via `epoch` */
export interface FileTypeBudget {
	epoch: number
	count: number
	limit: number
}

export const isAsyncPredicate = (v: any): boolean =>
	Array.isArray(v)
		? v.some(isAsyncPredicate)
		: typeof v?.check === 'function' &&
			(isAsyncFunction(v.check) || v.check[ASYNC_REFINE] === true)

export function collectFileTypeChecks() {
	collecting = true
	collectEpoch++
}

export function takeFileTypeChecks() {
	collecting = false

	const pending = pendingFileTypeChecks
	pendingFileTypeChecks = undefined

	return pending
}

const queueFileTypeCheck = (file: File, check: Promise<true | string>) =>
	(pendingFileTypeChecks ??= []).push({ file, check })

export function maybeQueueFileTypeCheck(
	value: File,
	types: FileType[],
	message: string,
	budget: FileTypeBudget
) {
	if (!collecting) return

	if (budget.epoch !== collectEpoch) {
		budget.epoch = collectEpoch
		budget.count = 0
	}

	if (budget.count++ >= budget.limit) {
		if (budget.count === budget.limit + 1)
			queueFileTypeCheck(
				value,
				Promise.resolve(`Expect at most ${budget.limit} files`)
			)

		return
	}

	if (!fileTypeDetectors) {
		warnMissingFileTypeDetector()
		queueFileTypeCheck(value, Promise.resolve(message))

		return
	}

	queueFileTypeCheck(
		value,
		detectFileType(value).then(
			(mime) =>
				mime && matchesAnyFileType(mime, types)
					? (true as const)
					: message,
			() => message
		)
	)
}

async function enforceFileTypeChecks(
	pending: PendingFileTypeCheck[],
	type: string | undefined,
	value: unknown,
	schema: unknown
): Promise<void> {
	const results = await Promise.all(pending.map((x) => x.check))

	for (let i = 0; i < results.length; i++)
		if (results[i] !== true)
			throw new ValidationError(
				type,
				value,
				[
					{
						instancePath:
							findInstancePath(value, pending[i].file) ?? '',
						message: results[i]
					}
				],
				schema
			)
}

function findInstancePath(
	value: unknown,
	target: unknown,
	path = ''
): string | undefined {
	if (value === target) return path
	if (!value || typeof value !== 'object') return

	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			const found = findInstancePath(value[i], target, `${path}/${i}`)
			if (found !== undefined) return found
		}

		return
	}

	for (const key in value) {
		const found = findInstancePath(
			(value as Record<string, unknown>)[key],
			target,
			`${path}/${escapePointerSegment(key)}`
		)
		if (found !== undefined) return found
	}
}

/**
 * Run a sync `check`, then wait for the detectors its file refinements queued.
 * `restart` drops what is queued, for a `check` that validates a second value
 */
export async function checkFileTypes<T>(
	type: string | undefined,
	schema: unknown,
	check: (restart: () => void) => T
): Promise<T> {
	let pending: PendingFileTypeCheck[] | undefined
	let value: T

	collectFileTypeChecks()
	try {
		value = check(() => {
			takeFileTypeChecks()
			collectFileTypeChecks()
		})
	} finally {
		// even if the check throws, or the next validation inherits the queue
		pending = takeFileTypeChecks()
	}

	if (pending) await enforceFileTypeChecks(pending, type, value, schema)

	return value
}

// does `mime` match any of the accepted file types?
export function matchesAnyFileType(mime: string, types: FileType[]): boolean {
	for (let i = 0; i < types.length; i++)
		if (checkFileExtension(mime, types[i])) return true

	return false
}

export function checkFileExtension(type: string, extension: string) {
	const slashIdx = extension.indexOf('/')
	if (slashIdx === -1) return type.startsWith(extension + '/')

	if (
		extension.charCodeAt(extension.length - 1) === 42 /* '*' */ &&
		extension.charCodeAt(extension.length - 2) === 47 /* '/' */
	) {
		return type.startsWith(extension.slice(0, -1))
	}

	// Exact MIME match (e.g. "image/png" must NOT match "image/png-malicious")
	return type === extension
}

export function parseFileUnit(size: FileUnit) {
	if (typeof size !== 'string') return size

	const unit = size.slice(-1)
	const mult = unit === 'k' ? 1024 : unit === 'm' ? 1048576 : 0
	return mult ? +size.slice(0, -1) * mult : +size
}
