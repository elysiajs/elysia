import { Kind, type TSchema } from '@sinclair/typebox'
import { TransformDecodeError, Value } from '@sinclair/typebox/value'
import type { Context } from './context'
import { parseCookie } from './cookies'
import {
	ElysiaCustomStatusResponse,
	type ElysiaErrors,
	NotFoundError,
	status,
	ValidationError
} from './error'
import type { AnyElysia, CookieOptions } from './index'
import { appendQueryArray, parseQuery } from './parse-query'
import { parseFormData } from './form-data'
import { coercePrimitiveRoot } from './replace-schema'
import {
	applySchemaDefaults,
	getQueryArrayKeys,
	getSchemaProperties,
	getSchemaValidator,
	hasType,
	isUnion,
	unwrapImportSchema,
	type ElysiaTypeCheck
} from './schema'
import { fileType } from './type-system/utils'
import type { Handler, LifeCycleStore, SchemaValidator } from './types'
import {
	getPathStart,
	hasSetImmediate,
	mergeCookie,
	redirect,
	safeAssign,
	StatusMap,
	signCookie
} from './utils'

// JIT Handler
export type DynamicHandler = {
	handle: unknown | Handler<any, any>
	content?: string
	hooks: Partial<LifeCycleStore>
	validator?: SchemaValidator
	route: string
}

async function validateStandardSchema(
	type: string,
	validator: ElysiaTypeCheck<any>,
	value: unknown
) {
	const result = await validator.Validate!(value)

	if (result.issues)
		throw new ValidationError(
			type,
			validator,
			value,
			false,
			result.issues as any
		)

	return result.value
}

const isTypedFile = (property: TSchema) =>
	!!property.extension &&
	(property[Kind] === 'File' || property[Kind] === 'Files')

const hasTypedFile = (schema: TSchema): boolean => {
	if (schema.properties)
		return Object.values(schema.properties as Record<string, TSchema>).some(
			isTypedFile
		)

	const members = (schema.allOf ?? schema.anyOf ?? schema.oneOf) as
		| TSchema[]
		| undefined

	return !!members?.some(hasTypedFile)
}

const matchesSchema = (schema: TSchema, value: unknown) => {
	try {
		return Value.Check(schema, value)
	} catch {
		return false
	}
}

const findFileProperties = (
	schema: TSchema,
	body: unknown
): Record<string, TSchema> | undefined => {
	if (schema.properties) return schema.properties

	if (schema.allOf) {
		let properties: Record<string, TSchema> | undefined

		for (const member of schema.allOf as TSchema[]) {
			const found = findFileProperties(member, body)
			if (found) properties = { ...properties, ...found }
		}

		return properties
	}

	const branches = (schema.anyOf ?? schema.oneOf) as TSchema[] | undefined

	if (branches)
		for (const branch of branches)
			if (hasTypedFile(branch) && matchesSchema(branch, body))
				return findFileProperties(branch, body)
}

const validateFileTypes = async (
	body: any,
	properties: Record<string, TSchema> | undefined
) => {
	if (properties)
		for (const key in properties)
			if (isTypedFile(properties[key]))
				await fileType(
					body?.[key],
					properties[key].extension,
					`body.${key}`
				)
}

/**
 * Run mapResponse hooks, the first value returned replaces the response
 */
// A Response and a stream are served as is. A generator is cleaned chunk by
// chunk as it streams
const pickResponseValidator = (
	validators: Record<number, ElysiaTypeCheck<any>> | undefined,
	status: number,
	response: unknown
) => {
	if (response instanceof Response || response instanceof ReadableStream)
		return

	if (typeof (response as Generator)?.next !== 'function')
		return validators?.[status]

	if (validators) (response as any)['~chunk'] = validators
}

const runMapResponse = async (
	hooks: NonNullable<LifeCycleStore['mapResponse']>,
	context: any,
	response: unknown
) => {
	context.response = context.responseValue = response

	for (let i = 0; i < hooks.length; i++) {
		let mapped: unknown = hooks[i].fn(context)
		if (mapped instanceof Promise) mapped = await mapped

		if (mapped !== undefined)
			return (context.response = context.responseValue = mapped)
	}

	return response
}

export const createDynamicHandler = (app: AnyElysia) => {
	const { mapResponse, mapEarlyResponse } = app['~adapter'].handler

	// @ts-expect-error
	const defaultHeader = app.setHeaders

	const fileUnions = new WeakMap<
		ElysiaTypeCheck<any>,
		[ElysiaTypeCheck<any>, Record<string, TSchema>][]
	>()

	const findFileUnionProperties = (
		bodyValidator: ElysiaTypeCheck<any>,
		body: unknown
	) => {
		let candidates = fileUnions.get(bodyValidator)

		if (!candidates) {
			candidates = []

			for (const type of bodyValidator.schema.anyOf as TSchema[]) {
				if (!hasType('File', type) && !hasType('Files', type)) continue

				const candidate = getSchemaValidator(type, {
					// @ts-expect-error
					modules: app.definitions.typebox,
					dynamic: !app.config.aot,
					// @ts-expect-error
					models: app.definitions.type,
					normalize: app.config.normalize,
					additionalCoerce: coercePrimitiveRoot(),
					sanitize: () => app.config.sanitize
				})
				if (!candidate) continue

				const properties =
					getSchemaProperties(candidate.schema) ??
					getSchemaProperties(type)

				if (properties && Object.values(properties).some(isTypedFile))
					candidates.push([candidate, properties])
			}

			fileUnions.set(bodyValidator, candidates)
		}

		for (const [candidate, properties] of candidates)
			if (candidate.Check(body)) return properties
	}

	return async (request: Request): Promise<Response> => {
		const url = request.url,
			s = getPathStart(url),
			qi = url.indexOf('?', s + 1),
			path = qi === -1 ? url.substring(s) : url.substring(s, qi)

		const set: Context['set'] = {
			cookie: {},
			status: 200,
			headers: defaultHeader ? { ...defaultHeader } : {}
		}

		const context = Object.assign(
			{},
			// @ts-expect-error
			app.singleton.decorator,
			{
				set,
				// @ts-expect-error
				store: app.singleton.store,
				request,
				path,
				qi,
				error: status,
				status,
				redirect
			}
		) as unknown as Context & {
			response: unknown
		}

		let hooks: DynamicHandler['hooks']

		try {
			if (app.event.request)
				for (let i = 0; i < app.event.request.length; i++) {
					const onRequest = app.event.request[i].fn
					let response = onRequest(context as any)
					if (response instanceof Promise) response = await response

					response = mapEarlyResponse(response, set)
					if (response) return (context.response = response)
				}

			const isWS =
				request.method === 'GET' &&
				request.headers.get('upgrade')?.toLowerCase() === 'websocket'

			const methodKey = isWS ? 'WS' : request.method

			const handler =
				app.router.dynamic.find(request.method, path) ??
				app.router.dynamic.find(methodKey, path) ??
				app.router.dynamic.find('ALL', path)

			if (!handler) {
				// @ts-expect-error
				context.query =
					qi === -1 ? {} : parseQuery(url.substring(qi + 1))

				throw new NotFoundError()
			}

			const { handle, validator, content, route } = handler.store
			hooks = handler.store.hooks
			const isMount = !!hooks.config?.mount

			let body: string | Record<string, any> | undefined
			if (
				!isMount &&
				request.method !== 'GET' &&
				request.method !== 'HEAD'
			) {
				if (content) {
					switch (content) {
						case 'application/json':
							body = (await request.json()) as any
							break

						case 'text/plain':
							body = await request.text()
							break

						case 'application/x-www-form-urlencoded':
							body = parseQuery(await request.text())
							break

						case 'application/octet-stream':
							body = await request.arrayBuffer()
							break

						case 'multipart/form-data': {
							body = parseFormData(await request.formData())

							break
						}
					}
				} else {
					let contentType
					if (request.body)
						contentType = request.headers.get('content-type')

					if (contentType) {
						const index = contentType.indexOf(';')
						if (index !== -1)
							contentType = contentType.slice(0, index)

						// @ts-expect-error
						context.contentType = contentType

						if (hooks.parse)
							for (let i = 0; i < hooks.parse.length; i++) {
								const hook = hooks.parse[i].fn

								if (typeof hook === 'string')
									switch (hook) {
										case 'json':
										case 'application/json':
											body = (await request.json()) as any
											break

										case 'text':
										case 'text/plain':
											body = await request.text()
											break

										case 'urlencoded':
										case 'application/x-www-form-urlencoded':
											body = parseQuery(
												await request.text()
											)
											break

										case 'arrayBuffer':
										case 'application/octet-stream':
											body = await request.arrayBuffer()
											break

										case 'formdata':
										case 'multipart/form-data': {
											body = parseFormData(
												await request.formData()
											)

											break
										}

										default: {
											const parser = app['~parser'][hook]
											if (parser) {
												let temp = parser(
													context as any,
													contentType
												)
												if (temp instanceof Promise)
													temp = await temp

												if (temp) {
													body = temp
													break
												}
											}
											break
										}
									}
								else {
									let temp = hook(context as any, contentType)
									if (temp instanceof Promise)
										temp = await temp

									if (temp) {
										body = temp
										break
									}
								}
							}

						// @ts-expect-error
						delete context.contentType

						// body might be empty string thus can't use !body
						if (body === undefined) {
							switch (contentType) {
								case 'application/json':
									body = (await request.json()) as any
									break

								case 'text/plain':
									body = await request.text()
									break

								case 'application/x-www-form-urlencoded':
									body = parseQuery(await request.text())
									break

								case 'application/octet-stream':
									body = await request.arrayBuffer()
									break

								case 'multipart/form-data': {
									body = parseFormData(
										await request.formData()
									)

									break
								}
							}
						}
					}
				}
			}

			context.route = route
			context.body = body
			context.params = handler?.params || undefined

			// @ts-expect-error
			context.query = qi === -1 ? {} : parseQuery(url.substring(qi + 1))

			if (qi !== -1) {
				const { array, object } = getQueryArrayKeys(
					validator?.createQuery?.()?.schema
				)

				if (array)
					for (const key of Object.keys(array)) {
						const raw = context.query[key] as
							| string
							| string[]
							| undefined
						if (raw === undefined) continue

						let value: string | unknown[] | undefined
						for (const item of Array.isArray(raw) ? raw : [raw])
							value = appendQueryArray(value, item, object?.[key])

						// @ts-expect-error
						context.query[key] = value
					}
			}

			context.headers = {}
			for (const [key, value] of request.headers.entries())
				context.headers[key] = value

			const cookieValidator = validator?.createCookie?.()
			const defaultCookie = hooks.config?.cookie
				? mergeCookie(app.config.cookie ?? {}, hooks.config.cookie)
				: app.config.cookie
			const cookieMeta = {
				domain:
					defaultCookie?.domain ??
					// @ts-expect-error
					validator?.cookie?.config.domain,
				expires:
					defaultCookie?.expires ??
					// @ts-expect-error
					validator?.cookie?.config.expires,
				httpOnly:
					defaultCookie?.httpOnly ??
					// @ts-expect-error
					validator?.cookie?.config.httpOnly,
				maxAge:
					defaultCookie?.maxAge ??
					// @ts-expect-error
					validator?.cookie?.config.maxAge,
				// @ts-expect-error
				path: defaultCookie?.path ?? validator?.cookie?.config.path,
				priority:
					defaultCookie?.priority ??
					// @ts-expect-error
					validator?.cookie?.config.priority,
				partitioned:
					defaultCookie?.partitioned ??
					// @ts-expect-error
					validator?.cookie?.config.partitioned,
				sameSite:
					defaultCookie?.sameSite ??
					// @ts-expect-error
					validator?.cookie?.config.sameSite,
				secure:
					defaultCookie?.secure ??
					// @ts-expect-error
					validator?.cookie?.config.secure,
				secrets:
					defaultCookie?.secrets ??
					// @ts-expect-error
					validator?.cookie?.config.secrets,
				// @ts-expect-error
				sign: defaultCookie?.sign ?? validator?.cookie?.config.sign
			} as CookieOptions & {
				sign?: true | string | string[]
			}

			const cookieHeaderValue = request.headers.get('cookie')

			context.cookie = (await parseCookie(
				context.set,
				cookieHeaderValue,
				cookieMeta
			)) as any

			const headerValidator = validator?.createHeaders?.()
			if (headerValidator?.hasDefault)
				context.headers = applySchemaDefaults(
					headerValidator,
					context.headers,
					true
				) as any

			const paramsValidator = validator?.createParams?.()
			if (paramsValidator?.hasDefault)
				context.params = applySchemaDefaults(
					paramsValidator,
					context.params,
					true
				) as any

			const queryValidator = validator?.createQuery?.()
			if (queryValidator?.hasDefault)
				context.query = applySchemaDefaults(
					queryValidator,
					context.query,
					true
				) as any

			if (hooks.transform)
				for (let i = 0; i < hooks.transform.length; i++) {
					const hook = hooks.transform[i]
					let response = hook.fn(context)

					if (response instanceof Promise) response = await response

					// @ts-expect-error just in case
					if (response instanceof ElysiaCustomStatusResponse) {
						const result = mapEarlyResponse(response, context.set)
						if (result)
							return (context.response = result) as Response
					}

					if (hook.subType === 'derive') safeAssign(context, response)
				}

			if (validator) {
				if (headerValidator) {
					const _header = structuredClone(context.headers)
					for (const [key, value] of request.headers)
						_header[key] = value

					if (headerValidator.provider === 'standard')
						context.headers = await validateStandardSchema(
							'header',
							headerValidator,
							_header
						)
					else if (validator.headers!.Check(_header) === false)
						throw new ValidationError(
							'header',
							validator.headers!,
							_header
						)
					else if (headerValidator.Decode)
						// @ts-ignore
						context.headers = headerValidator.Decode(_header)
				}

				if (paramsValidator?.provider === 'standard') {
					context.params = await validateStandardSchema(
						'params',
						paramsValidator,
						context.params
					)
				} else if (paramsValidator?.Check(context.params) === false) {
					throw new ValidationError(
						'params',
						validator.params!,
						context.params
					)
				} else if (validator.params?.Decode)
					// @ts-ignore
					context.params = validator.params.Decode(context.params)

				if (validator.query?.schema) {
					let schema = validator.query.schema
					if (schema.$defs?.[schema.$ref])
						schema = schema.$defs[schema.$ref]

					const properties = getSchemaProperties(schema)

					if (properties) {
						for (const property of Object.keys(properties)) {
							const value = properties[property]
							if (
								(value.type === 'array' ||
									value.items?.type === 'string') &&
								typeof context.query[property] === 'string' &&
								context.query[property]
							) {
								// @ts-expect-error
								context.query[property] =
									context.query[property].split(',')
							}
						}
					}
				}

				if (queryValidator?.provider === 'standard')
					context.query = await validateStandardSchema(
						'query',
						queryValidator,
						context.query
					)
				else if (queryValidator?.Check(context.query) === false)
					throw new ValidationError(
						'query',
						validator.query!,
						context.query
					)
				else if (validator.query?.Decode)
					context.query = validator.query.Decode(context.query) as any

				if (cookieValidator) {
					let cookieValue: Record<string, unknown> = {}
					for (const [key, value] of Object.entries(context.cookie))
						cookieValue[key] = value.value

					if (cookieValidator.provider === 'standard') {
						cookieValue = await validateStandardSchema(
							'cookie',
							cookieValidator,
							cookieValue
						)

						// Mirrors the AOT path: write the validated values back
						// into the cookie jar
						for (const key of Object.keys(cookieValue))
							context.cookie[key].value = cookieValue[key]
					} else if (cookieValidator.Check(cookieValue) === false)
						throw new ValidationError(
							'cookie',
							cookieValidator,
							cookieValue
						)
					else if (cookieValidator.Decode) {
						cookieValue = cookieValidator.Decode(cookieValue) as any

						for (const key of Object.keys(cookieValue))
							context.cookie[key].value = cookieValue[key]
					}
				}

				const bodyValidator = validator.createBody?.()
				if (bodyValidator?.hasDefault) {
					body = applySchemaDefaults(bodyValidator, body) as any
					context.body = body
				}

				if (bodyValidator?.provider === 'standard')
					context.body = await validateStandardSchema(
						'body',
						bodyValidator,
						body
					)
				else if (bodyValidator?.Check(body) === false)
					throw new ValidationError('body', validator.body!, body)

				if (validator.body)
					await validateFileTypes(
						body,
						isUnion(validator.body.schema) &&
							validator.body.schema.anyOf?.length
							? findFileUnionProperties(validator.body, body)
							: findFileProperties(
									unwrapImportSchema(validator.body.schema),
									body
								)
					)

				if (
					bodyValidator?.provider !== 'standard' &&
					validator.body?.Decode
				) {
					let decoded = validator.body.Decode(body) as any
					if (decoded instanceof Promise) decoded = await decoded

					// Zod returns { value: ... } wrapper
					context.body = decoded?.value ?? decoded
				}
			}

			if (hooks.beforeHandle)
				for (let i = 0; i < hooks.beforeHandle.length; i++) {
					const hook = hooks.beforeHandle[i]
					let response = hook.fn(context)
					if (response instanceof Promise) response = await response

					if (response instanceof ElysiaCustomStatusResponse) {
						// a status from resolve ends the request as is
						if (!hook.subType && hooks.mapResponse?.length)
							response = await runMapResponse(
								hooks.mapResponse,
								context,
								response
							)

						const result = mapEarlyResponse(response, context.set)
						if (result)
							return (context.response = result) as Response
					}

					if (hook.subType === 'resolve') {
						safeAssign(context, response)
						continue
					}

					// `false` is a falsey value, check for undefined instead
					if (response !== undefined) {
						;(
							context as Context & {
								response: unknown
							}
						).response = response

						if (hooks.afterHandle)
							for (let i = 0; i < hooks.afterHandle.length; i++) {
								let newResponse = hooks.afterHandle[i].fn(
									context as Context & {
										response: unknown
									}
								)
								if (newResponse instanceof Promise)
									newResponse = await newResponse

								if (newResponse) response = newResponse
							}

						if (hooks.mapResponse?.length)
							response = await runMapResponse(
								hooks.mapResponse,
								context,
								response
							)

						const result = mapEarlyResponse(response, context.set)
						// @ts-expect-error
						if (result) return (context.response = result)
					}
				}

			let response =
				typeof handle === 'function' ? handle(context) : handle
			if (response instanceof Promise) response = await response

			if (hooks.afterHandle?.length) {
				;(
					context as Context & {
						response: unknown
					}
				).response = response

				for (let i = 0; i < hooks.afterHandle.length; i++) {
					let response: unknown = hooks.afterHandle[i].fn(
						context as Context & {
							response: unknown
						}
					)
					if (response instanceof Promise) response = await response

					// a hook that returns nothing leaves the response as is
					if (response === undefined) continue

					const isCustomStatuResponse =
						response instanceof ElysiaCustomStatusResponse

					const status = isCustomStatuResponse
						? (response as ElysiaCustomStatusResponse<any>).code
						: set.status
							? typeof set.status === 'string'
								? StatusMap[set.status]
								: set.status
							: 200

					if (isCustomStatuResponse) {
						set.status = status
						response = (response as ElysiaCustomStatusResponse<any>)
							.response
					}

					const responseValidator = pickResponseValidator(
						validator?.createResponse?.(),
						status,
						response
					)

					if (responseValidator?.provider === 'standard')
						response = await validateStandardSchema(
							'response',
							responseValidator,
							response
						)
					else if (responseValidator?.Check(response) === false) {
						if (responseValidator?.Clean) {
							try {
								const temp = responseValidator.Clean(response)
								if (responseValidator?.Check(temp) === false)
									throw new ValidationError(
										'response',
										responseValidator,
										response
									)

								response = temp
							} catch (error) {
								if (error instanceof ValidationError)
									throw error

								throw new ValidationError(
									'response',
									responseValidator,
									response
								)
							}
						} else
							throw new ValidationError(
								'response',
								responseValidator,
								response
							)
					}

					if (responseValidator?.Encode)
						context.response = response =
							responseValidator.Encode(response)

					if (responseValidator?.Clean)
						try {
							context.response = response =
								responseValidator.Clean(response)
						} catch {}

					if (hooks.mapResponse?.length)
						response = await runMapResponse(
							hooks.mapResponse,
							context,
							response
						)

					const result = mapEarlyResponse(response, context.set)
					// @ts-expect-error
					if (result !== undefined) return (context.response = result)
				}
			}

			{
				const isCustomStatuResponse =
					response instanceof ElysiaCustomStatusResponse

				const status = isCustomStatuResponse
					? response.code
					: set.status
						? typeof set.status === 'string'
							? StatusMap[set.status]
							: set.status
						: 200

				if (isCustomStatuResponse) {
					set.status = status
					response = response.response
				}

				const responseValidator = pickResponseValidator(
					validator?.createResponse?.(),
					status,
					response
				)

				if (responseValidator?.provider === 'standard')
					response = await validateStandardSchema(
						'response',
						responseValidator,
						response
					)
				else if (responseValidator?.Check(response) === false) {
					if (responseValidator?.Clean) {
						try {
							const temp = responseValidator.Clean(response)
							if (responseValidator?.Check(temp) === false)
								throw new ValidationError(
									'response',
									responseValidator,
									response
								)

							response = temp
						} catch (error) {
							if (error instanceof ValidationError) throw error

							throw new ValidationError(
								'response',
								responseValidator,
								response
							)
						}
					} else
						throw new ValidationError(
							'response',
							responseValidator,
							response
						)
				}

				if (responseValidator?.Encode)
					response = responseValidator.Encode(response)

				if (responseValidator?.Clean)
					try {
						response = responseValidator.Clean(response)
					} catch {}
			}

			if (context.set.cookie && cookieMeta?.sign) {
				const secret = !cookieMeta.secrets
					? undefined
					: typeof cookieMeta.secrets === 'string'
						? cookieMeta.secrets
						: cookieMeta.secrets[0]

				if (cookieMeta.sign === true) {
					if (secret)
						for (const [key, cookie] of Object.entries(
							context.set.cookie
						))
							context.set.cookie[key].value = await signCookie(
								cookie.value as any,
								secret
							)
				} else {
					const properties = getSchemaProperties(
						validator?.cookie?.schema
					)

					if (secret)
						for (const name of cookieMeta.sign) {
							if (!properties || !(name in properties)) continue

							if (context.set.cookie[name]?.value) {
								context.set.cookie[name].value =
									await signCookie(
										context.set.cookie[name].value as any,
										secret
									)
							}
						}
				}
			}

			if (hooks.mapResponse?.length)
				response = await runMapResponse(
					hooks.mapResponse,
					context,
					response
				)

			// @ts-expect-error
			return mapResponse((context.response = response), context.set)
		} catch (error) {
			const reportedError =
				error instanceof TransformDecodeError && error.error
					? error.error
					: error

			// ? Since error is reconciled in mergeResponseWithHeaders, this is not needed (if I'm not drunk)
			// if ((reportedError as ElysiaErrors).status)
			// 	set.status = (reportedError as ElysiaErrors).status

			// what the handler returned is not the response of its error
			context.response = undefined

			// @ts-expect-error private
			return app.handleError(context, reportedError)
		} finally {
			const afterResponses = hooks!
				? hooks.afterResponse
				: app.event.afterResponse

			if (afterResponses) {
				if (hasSetImmediate)
					setImmediate(async () => {
						for (const afterResponse of afterResponses)
							await afterResponse.fn(context as any)
					})
				else
					Promise.resolve().then(async () => {
						for (const afterResponse of afterResponses)
							await afterResponse.fn(context as any)
					})
			}
		}
	}
}

export const createDynamicErrorHandler = (app: AnyElysia) => {
	const { mapResponse } = app['~adapter'].handler

	return async (
		context: Context & {
			response: unknown
		},
		error: ElysiaErrors
	) => {
		const errorContext = Object.assign(context, { error, code: error.code })
		errorContext.set = context.set

		if (
			// @ts-expect-error
			typeof error?.toResponse === 'function' &&
			!(error instanceof ValidationError) &&
			!(error instanceof TransformDecodeError)
		) {
			try {
				// @ts-expect-error
				let raw = error.toResponse()
				if (typeof raw?.then === 'function') raw = await raw
				if (raw instanceof Response) context.set.status = raw.status
				context.response = raw
			} catch (toResponseError) {
				// If toResponse() throws, fall through to normal error handling
				// Don't set context.response so onError hooks will run
			}
		}

		if (!context.response && app.event.error)
			for (let i = 0; i < app.event.error.length; i++) {
				const hook = app.event.error[i]
				let response = hook.fn(errorContext as any)
				if (response instanceof Promise) response = await response
				if (response !== undefined && response !== null)
					return (context.response = mapResponse(
						response,
						context.set
					))
			}

		if (context.response) {
			if (app.event.mapResponse)
				for (let i = 0; i < app.event.mapResponse.length; i++) {
					const hook = app.event.mapResponse[i]
					let response = hook.fn(errorContext as any)
					if (response instanceof Promise) response = await response
					if (response !== undefined && response !== null)
						context.response = response
				}

			return mapResponse(context.response, context.set)
		}

		context.set.status = error.status ?? 500
		return mapResponse(
			typeof error.cause === 'string' ? error.cause : error.message,
			context.set
		)
	}
}
