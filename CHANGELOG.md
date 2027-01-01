# DayDream

https://elysiajs.com/blog/elysia-20.html

Feature:

- tree-shake typebox
- support static TypeBox wiring for Bun builds with `aot()`
- support different param prefixes in a dynamic path
- validator pre-computes default snapshot at construction for safe schema
- use RFC 9457 by default with `problem` function
- `t.Cookie(schema, opts)` field-form, wrap individual properties of `t.Object` for per-field cookie attributes/secrets, replacing the need for top-level `sign: ['name']` arrays
- programmatic `defer` API
- export `isPlainObject` from `elysia/utils`
- on Bun, signed-cookie verification uses the native constant-time `crypto.timingSafeEqual` instead of loading `node:crypto`
- a hook function's own `~inference` property (`{ route: true }`, missing fields false; `url: false` also states it doesn't read `path`, `request: true` that it reads `request`) replaces reading its source, so a plugin's global hook that keeps the context whole no longer makes every route parse headers, query, cookies and body
- `.wrap()` passes the app that serves as a second argument, so a wrap a plugin registered knows which app it runs on

Breaking Change:

- see the migration guide: https://github.com/elysiajs/elysia/pull/1873#issuecomment-4734573873
- swap route hook and handler parameter position
- remove soft-deprecated APIs
- websocket/trace/autohead is now opt-in
- WebSocket: route context is read from `ws` itself (`ws.query`, `ws.params`, `ws.headers`, derived and decorated values), 1.x `ws.data.query` is `undefined` ([#2017](https://github.com/elysiajs/elysia/issues/2017))
- change several internal exports
- `getSchemaValidator` renamed to `Validator.create`
- `NotFoundError` renamed to `NotFound`
- `config.encodeSchema` is always enabled. Can't support both in a type-safe manner.
- `derive` now run in `beforeHandle`. `resolve` is removed
- a hook, guard or macro that still carries a 1.x `resolve` function now throws at registration (a function-form macro: when its route compiles) instead of being ignored, since an auth gate written as `resolve` would otherwise stop guarding its routes. A macro of your own named `resolve` keeps working unless it takes a function as its option and is defined after its first use
- `.onError(Error, fn)` registers a per-class handler, replacing the 1.x `.error({ CODE: Class })` dictionary; `.onError(fn)` registers the general error handler
- pass the hook scope as a literal first argument instead of `{ as: 'global' }`; the 1.x `{ as }` object is deprecated but still accepted by the hook methods, with a one-time warning
- rename `scoped` scope to `plugin`
- remove `.on` due to unsound type safety
- remove deprecated `set.redirect`, use `redirect()` instead
- remove deprecated `response`, use `responseValue`
- remove deprecated `contentType` 2nd parameter of `parse` and `.parser()` handlers, use `context.contentType`
- remove the `{ as: 'append' | 'override' }` object form of `.decorate()` / `.state()`, use the literal instead
- `t.Transform` renamed to `t.Codec` (TypeBox 1.0 alignment)
- removed `t.Recursive`, `t.Not`, `t.RegExp` (TypeBox 1.0 alignment), use `t.Ref`/self-reference for recursion and `t.String({ pattern })` for regex constraints
- `t.NoValidate` semantics now skips `Check` only, `Default`/`Convert`/`Decode`/`Encode` still run.
- Cookie `sign` without matching `secrets` now fails when the route compiles: `.compile()` throws, `listen()` with `precompile` logs it and does not start, otherwise the first request is a `500`
- deprecated passing Elysia instance to `.mount`, use `.use` instead
- remove v1 instance methods `.env()`, `.affix()`/`.prefix()`/`.suffix()` and the `.store`/`.decorator`/`.config` instance getters.
- `.guard()` and `.group()` form now defaults to the 'override' channel instead of 'standalone'
- rename `schema: standalone` to `schema: 'merge'`
- wrap API v2
- remove `.macro(fn)`; a functional macro must be named via the object form `.macro({ name: fn })`
- remove `.macro(name, definition)`, use `.macro({ [name]: definition })`
- recommended minimum TypeScript version is 5.7
- `ElysiaError.problemType` / `problemTitle` removed in favour of `code` plus a `type` accessor
- `ElysiaStatus.code` renamed to `.status`
- remove package subpaths `elysia/type-system` (import from `elysia`), `elysia/type-system/utils`, `elysia/universal/env` (`env` is in `elysia` and `elysia/universal`), `elysia/universal/server` (types are in `elysia/universal`), `elysia/adapter/web-standard/handler`, `elysia/cookies` and `elysia/parse-query`; importing them throws `ERR_PACKAGE_PATH_NOT_EXPORTED`
- no longer importable: `hasTypes`, `hasProperty`, `hasReadableEnv`, `ServerOptions`, `mapResponse`, `mapCompactResponse`, `errorToResponse`, `serializeCookie`, `signCookie`, `unsignCookie`, the `Cookie` class value (`elysia` exports it as a type), `parseQuery`, `parseQueryFromURL` and the helpers of `sucrose` (`separateFunction`, `bracketPairRange`, `findAlias`, … were removed outright; trace-phase inference now uses the token-based inference)
- remove `name`, `runtime`, `isWebStandard` and `websocket` from `ElysiaAdapterOptions` (never read); a custom adapter passing them as an object literal must drop them
- remove the literal-scope overloads of `.onParse()`, `.onTransform()`, `.mapResponse()`, `.onAfterResponse()` and `.trace()`; the generic scope overload covers them with the same inferred types
- AOT plugin `transform` hook and the rspack loader are now synchronous
- AOT: `compileToSource` / `captureArtifacts` drop the `register` option and always emit the self-registering manifest (the `export const validators` / `handlers` / `groups` / `groupOf` / default-export form is gone)
- AOT: remove `CompiledProgramRegistration.bf` and the `Compiled.reconstruct` getter (the setter stays)
- AOT manifest format is now 16: an artifact built before this change is rejected at startup with `[elysia-aot] Mismatch fingerprint`, which now names the version and format of both sides; rebuild it
- Bun: `listen()` and `config.serve` only take the options `@types/bun` types and throw on any other, so an option new in Bun needs an Elysia update. The untyped ones Bun also reads no longer pass: move `cert`, `key` and other TLS options into `tls`, use `hostname` for `host` and `routes` for `static`
- remove `ElysiaConfig.handler` (`handler.standardHostname` was ignored; the path is taken from the request URL)
- `.mount()` no longer takes a `{ detail }` argument; a mounted route is always `detail: { hide: true }`
- remove the `NonResolvableMacroKey` type
- remove `fallbackRequestId` from `elysia/utils`; `requestId` is `Bun.randomUUIDv7` on Bun and `crypto.randomUUID` elsewhere
- `WSCapability.accumulateOptions(target, routeOptions)` drops its unused `path` parameter
- `WSResponseValidator` (`elysia/ws/types`) is now a `Map<number, WSValidatorLike>` keyed by numeric status instead of an object indexed by status
- `elysia/trace`: `TraceStream.id` is now typed `string`, matching the runtime request id (UUID); it was never a number in v2
- `app.handler()` drops its unused 4th `precomputedStatic` parameter and its `aliases` parameter: `handler(index, immediate?, route?, table?)`; remove the `StaticMapAliases` type from `elysia/types`
- remove the `ElysiaFile#length` getter (never read); read `value.size` on Bun (`value` is the `BunFile`) or `(await stats).size` elsewhere
- remove `pushField` from `elysia/utils`
- adapter `parse.default(context, contentType)` drops its 3rd `normalized` parameter: `contentType` must already be normalized (the framework always passes it normalized), `WebStandardAdapter.parse.default` no longer normalizes it
- remove the phantom `'~Scope'` type member from `Elysia`
- remove the protected `Cookie#setCookie` setter (the getter stays)
- AOT: an entry whose default export is not an Elysia 2 app now throws instead of emitting an empty manifest with `strip: false`
- remove the `introspect` config option: nothing read the route descriptors it kept, and it disabled the bare-route fast path. The macro `introspect` hook is unchanged
- `tee(source)` from `elysia/adapter/utils` no longer fans a source out to `n` value branches: it returns one value iterator and one completion iterator that yields nothing and settles when the source ends; the 2nd `branches` argument is ignored
- AOT: `routeShapeFrom` must resolve to the same copy of elysia as `registerFrom`; the generated manifest now throws at load when `elysia` and `elysia/route-shape` are different copies (duplicate install, a `paths` alias for bare `elysia` only) instead of answering `500` on every frozen route
- `t.File({ type })` / `t.Files({ type })` no longer load `file-type` on their own: call `setFileTypeDetector(fileTypeFromBlob)` once at startup, otherwise every typed upload is a `422`

Behavior Change:

- WebSocket: `ws.close()` on a route with a synchronous `close` hook closes immediately, as on a route without one: a frame sent or returned after it is dropped (it was still delivered). An async `close` hook still delays the close until it settles
- `t.Date` reports every constraint a value breaks, not only the first, and `params.index` in its errors is that constraint's position
- a guard's `detail` merges down to what it covers instead of being replaced: an inner guard and the route keep what the outer guard declares, the closer one wins a key both set (a list included: a route's `security: []` clears a guard's), and `tags` add up (`['Admin']` on a guard and `['Report']` on a route give `['Admin', 'Report']`). A named plugin's `detail` applies once however many layers use it
- a hook that keeps the context in an outer variable (`kept = ctx`) or on an object (`frame.ctx = ctx`) builds every context field, as one that passes it to a function does (an outer variable read as using none of it); a property named like the context parameter (`frame.ctx`) no longer counts as using the context
- a macro applied by a `.guard()` reaches each route: its `handler` wraps a route that has its own hook, flat guards stack, and its `introspect` runs per route on the merged hooks instead of once on the guard's hooks (twice on a WebSocket route). A named plugin used at two layers still installs each once
- a generator's chunks are cleaned by the route's `response` schema for the status they are sent with: fields the schema leaves out no longer reach the client, `status()` around a generator no longer fails with a 500, and `sse()` keeps its framing. A chunk is not validated: a string, bytes, a Blob, a Date or a Map goes out as it came, and Clean throwing errors the stream instead of sending the chunk. A `ReadableStream` and a generator inside a `Response` are unchanged
- a generator chunk that `JSON.stringify` cannot serialize (an object with a cycle, a `BigInt` inside it or a throwing `toJSON`) errors the stream, like a returned object fails with a 500, instead of sending `[object Object]` or its `toString()`
- AOT: a route whose runtime hooks, schemas, cookie signing or app config differ from the build now compiles at runtime and warns once (`[elysia-aot] GET /x differs from the AOT build, compiled at runtime`); with the handler JIT stripped it fails instead (a `500` on first request, or at boot under `precompile` / `.compile()`). A route whose schema cannot be compared (a custom prototype, a symbol key, a cycle) is never replayed. A conditional hook must change the hook list (`isProd ? [auth] : []`), never swap one function for another at the same position, and the runtime bundle must keep native `async` functions
- a cookie schema whose signing config can't be resolved unambiguously now throws at compile: a `$ref` signing can't follow (JSON pointer, anchor, URL, unknown name, `$dynamicRef`, `$recursiveRef`), or same-named definitions that disagree on anything but `sign`
- the 1.x `(path, handler, hook)` argument order now throws at registration instead of serving the hook object as the response, including a hook that only enables macros (`{ auth: true }`)
- `.macro(name, definition)` and `.macro(fn)` now throw at registration instead of silently registering nothing
- writing `set.redirect` now throws in development — production is unchanged, so a 1.x auth-redirect guard still serves the body it was protecting; `set.redirect` is typed as a `@deprecated` `never`, so assigning a URL is a type error that points at `redirect(url)`
- a non-schema value in a `body` / `query` / `params` / `headers` / `cookie` / `response` slot now throws at registration instead of failing per request
- a `response` status map keyed `default` now throws at registration: it was never validated, dropped every response from the OpenAPI output, and failed valid responses once merged with another map. Declare each status instead
- a response schema violation now answers `500` `internal-server-error` in both development and production — v1 answered `422`, blaming the client for a server-side mistake
- `app.routes` is frozen, and a sealed app no longer re-caches it under `NODE_ENV=production` (two reads return equal but distinct arrays)
- `HTTPError.typeBase` now applies to the router-miss `404` and the generic `500`, and every problem document carries `code`, validation included (`code: 'validation'`, also on the `ValidationError` instance); on a `ValidationError`, `type` is still the validated slot (`body`, `query`, …). A custom schema `error` replaces the whole body, so it carries no `code`
- `afterResponse` now fires exactly once, and after `error`, when a generator throws before its first yield
- a throwing `afterResponse` / `defer` on the JIT lane and a rejected async `trace` callback are now reported with `console.error` instead of being swallowed
- `stop(true)` no longer waits on an async plugin that never settles
- `app.fetch` now holds a request until pending async plugins settle, so fetch-only deployments (Workers, Vercel, `export default { fetch: app.fetch }`) no longer 404 a plugin's routes on a cold start (1.x did); a function captured before settling forwards to the settled handler. `app.handle` still dispatches to the partial app while a plugin is pending, so a plugin can call it on its own app during setup
- `app.fetch` answers `500` to every request once an async plugin has rejected (or thrown while being applied), the same fail-closed outcome as `listen()`: the failed plugin may have been the one that guards the routes. `app.handle` still dispatches to what was registered
- `.as()` now throws on a scope other than `'plugin'` / `'global'`: a 1.x `.as('scoped')`, an `.as('local')` or a typo silently lifted every hook into the parent
- a `.guard()` / `.group()` `schema` other than `'merge'` / `'override'` now throws at registration: a 1.x `schema: 'standalone'` silently fell back to `override`, dropping the guard's own validation on routes with a schema
- the error thrown when registering on a sealed app names the method that was called (`.get()`, `.onBeforeHandle()`) and what sealed it (first request, `listen` or `compile`)
- `context.path` is now readonly in types, and what a request hook assigns to it is dropped before routing: handlers and `.mount()` get the path of the URL, 1.x gave them the assigned one. To serve another route, pass a new `Request` in `.wrap()`
- Validation error `payload.expected` values are shared and deeply frozen
- Schemas are cloned on first registration and reused by identity
- Signed-cookie verification now defaults to `verify: 'lazy'`
- Values returned early from `onRequest()` hooks now pass through `mapResponse` before they are sent.
- [Type] instance-level `.onParse()` and `.onTransform()` no longer inherit ANY guard input schema — its context is typed as raw, pre-validation values (path params from the instance prefix are kept)
- `ws.body` is always set on the message lane; it was skipped when a heuristic guessed the handler never read it, which missed indirect reads
- a compiled TypeBox validator passed as a schema now throws a descriptive error at registration instead of a warning followed by the generic unsupported-schema error
- `t.ArrayBuffer` / `t.Uint8Array` report a wrong-type value once instead of twice in the validation `errors`
- derive keyed merge requires the object literal to be the whole returned expression; `({ a: 1 }).a` no longer merges `a: undefined`
- trace-phase inference: a trace handler with no (or a defaulted) parameter subscribes to every phase; an unparenthesised `p =>` handler gets a precise phase set
- remove the Bun mixed-case `multipart/form-data` content-type workaround; Bun 1.4+ and Node parse it natively
- on an app with no `request` or `trace` hook, a throw while building the default 404 (e.g. an invalid `.headers()` value) or from a throwing `request.method` / `request.headers` getter now becomes a handled `500` (or reaches the `error` hook) instead of rejecting `handle()` / throwing from `fetch`
- a non-native thenable returned by a WebSocket upgrade handler is now awaited, and its rejection goes to the `error` hook
- `file()` with a path that has no extension (e.g. `file('js')`) no longer gets a `content-type` guessed from its name (Bun sends `application/octet-stream`)
- a `file()` / `Blob` response now throws, like every other response path, when `set.headers` holds an enumerable Symbol key
- off Bun, importing Elysia now requires a global `crypto.randomUUID` (no timestamp-id fallback)
- `afterHandle` will skip the rest when short-circuit
- `Error.summary` now uses the default TypeBox message
- `Error.summary` now support for Standard Schema
- Validator runs `Convert` and reorders to `Convert -> Check -> DecodeUnsafe` for codec schemas
- `streamResponse` (adapter utils) now yields raw body chunks
- a bodyless `GET`/`HEAD` route no longer runs `parse` lifecycle hooks
- the default validation (422) response now scopes the echoed `found` value: a request body whose JSON exceeds 8KB is no longer reflected back in full
- only register static content to Bun.serve.routes
- Bun native static-route dispatch is no longer disabled by the presence of an `error` hook
- `mapResponse` hook or a request schema now correctly fall through to the JS path instead of being served natively unmapped/unvalidated in Bun.serve.routes
- unhandled errors no longer leak their `message` to the client when `NODE_ENV=production`
- thrown/returned generic `Error` or any `ElysiaError` with status >= 500 without explicit `response`, now responds with `Internal Server Error` instead of the raw error message for security reason
- the JSON error response produced by the response mapper for a returned/mapped `Error` no longer includes the `cause` field, and its `message` is replaced with `Internal Server Error` when `NODE_ENV=production`. Non-production output is unchanged (`{ name, message, cause }`)
- `file()` responses resolve their `content-type` from the file extension, case-insensitively
- synchronous Standard Schema validators no longer force async route emission
- Bun native static-route `Response` objects are no longer retained on the base Elysia instance during router build
- `.decorate()` values are not disposed on `stop()`, the app does not own values it was handed; release them with `.onStop()`
- a `.group()` / `.guard()` callback keeps its hooks, schemas and `derive` to the routes it produces: a `plugin` or `global` hook registered or `.use()`d inside no longer reaches the parent's later routes or sibling callbacks; only `request` hooks run app-wide. This matches 1.x, except that 1.x also let a callback's `mapResponse` reach the parent
- a named plugin `.use()`d inside a `.group()` / `.guard()` callback is installed again by a later `.use()` outside it (its routes at that path, its hooks on later routes), as in 1.x; `app.has(plugin)` is `false` for a plugin used only inside a callback. Unlike 1.x, a named plugin's `request` hook runs once per app however many callbacks and `.use()` calls bring it (1.x added it again for each callback)
- a named plugin's identity is its `name` plus its serialized `seed`: a falsy `seed` (`0`, `''`, `false`, `null`) is a seed, `{ name: 'a_1' }` is not `{ name: 'a', seed: 1 }`, and `seed: '1'` is not `seed: 1`. This matches 1.x except for `seed: ''`, which 1.x treated as no seed
- named plugin identity is computed differently from earlier 2.0 builds: an app that mixes Elysia copies from before and after this change can install a shared named plugin twice; dedupe dependencies to one Elysia copy (or rebuild the ones that bundle their own)
- a hook function registered more than once runs each time, as in 1.x: two macros (or a macro and the route) returning one function, or one `error` hook registered twice in a `.group()` / `.guard()` callback. Unlike 1.x, a callback `error` hook the route already has (registered before it) runs once, not again for the callback
- `.wrap()` is deduplicated per plugin, as in 1.x: one wrap function registered by two named plugins wraps twice, while one plugin, or one unnamed plugin's wrap, reached through several `.use()` paths wraps once. Wraps are compared by function, where 1.x compared their source text
- `.state(key, object)` on a key inherited from a plugin merges into that shared object, so the plugin and its other consumers see the merged keys (unchanged from 1.x: the store is shared state)
- a named plugin's hooks run once per route at the position of its outermost `.use()`, as in 1.x: a named plugin `.use()`d by both an app and one of its plugins ran its hooks twice on routes inside that plugin's `.group()` / `.guard()` callbacks, and late on its other routes. An unnamed plugin `.use()`d at two levels runs its hooks at each, as in 1.x
- a `.group()` / `.guard()` callback shares the parent's `decorate`, `state`, `model`, `headers` and `parser` tables instead of copying them: a write inside the callback reaches the parent at once and stays if the callback throws. 1.x shared `decorate`, `state` and `model` this way; sharing `headers` and `parser` too is new. Writing through a callback instance kept past its callback throws the same error as the app once the app is sealed (first request, `listen` or `compile`)
- `.onError([fn, fn])` registers its handlers; the one-argument array form was silently ignored, leaving the error unhandled. Passing the 1.x `.error({ CODE: Class })` dictionary to `.onError()` now throws at registration instead of registering nothing
- `secrets` is no longer a typed or forwarded property of `cookie.<name>`, and the cookie mutation APIs `set()`, `update()` and the `cookie` setter reject an object with a `secrets` key (a type error, and a throw at runtime) instead of sending the cookie unsigned. An updater callback now receives a copy, so a rejected update leaves the cookie unchanged. Signing comes only from the app or route cookie config
- `t.UnionEnum` no longer sets an implicit `default` of its first value: a missing required field is now a `422` instead of being filled with that value, a missing optional field stays absent, and the schema no longer carries `default` (visible in OpenAPI output). Pass `default` explicitly to keep the old behaviour
- `app.routes[i].hooks.response` and a macro `introspect` now get a copy of the route's status map (an empty `response: {}` stays the route's own), since equal maps are shared: a write no longer reaches other routes (an `introspect` write to a guard's map used to reach every route of the guard), and a write through `app.routes` no longer changes the route's validation. A `schema: 'merge'` guard's map (`hooks.schemas[i].response`) is frozen, not copied: an `introspect` writing into it now throws, failing the route's compile and `app.routes`
- a named plugin installed by a child and then `.use()`d by the parent now applies its `plugin`-scope hooks, `derive`, guard schemas and macro guards to the parent's routes; the parent's `.use()` was skipped, so a plugin's auth `beforeHandle` never ran on them (1.x enforced it)
- named plugins are deduplicated per registration: a plugin's `global` hook no longer shadows its other hooks of the same event (a `global` logger dropped a `plugin`-scope auth guard), and one function registered twice runs twice
- a parent's later routes run a named plugin's hooks in the plugin's own order, even when part of it arrived earlier through a child (a `derive` before the `global` hook that reads it)
- hooks added to a named plugin after it was installed arrive through a later `.use()` by another path; repeating `.use(p)` on the same instance still adds nothing
- same-name plugin instances match by registration order: an identically built factory instance is the same plugin, and config variants of one `name` need their own `seed`
- an empty registration (`guard({})`, `onRequest([])`) takes no part in named-plugin identity, so `onRequest([])` no longer uses up the plugin's once-per-app `request` install; `request` hooks added to an already-installed named plugin are still ignored
- a guard holding both `request` and `beforeHandle`, lifted by a group and then `.use()`d directly, keeps its `beforeHandle`
- an unnamed plugin `.use()`d twice inside a named plugin runs twice on the parent's routes too, as in 1.x
- a named plugin seen through a child only adds the `decorate`, `state`, `model`, `headers`, `parser` and macro entries the parent lacks, never overriding the parent's
- AOT: a manifest built before the named-plugin dedup change no longer matches routes whose plugin hooks changed (they compile at runtime, or fail with the JIT stripped); rebuild it
- [Type] a `headers` schema key with an uppercase letter is a type error: request header names arrive lowercased, so it never matched. There is no runtime check
- [Type] route, guard and macro `parse` / `transform` contexts are typed raw, as they run before validation: headers unvalidated, params strings, body `unknown`, query as parsed (a key with an array schema is always an array), `cookie` `undefined`, no `derive` keys
- a WebSocket upgrade throws when a `derive` / `decorate` key collides with a WebSocket member (`send`, `raw`, `subscribe`, …) instead of breaking the connection
- [Type] WebSocket: `body` is possibly `undefined` in the hooks that run at the upgrade (`transform`, `beforeHandle`, `error`), and `ws.defer` is no longer typed (a socket has none)
- [Type] WebSocket `send` / `publish` / a returned value take the `200` schema's shape (other statuses go through `status()`), `afterHandle` returns `void` (its value is dropped) and `afterResponse`'s `responseValue` is `unknown`
- the raw `query`, urlencoded and multipart `body`, cookie records and per-request `set.headers` are `EmptyObject` instances (exported from `elysia/utils`) instead of `Object.create(null)`, so V8 keeps them in fast mode. There is still no `Object.prototype` on the chain and request keys like `__proto__` stay plain data, but `Object.getPrototypeOf(x)` is now a frozen key-less object instead of `null`: `isPlainObject(x)` is `false`, and code that accepts only a `null` or `Object.prototype` prototype must also accept a key-less null-prototype one
- `ValidationError#errors` and the lazy `query` an error hook sees are shared accessors that read from their receiver, so every error stays in V8's fast mode (about 2.8 KB less per 422 on Node). Reading `errors` through a `Proxy`, an `Object.create(error)` child or a detached getter now throws; read it from the error itself
- a cookie entry clears its internal `~unsign` and `~raw` markers by setting them to `undefined` instead of deleting them, so the entry stays in V8's fast mode (about 300–450 B less per request on Node for a signed cookie read or a JSON cookie write). `Object.keys(cookie.x.cookie)` and the copy an updater receives can now list those keys with an `undefined` value
- an async generator with a synchronous `finally`, cancelled by the client before its first chunk is read, now runs `afterResponse` before the generator's `finally` (already the order for a generator that awaits between yields or has an async `finally`)
- a WebSocket route runs `transform` before validation, as an HTTP route does, on the upgrade (params, query, headers) and on each message (body): `transform` now sees the raw input and what it writes is validated. It used to run after validation and see decoded values
- a schema with a model name in place of a nested schema (`t.Object({ session: 'name' })`) validated nothing in that position: the route now fails to compile (a `500` on its first request, an error at `.compile()` or at an AOT build). Use `t.Ref('name')` inside a schema
- a `status()` yielded from a generator was sent as `200` with `{"status":403,"response":...}` as a chunk. Yielded before the first chunk it is now the response, as if returned; after a chunk, or in an `sse()` generator whose headers are sent before it runs, its body, under the schema of its status, is the last chunk and the stream ends. The generator is not resumed past it
- WebSocket: a route with `body: t.String()` receives a text frame as sent. It was parsed first, so `42` was rejected as a number and `{"a":1}` as an object. A client that sends `JSON.stringify('hi')` now gets `"hi"` with its quotes: send the string itself, as Eden does. Other bodies, a Standard Schema string included, are parsed as before
- `schema: 'merge'`: a request has to pass every bound, pattern, format and refinement of the guard's schema and of the route's. For a key both declare, one side used to win, and `minProperties` or a `t.Refine` on the object was dropped, so a guard could be bypassed (1.x too)
- `schema: 'merge'`: a response status only the guard declares is checked, a mismatch is a `500` and undeclared fields are removed. It was sent unchecked
- `schema: 'merge'`: a cookie the guard requires is required, also when the route's own cookie schema is optional
- `schema: 'merge'`: two Standard Schemas that both return a list merge it item by item instead of concatenating, so a client's list is no longer doubled
- `schema: 'merge'`: `additionalProperties: true` or `t.Any()` on one side keeps unknown keys, as 1.x did, unless the other side is closed
- `schema: 'merge'`: a schema next to `t.Any()` is checked and its defaults apply. `t.Any()` on either side turned the other one off
- `schema: 'merge'`: a guard or route schema that is a `t.Union`, `t.Intersect` or `t.Record` is merged with the other side instead of losing the keys only one of them declares, and `default` and `error` of a nested object are kept
- `schema: 'merge'`: when the guard's schema and the route's return values that can't be combined, the handler gets the one of the route. It was a `500`
- a repeated query key (`?tag=a&tag=b`) reaches a Standard Schema as an array, as in 1.x. Commas are not split for it
- `normalize: 'typebox'` and a codec under `t.NoValidate` work on a copy: they used to write into the object the handler returned
- a codec whose decode function throws answers `422` for the field it belongs to
- `context.store` is an object on an app without `.state()`, as typed and as in 1.x. It was `undefined`
- a promised value as a handler (`.get('/', Promise.resolve(x))`) is treated like an async handler: its response schema and hooks get the value, and a route with a hook gets a copy for each request. A response schema answered `500` before
- a model named `constructor`, `prototype` or `__proto__` throws when it is registered. A route that named one accepted every value
- a schema with a `$dynamicRef` or `$recursiveRef` fails when the route compiles, as what they describe can't be cleaned. Use `$ref`
- `setupTypebox({ typebox })` needs `NextStack`, `Stack` and `Resolve` in `typebox.schema`, next to `Compile` and `Build`. Pass the whole `typebox/schema` module
- `decorate(name, null)` and `state(name, null)` keep the `null`, it was dropped
- `decorate` and `state` never write into a class instance another plugin registered under the same name. A plain object still adds the keys it lacks
- inside an imported plugin, `app.modules` covers what was registered before that plugin, not after it
- a multipart field that ends in empty brackets (`tags[]`) keeps that name, as in 1.x and in a urlencoded body. Values next to `tags[0]` were lost
- a returned async or generator function is called like a plain one, instead of being sent as its source code
- a streamed response with a `content-length` of its own has no `transfer-encoding: chunked`
- `file()`: a `content-type` the handler or `.headers()` set wins over the one of the file extension, as in 1.x on Bun
- a `Range` request is answered with a slice only when the response would be a `200`. An error page or a `206` the handler built is sent as it is
- a `Response` with a body and a `204`, `205` or `304` in `set.status` is sent without the body off Bun, where it threw
- `stop()` closes WebSocket clients with code `1001`, after a client has read what is queued for it or 5 seconds have passed. They got `1006` and lost those frames
- WebSocket options given to `listen({ websocket })` apply and win over the ones of a plugin or route, as in 1.x. Event handlers given there are ignored
- WebSocket: `upgrade` may refuse with `status()`, a `Response` or an `Error`. The socket opened regardless
- WebSocket: a message, ping or pong that arrives after `ws.close()` is dropped, as in 1.x
- WebSocket: an error reply is checked with the schema of its own status, not with the one of `200`
- cookie `sameSite` and `priority` are accepted in any casing, an unknown value throws. `sameSite: 'Lax'` sent a cookie without the attribute
- a cookie schema with a signed field and no usable secret (`secrets: [null]`) throws instead of accepting unsigned values
- `t.Partial`, `t.Required`, `t.Pick`, `t.Omit`, `t.Composite`, `t.Evaluate`, `t.Interface` or `t.Mapped` over a `t.Ref` validated nothing when written on a route (`body: t.Partial(t.Ref('user'))`), inside a recursive model, or nested in each other: every value was accepted, and undeclared response fields were sent. They are validated, coerced and stripped as the same schema without the reference, and a reference to an unknown model there fails the route's compilation

Improvement:

- `t.File({ type })` / `t.Files({ type })` content-detection failures now report the offending property path (`property: '/avatar'`, `/files/0`) instead of an empty path — the validated value is identity-walked only when a detection fails
- adapter v2
- sub type validator
- shared validator cached
- shared schema reference
- Cookie schema field
- plain `t.File()` / `t.Files()` (no `type` option) no longer force the async validation path
- a route that is async only because a callback _may_ return a Promise (a response schema over `() => ({...})`, an expression-bodied `derive`, a `beforeHandle` with a `return`) is compiled sync-first on Bun: it answers synchronously and hands off to an async continuation only on a real thenable, instead of paying a Promise and a microtask per request (in-process vs the async lane: sync −39%, a real promise −12%, a rejection −2%). Other runtimes keep the plain async lane, which V8 runs faster; an AOT build follows its `target`
- generator / SSE streams enqueue synchronously, with a Promise only for a `Blob` chunk (−25% allocation, −6.5% server CPU per 10-event SSE request)
- `listen()` loads the TypeBox graph asynchronously, overlapping async plugins, once the app has used `t` (time to first response −31% for a 100-schema-route app); apps that never touch `t` still do not load TypeBox
- signed-cookie HMAC on Bun copies a keyed hasher per secret instead of re-keying per sign/verify (signed-cookie route −5%)
- a `.group()` / `.guard()` callback no longer copies the parent's `model` / `decorate` / `state` tables: 1000 callbacks over 800 models build in 3 ms instead of 43 ms and retain 1.1 MB instead of 34 MB
- a route whose handler reads `set`, and every route of an app that calls `.headers()`, retains 276 B after its first request instead of about 1 KB (its handler no longer keeps the compiler's scope alive)
- an app whose named plugins reach routes through several paths compiles faster (a 4,000-route bench: 290 ms to 190 ms)
- a route's response validators are bound per declared status when it compiles instead of kept in an object keyed by status, which JSC sizes to the largest status: −2.8 KB retained per route with a response schema, −5.4 KB with a `{ 200, 404 }` map or under a shared `{ 401, 403 }` guard, and −5 to −28 ns per request
- [Type] `.macro()` definitions infer each macro's schema from the definition record instead of five reverse-mapped channels: ~8.7k fewer instantiations per macro (repo type benchmark −13%)
- an `.onError()` hook no longer disqualifies static-literal `GET` routes from Bun native static promotion: those routes are now promoted even when a global or route-local `.onError()` hook exists, because no user code runs on a promoted route and the hook can therefore never fire for it. `afterResponse`, `mapResponse`, `parse`, `transform`, schemas, `trace` and every other hook still keep the route on the JS lane. Since Bun's native static table now serves more routes, be aware that a promoted route answers `HEAD` (200) and conditional `GET` (`If-None-Match` matching Bun's `etag` -> 304) natively, without reaching the JS lane or your `.onError()` hook (see Known issue)
- a route's `response` status map is kept frozen, and routes declaring equal maps (same statuses and schemas) share one container while it stays in the bounded snapshot cache, instead of a writable copy per route that JSC sized to the largest status: a route with `{ 200: t.String(), 404: t.String() }` retains 447 B instead of 5.8 KB, and about 5 KB less when every route's map differs
- `elysia/trace`: a child span makes its `end` / `error` promises on first read, as a phase already did, and process objects are built without spreading: about 20% less time and 15% less allocation per request with every phase subscribed (Bun)
- `afterResponse` and `defer` make no Promise until a hook returns one: about 85 ns and 280–400 B less per request (Bun)
- a generator / ReadableStream response makes its pull callbacks once per stream instead of per chunk, and a tee'd stream (afterResponse, trace) trims its buffer in place: about 120–180 B less per chunk, 500 B with afterResponse (Bun and Node)
- a WebSocket message no longer allocates a closure scope for promise branches it doesn't take (about 48 B less per message)
- an app with `onRequest()` hooks runs one request lane that turns async only when a hook returns a thenable, instead of a separate async lane for any hook that _may_ return a Promise: a hook that returns a value early or has an expression body answers synchronously from `fetch` (early return 228 ns to 166 ns on Bun), and an async hook allocates about 80 B less per request
- a bundle without the AOT plugin no longer carries the AOT replay code (frozen validator builder, handler param resolvers): about 7 KB less minified for a hello world, and the CommonJS entry loads 9 fewer modules (about 18 KB minified)
- a generator / ReadableStream response with `afterResponse` or `trace` streams 18–25% faster (Bun and Node): the completion side no longer buffers values
- a static route's trailing-slash and percent-encoded spellings are no longer rewritten in the static map on first request (about 0.8 KB less minified)
- AOT: string formats, unions, closed objects, `t.Refine`, `t.Record`, `t.File` / `t.Files` (with a `type` too) and a custom `error` no longer keep TypeBox in the bundle: about 340 KB (475 KB with a format) down to 135-180 KB minified. In such an app `error.all` and the 422 `errors` list only the first failure, with a shorter message, and `TypeSystem.Locale.Set` does not translate it. `t.Form`, `t.ArrayString` in a query, a query or params `t.Record` of numbers or booleans, a schema merged from a guard, and `normalize: false` / `'typebox'` still ship TypeBox
- AOT: a string format is looked up when the validator is built: an app that never registers it answers `500` instead of accepting any string
- importing `setFileTypeDetector` or `fileType` no longer brings TypeBox into an AOT bundle (about 80 KB less minified)
- Bun: `listen()` registers function routes in `Bun.serve` `routes`, as 1.x did, so Bun's router matches them and the JavaScript router is skipped. Some keep the JavaScript router and answer the same: a route whose handler or hooks, error hooks aside, read `path`, use `defer`, pass the whole context on, or read `request` when the route has an `afterResponse` hook; `*` and optional params; a partial param (`/v-:id`), and with it every `:param` route of the app if its method has others; `.all()`, custom methods and paths beyond plain ASCII; an app whose adapter has its own `parse`; a param value that decodes to more than plain URL characters; a WebSocket upgrade; an app with `onRequest`, `trace` or `wrap`, with its own `routes` in `listen()`, or with more than 64 children under one path. `app.server.reload({ fetch })` no longer replaces these routes, pass `routes: {}` with it. `systemRouter: false` turns it off, `nativeStaticResponse: false` does so for static responses too. On these routes `request.url` is empty when first read after the response, eg. in a timer or a promise nobody awaits
- Bun: an `aot()` app built with `bun compile --trim --disallow-code-generation-from-strings` leaves out Bun's bundler and interpreter: about 54 MB to 37 MB
- a route without a hook, schema or cookie that reads `query`, `headers` or a default-parsed `body` runs prewritten code instead of `new Function`

Bug fix:

- `t.Files({ type, maxItems })` in a closed object counted each file twice when an unknown field had to be stripped, so an upload within the limit was a 422
- `null` sent to `t.File` / `t.Files` with `minSize` / `maxSize`, or to a size-limited `t.Uint8Array` / `t.ArrayBuffer`, was a `500` instead of a `422`. A non-file sent to `t.File({ type })` lost the `property` in its error, and was a `500` when an `onError` hook read the error
- a repeated query array key only split commas in its first value: `?ids=1&ids=2,3` gave `['1', '2,3']`, a 422 for a numeric array, instead of `['1', '2', '3']`
- `normalize: false` with a Standard Schema merged into a TypeBox slot: a union lost the keys of its later members, an unknown key next to a codec (`t.Date`, a coerced number) was accepted instead of `422`, and `headers` / `cookie` rejected every request carrying one the schema doesn't declare. Each now behaves as without the Standard Schema
- a schema used both as a body union's member and inside another member (`t.Union([t.Object({ n }), n])`) was not coerced at the root
- an `Error` with a `status` and an object or `Response` `.response` (an HTTP client's failure, such as axios or a fetch wrapper) served that `.response` as the body: the upstream body, upstream headers and set-cookie, and the outgoing `Authorization` header reached the client, on HTTP and WebSocket, in development and on a production 4xx. It now answers with its status and message as documented (masked on a production 5xx); a string `.response` is still served
- an `Error` that is not this copy's `HTTPError` but has a `status`, a string `type` and a `headers` object (an HTTP client's failure, such as openai v4's `APIError`, whose `headers` are the upstream response's) merged those headers into the response: the upstream set-cookie reached the client, and its `content-encoding` / `content-length` described the upstream body, so a decoding client could not read the 401 / 429, in development and on a production 4xx, and every other upstream header (`access-control-*`, `cache-control`, `vary`, `www-authenticate`, `retry-after`, vendor headers) rode along. Only an error extending this copy's `HTTPError` now has its `headers` served; an error that only implements the contract (`class X extends Error implements HTTPError`) or one extending the `HTTPError` of another loaded copy of Elysia (a duplicate install, a bundled plugin) serves its status and body without them
- the first object-form `.decorate()` / `.state()` call kept own `__proto__`, `constructor` and `prototype` keys that later calls skip: a parsed `{"__proto__": {...}}` decorator replaced the context prototype (its keys reached every context, `defer` was gone). The name form (`.decorate('__proto__', v)`, `.state('__proto__', v)`) and a `.decorate(fn)` / `.state(fn)` result, on any call, now skip them too, and building the context skips them as well
- AOT replay ran the build's frozen route when the runtime app registered different hooks or schemas: a `beforeHandle`, `derive`, `error` or `mapResponse` added at runtime (by a plugin, guard, macro or root hook) was skipped, a new or tightened validator and response redaction were not applied (HTTP and WebSocket), runtime cookie signing accepted unsigned cookies, and runtime default headers were dropped
- the instance `detail` / `tags` config (`new Elysia({ prefix: '/address', detail: { security } })`) never reached its routes: the OpenAPI plugin only read `tags` back from the route's owner, which is gone once the app seals, so a used plugin's routes lost their tags and `security`, `hide` and other `detail` fields were ignored everywhere. It now applies like a local guard registered before the instance's routes: a guard or the route itself overrides it (tags join), group routes inherit it, and `.as()` does not export it to the parent
- the `tags` option of a route, guard, group or WebSocket route was dropped: OpenAPI reads only `detail`. It now joins `detail.tags`
- cookie signing config was ignored when the cookie schema reached the route indirectly (a model name, `t.Ref`, a guard, a macro, a plugin model, `t.Intersect` / `t.Union`): forged unsigned cookies were accepted and outgoing cookies were not signed, on HTTP, WebSocket upgrades and AOT replay
- `t.Partial`, `t.Required`, `t.Pick`, `t.Omit`, `t.ReadonlyObject`, `t.Composite`, `t.Interface`, `t.Mapped` and `t.Evaluate` dropped a `t.Cookie` signing config
- cookies set before a WebSocket upgrade answers with an HTTP response (a hook return, validation or error response) are now signed like HTTP routes, and fail closed when signing fails
- a cookie the app-level `cookie` config signs left unsigned on an exit no route answers (a 404, an `onRequest` return, throw or rejection, with or without `onError` / `mapResponse` / trace): it is now signed by that config, and fails closed to a `500` when signing fails
- a cookie a signing `cookie` config covers left unsigned on a matched route whose own code never reads `cookie`: one written through `set.cookie` by an `onRequest`, `transform`, `beforeHandle`, `afterHandle`, `mapResponse`, `onError`, `derive` or macro hook, by the handler, on a static value route, a `mount()`, or a refused WebSocket upgrade. The route now carries the signer without a cookie jar, stays synchronous, and fails closed. A `sign` config with no usable secret now fails every route at compile instead of only the routes that read `cookie`
- a handler that is not an `async` function but returns a promise, and writes a signed cookie after it settles (`({ cookie: { session } }) => load().then((user) => { session.value = user.id })`), sent that cookie unsigned on Bun's default signing lane: the signer ran before the promise settled. A failed signature answered 200, and a value written before the return was sent in place of the later one. The cookie is now signed once the value settles; a settled value maps as before, with no added Promise
- the development 500 body served `error.cause` verbatim, and development is the default when `NODE_ENV` is unset: `new Error('x', { cause })` wrapping an HTTP client's error served its request config and `Authorization` header. An `Error` cause is now shown as `{ name, message }`, a string / number / boolean as is, anything else is dropped
- an attribute write on a signed cookie that was not read yet (`cookie.session.maxAge = 60`) placed the request's unverified value in `set.cookie` before checking its signature, and the error response then signed it: a forged `session=admin` came back as a validly signed cookie. The signature is now checked first, and a forged value is never placed
- `t.Cookie(t.Cookie(schema, { secrets }), options)` replaced the wrapped config instead of adding to it: re-wrapping a signed cookie schema to add an attribute dropped its `secrets` / `sign`, so forged unsigned cookies were accepted. The outer call now keeps what it leaves unset (its own keys win), and `sign` adds up
- `sign: true` with no usable top-level `secrets` (unset, or only `null` / `''` entries) next to a field with its own secret accepted every other cookie unverified on read. A cookie without its own secret is now rejected on read with `400`; writing one still throws the missing-secret error
- field-form `t.Cookie(schema, { secrets: process.env.COOKIE_SECRET })` with the variable unset (`secrets` passed as `undefined` / `null`) compiled the field unsigned with no error. The field now still asks to sign: it uses the app-level secret when there is one, and throws at compile otherwise. AOT: a build made without the option is not replayed for it
- AOT: a coerced cookie field's `t.Cookie` config, its signing `secrets` included, was written in cleartext into the manifest's coerce plan. The plan no longer carries the config; it is read from the live schema at startup. A bundle built before this change still contains the secret: rebuild it, and rotate the secret if that bundle was distributed
- the validator cache keyed a `RegExp` (and any other non-plain object) inside a schema as `{}`: two schemas differing only in a `RegExp` `pattern` shared one compiled validator, so a route could be checked against another route's pattern. A schema holding a non-plain object is now cached by identity only
- a rejected async plugin's failure was cleared by the next async `.use()` registered after it settled, so the app went back to serving without the failed plugin, which may be the one that guards the routes. The first failure now stays for the life of the instance and `app.fetch` keeps answering `500`
- a yielded object with a truthy `toSSE` key that is not a function errored the stream, and a first chunk with a truthy `sse` key switched the stream to `text/event-stream`: data carrying those keys (a database row, a parsed body) is now sent like any other object, and only an `sse()` payload is treated as SSE
- a route with a non-literal path made every Eden path type-check; it now adds nothing to the route types
- a response schema violation whose custom `error` callback throws answered `422` in development; it now answers the masked `500` like every other response violation
- return 415 when unsure about content-type
- `context.server` now receives the active Bun server for socket requests and is `null` for direct `app.handle()`
- non-Bun (Node / web-standard) adapters, a plain-string response now sets `content-type: text/plain`
- cookie values were percent-decoded twice (`parse()` already decodes), corrupting any value that decodes to something still containing `%xx` (e.g. `100%2520off` -> `100 off` instead of `100%20off`)
- `.compile()` overwrote WebSocket upgrade handlers with a generic HTTP handler, breaking upgrades after eager/AOT compilation
- `normalize: false` returned the precomputed default object by reference, so one request's handler mutation of a defaulted body/query leaked into subsequent requests
- a standalone `response` schema without a `200` entry threw `'~kind' in undefined`
- dynamic (parameterized) routes did not match a trailing slash under the default `strictPath: false`
- Bun HTML import handlers (`app.get('/', index)` with `import index from './index.html'`) were serialized as `{}`; they are now promoted to Bun's native routes even when a `request`/`trace` hook or `nativeStaticResponse: false` blocks static Response promotion. `:param` and `*` bundle paths (SPA fallback) are served natively too, with every other route of the same method (including `.all()`, `.mount()`, optional-param and percent-encoded paths) registered as a hand-off to Elysia so a bundle never shadows them and the more specific route wins; if a route cannot be expressed in Bun's router (e.g. `/time/12:30`), dynamic bundles are not served natively and a development warning names it; a bundle the JS lane cannot serve (`app.handle()`, optional `:param?` path) answers a descriptive `500` instead of `200 {}`, and `bun build` output (a plain `{ index, files }` manifest) is recognised as a bundle
- Bun HTML import routes lost HMR: Bun starts its HTML dev server only for bundle routes present at `Bun.serve()` creation, and `listen()` installed every route through `server.reload()`; bundle routes are now passed to the initial `Bun.serve()` call
- per-app `loosePath`/decoded-path caches grew without bound on attacker-controlled request paths
- an `onError` returning a `File`/`Blob` threw a `TypeError`
- response headers were dropped on non-Bun runtimes when re-streaming a returned `Response`
- a `wrap()` HOC was skipped for native static routes on Bun
- signed-cookie HMAC comparison fell back to a non-constant-time `===` off Bun (timing side channel)
- cookie secret rotation with a `null` ("allow unsigned") entry threw `Secret key must be provided` for any value containing a dot
- `application/xml` was parsed as `x-www-form-urlencoded`
- Sucrose: handlers using optional chaining on the context (`ctx?.query`) did not infer the field
- an unguarded `JSON.parse` in query array parsing turned malformed input into a request-controlled 500
- Bun native static routes were never installed when every static response was synchronous
- error-path `mapResponse` codegen assigned an undeclared `tmp`, leaking the mapped response onto `globalThis`
- schema-less body routes now treat `Transfer-Encoding` as body-present before touching `request.body`, preserving the fast framing-header path for chunked/proxy-framed requests without `Content-Length`
- signed cookies were sent unsigned from a route with an `afterResponse` hook, a `defer()` call or a context passed to a helper, and from error responses of routes without an `.onError()` hook, so the next request rejected them with `400`; every response now signs them exactly once
- a signed cookie written by an app-level `.onError()` hook registered after the route, or by a root `mapResponse` on the error response of a route without its own `.onError()` hook (e.g. a sliding-session refresh), was sent unsigned and rejected on the next request; it is now signed after every hook ran, and those hooks read the plain value instead of the signed one
- when signing a cookie failed (e.g. a rejected WebCrypto `sign()`), the cookie was sent unsigned on every lane, including the success path; a cookie meant to be signed is now dropped from that response instead
- `verify: 'lazy'` (the default) now holds on AOT builds and WebCrypto runtimes (and WebSocket upgrades there): they rejected an invalid signed cookie with `400` at request entry even when nothing read it, where the Bun JIT only rejects on first read
- a returned stream or generator is now stopped when the request aborts before it is sent: its own `cancel` / `finally` runs, and the request's `derive` values are disposed instead of waiting forever
- `derive` values were disposed, and `defer()` / `afterResponse` ran, before a returned `ReadableStream` was read, truncating it to an empty body; they now wait for the stream (a `bytes()` stream keeps its exact-stream contract and is not waited on)
- `sse({ data })` dropped a number or boolean `data` (`data: 0` sent an empty event)
- `sse({ event })` without `data` never fired in the browser, `EventSource` drops an event that has no data; it is now sent with an empty `data`
- a generator yielding `null` / `undefined` left the response hanging forever
- a raw `set.headers['set-cookie']` string was overwritten when the cookie jar was also written
- on Node (undici), `set.status` `204` / `205` / `304` with a returned body answered `500`; the body is now dropped as Bun does
- under `bun --hot`, the validator cache idle timer kept every previous reload's module graph alive for 60 s (~1.7 MB per reload)
- the `afterResponse` trace on a router miss (`404`) reported ~0 ms instead of the hooks' duration
- [Type] returning `status('Not Found', …)` against a response map declaring `404` was rejected
- `stop(true)` hung on an `onStart()` that never settles; it now abandons it like a pending async plugin (a failed startup still waits for every started setup before cleanup). Until the abandoned setup settles, `listen()` on the same app throws, a late `.onStop()` from it throws, and its late failure is reported with `console.error`
- a static `file()` value (or an `ElysiaFile` subclass) was served as JSON `{"path":"…"}`, disclosing its absolute server path, when the route had an `afterHandle` / `mapResponse` hook and the file was not prepared at startup (any non-Bun runtime, or a route with a `response` schema); it is now served as the file
- a static `status(code, value)` route with a string, number or boolean `value` was served as `application/octet-stream` on Bun whenever a hook wrote `set.headers` or a cookie; it now gets `text/plain;charset=utf-8` like the same value returned from a function
- a named `set.status` (`set.status = 'Created'`) skipped response validation and redaction, so the body was sent with the fields its schema removes; a handler's response is now validated by the schema of the code it is sent with, on the JIT, `.compile()` and AOT replay (a response produced by an `.onError()` hook is still not validated, as before)
- a shared resource returned by a `derive` was disposed after every request when it sat in a `decorate` / `state` object under a symbol key or a non-enumerable property (of a plain object or a class instance), was a symbol-keyed decorator, was reached first through a deeper path, or was put there after registration; the tables are now marked again when the app is sealed and the walk covers those keys. Elysia never calls a getter to decide what is shared, so a root-level resource reached only through a getter is still disposed: hold it in a data property
- a plugin's `decorate` values lost their symbol and non-enumerable keys, and their read-only / frozen state, in every app that `.use()`d the plugin; the per-app copy now keeps them (a plugin getter is still read once at `.use()`)
- decorating a `Buffer`, typed array or `DataView` walked every byte, at `.decorate()` and again on the first request (a 1 MB `Buffer`: about 0.5 s and 250 MB); views are no longer walked, so a resource stored as a property of a view is not recognized as shared
- a plain-object `decorate` value with its own `Symbol.toStringTag` lost its identity and `Symbol.dispose` each time a `.group()` / `.guard()` callback was absorbed
- a failed router build left the app marked as built, so a retry answered 404 for every route
- many `.group()` / `.guard()` callbacks that each `.use()` a plugin with many `global` hooks overflowed the stack at compile (`Maximum call stack size exceeded`); those hooks now stay inside each callback
- AOT: the stripped `flushMemory()` now makes the same `Bun.gc()` / optional `globalThis.gc?.()` call as the unstripped helper
- [#2024](https://github.com/elysiajs/elysia/issues/2024) an AOT wired build crashed at startup with `The superclass is not a constructor` (e.g. a response schema with a `t.Union` of literals)
- `sanitize` was silently dropped from a binary compiled with `--disallow-code-generation-from-strings=strict`: the AOT build refused to freeze a sanitized mirror, and the live one fell back to TypeBox Clean, which can't sanitize. Sanitized mirrors are now frozen and take the functions from the app's config, and a slot that still can't get a mirror fails the route instead of serving unsanitized input
- the AOT build renamed a schema key or string that looked like a check name (`check_0`, `check_ab`), so a valid request got a 422 or lost the key
- update `exact-mirror` to `1.2.8` (peer range `>= 1.2.8`): `sanitize` reaches the items of an array of strings, an object with absent optional keys stays out of V8 dictionary mode, and a value is checked to be an array before one is created for it
- [#2051](https://github.com/elysiajs/elysia/issues/2051) `normalize` rejected an unknown property of an object with `additionalProperties: false` (422 on body / query / headers / cookie, 500 on response) instead of stripping it as 1.x did: a rejected value is now stripped and checked once more, a valid one is untouched, and `normalize: false` still rejects. Needs `exact-mirror` newer than `1.2.7`, which no longer sizes an array copy from the `length` of a non-array
- [#2031](https://github.com/elysiajs/elysia/issues/2031) [Type] a generic macro's returned schema was typed at its constraint; a `$type` lambda's `body` / `query` / `params` / `headers` / `cookie` / `response` members now type it per call site
- [#2037](https://github.com/elysiajs/elysia/issues/2037) an error returned from `onRequest` (an `HTTPError`, an `Error`, an instance of a class the app registered with `.onError(Class, fn)`) was sent as a `500` body; it is now handled as a thrown one, as in `derive`, `beforeHandle`, `afterHandle` and the handler: its own status and headers answer, `onError` runs and a trace's `request` phase reports it
- [#1972](https://github.com/elysiajs/elysia/issues/1972) a guard's `detail` (OpenAPI tags, security, `hide`) was dropped from a route with a hook of its own
- [#2061](https://github.com/elysiajs/elysia/issues/2061) [Type] the statuses a macro can answer with (`problem()` / `status()` from its hooks) were lost from the route's response type when the route also selected a macro that returns nothing
- [#2054](https://github.com/elysiajs/elysia/issues/2054) [Type] `ws.raw` is typed in WebSocket handlers (`ws.raw.getBufferedAmount()`)
- [#1973](https://github.com/elysiajs/elysia/issues/1973) a CommonJS bundle made by Bun (`bun build --format=cjs`, `bun build --compile --bytecode`) failed to load with `Cannot use 'import.meta' outside a module`
- [#1994](https://github.com/elysiajs/elysia/issues/1994) AOT: an entry reading a bundler `define` constant as a bare identifier (`BUILD_VERSION`) failed the build with a `ReferenceError`, the entry being evaluated before the bundler replaces anything. The Bun plugin now reads `Bun.build`'s `define`, and the new `define` option gives the same constants to the other bundlers' plugins. A constant with a JSON value is a global while the entry is captured
- error hooks get `cookie` after a parse, transform, validation or cookie-signature failure (reading it crashed into a `500`); those cookies are not validated, signed ones are verified on read
- setting a cookie whose schema field is a codec (e.g. `t.Date`) sends, and signs, the encoded value, so the next request reads it back instead of failing with `422`
- a codec (`t.Date`, `t.Codec(...)`) or refinement inside a `.model()` or `t.Ref` schema was never decoded or enforced
- `t.Cyclic` lost every codec and query / params / headers coercion inside it
- `t.Codec`, `t.Refine` or `t.Unsafe` over a `t.Object` at a schema root was rejected as "not a schema"
- `t.Refine` over a coerced `t.Number` / `t.Integer` / `t.Boolean` in query, params or headers runs on the decoded value, and its message callback gets that value
- a number or boolean `t.Literal`, `t.Enum` or `t.UnionEnum` in query, params, headers or a form body failed validation, the value arriving as a string
- `t.MaybeEmpty` properties are optional, and in query, params, headers or a form body an empty value (`?m=`) for a non-string `t.MaybeEmpty` is `undefined`
- a `t.Form` body coerces its fields like a query (`n=9` for `t.Number()`, repeated keys for `t.Array(t.Number())`); it only did when the schema had a file
- a root body `t.Union` of scalars (`t.Union([t.Number(), t.Boolean()])`) and a root query `t.Union` of objects did not coerce their members
- `ws.cork(callback)` passed the raw Bun socket, so `send` inside it skipped encoding and validation; it now gets the Elysia wrapper
- a `Response` or `Blob` returned from a WebSocket handler sends its body (text, or bytes when binary) instead of `{}`
- [Type] joining a prefix ending in `/` with a path starting with `/` (`'/api/'` + `'/x'`) typed the route as `/api//x` in Eden
- [Type] `.route('GET', …)` keyed its method uppercase in Eden; it is lowercase like `.get()`
- [Type] a route under a param prefix or group was typed with an impossible `422`, and a refined `params` schema lost its `422`
- [Type] a status only known as `number` (`status(code as number, …)`) wiped the whole response map, `200` included; it is now keyed `default` (needs a matching Eden release)
- [Type] `status()` with an empty status (`204`, `304`, …) is typed `undefined` and a nullish body as the status text; a union code (`status(c ? 401 : 403, …)`) types its body at each status, a macro hook's included
- [Type] a handler returning `T | undefined` keeps `T` at `200`, and a macro `beforeHandle` / `afterHandle` returning `null` keeps it in the response type
- [Type] a route registered again at the same path and method types as the later one, which the router serves, instead of `never`
- [Type] a hook without a scope on `new Elysia({ as })` types with that default scope
- [Type] a function macro set to `false` is typed as applied, since it is still called; an object macro option only known as `boolean` (or left optional) keeps its statuses, its `derive` keys optional
- [Type] a macro `derive` that may return nothing adds its keys as optional
- [Type] an error hook's answer is typed at its status even where the route's response schema declares that status (it is not validated), for route, guard, macro and `.onError()` hooks; a route or macro `error` hook returning an `Error` is typed at the error's status, like a guard's
- [Type] routes of a `.use()`d plugin carry the parent's guard schemas and prefix params, as they are validated with them
- [Type] the `422` validation body's `expected` is typed `unknown` (the schema's example value, not a string) and its `errors` list is typed
- AOT strip mode: an app with a WebSocket route failed to bundle from the published package (`No matching export ... hasSyncHmac`), and a WebSocket hook that reads `cookie` without a cookie schema threw `cookie support was stripped` at `listen()`
- AOT strip mode: a traced app with no HTTP route (WebSocket-only, or no routes) threw `trace support was stripped`
- a WebSocket route with `response: { 200: undefined }` threw at `listen()` once TypeBox was loaded
- a static route's percent-encoded or trailing-slash alias could replace another static route registered at that exact spelling (`/caf%C3%A9/` next to `/café/`) after the first request
- a thrown error, or one an error hook returns, whose `status` is a numeric string (`'403'`) is served with that status, and one whose `status` is not an HTTP status at all (`'fail'`, `'abc'`) is a masked `500`; both used to reach the client as `200 OK` with the error message as the body
- a WebSocket upgrade answered `500` when the app had `.headers()` defaults and an upgrade hook (`beforeHandle`, `transform`, `derive`, `upgrade`) wrote to `set.headers`
- a successful WebSocket upgrade (`101`) now carries what its hooks wrote to `set.headers` and `set.cookie` (signed like an HTTP answer) and the `.headers()` defaults, as 1.x did; the `upgrade` option's headers win on a conflict
- a Standard Schema whose `validate` returns a Promise (zod / valibot async refinements) failed every WebSocket upgrade and message with a `500`; it validates as on HTTP
- handler source inference never reports a read set that omits a real read: a method with a computed name, a string holding a bracket, an escaped key, a method called as a tag or in parentheses, and a closure above the `const x = context` it reads are read correctly or as unknown
- `const` and `enum` on `t.Number`, `t.Integer`, `t.Numeric` and `t.Boolean` were ignored for a value sent as a string in `query`, `params`, `headers` and `cookie`: `?tenant=9999` passed `t.Number({ const: 1 })`
- a request without a usable `Host` (HTTP/1.0, an empty or malformed one) has a relative `request.url`, and lost the first segment of its path: `/x/admin` was routed, and seen by hooks, as `/admin`
- a stripped AOT bundle answered a bare `500` for a route that differs from the build. The reason is now logged once per route
- a request with a method Bun does not know (`PURGE`, `PROPFIND`, …) got no answer on Bun 1.4 when the app had a `/*` route
- a generator that returns before its first `yield` sent an empty `200` instead of its return value or status when `afterResponse`, `trace` or a dispose observed the stream
- `If-Range` is honoured: a resumed download could join the bytes of two versions of a file. A `416` has `content-length: 0`, and the `Range` unit is matched from the start of the header
- a response header a handler set in another casing (`Content-Type`) is no longer sent twice, joined by a comma with the one Elysia adds
- changing the default `expires` of an absent cookie (`cookie.x.expires.setTime()`) changed it for every later request
- an optional property named `constructor` next to a default was a `422` when the body left it out
- unknown fields stay out of a response or body whose schema has an array of `t.Intersect`, a `t.Intersect` of arrays, a union of intersects or more than 8 nested levels, also in a recursive model, and declared ones stay in
- a `t.Intersect` with a `t.Record` or with a schema for unknown keys keeps the keys those declare, and one of strings or lists no longer comes out as `{}` with `sanitize`
- `sanitize` no longer skips a declared string with `normalize: 'typebox'`, in an array of `t.Intersect`, from the 8th nested level on, under `additionalProperties: t.String()` or when its key matches several `patternProperties`
- a `t.Record` keyed by a pattern strips keys that don't match when its values are plain strings or numbers too
- a response union with a custom `t.Codec` in two members, or in one next to a `t.Tuple`, `t.String` or `t.Literal`, was a `500` for a valid value, also with the codec inside a `t.Nullable`
- a `t.Codec` over a list of unions, tuples or lists handed over an empty list: a `Set` of roles came out as `[]`
- an `allOf`, `oneOf`, record or map written as plain JSON Schema (`t.Unsafe`) no longer lets undeclared fields through, neither does a `t.Intersect` or `t.Record` of the same shape after it
- an object without a `type` no longer lets undeclared fields through inside a closed one
- the values of `additionalProperties: t.Object({ ... })` are cleaned before they are checked: an unknown field in a closed one refused the request
- with `normalize: 'typebox'`, a value that doesn't fit `additionalProperties: t.Object({ ... })` is a `422` or a `500` like in the default mode, it was dropped
- with `normalize: 'typebox'`, a response union dropped declared fields, or sent unknown ones under a `t.Any`, when the text a codec writes also fits an earlier member
- with `normalize: 'typebox'`, `null` in a `t.Nullable` over a custom `t.Codec` was encoded to text, and a field only `unevaluatedProperties` declares was dropped when an `allOf` member names the same key
- `normalize: false` refuses an undeclared field in a `t.Cyclic` inside `t.Omit`, `t.Pick`, `t.Partial` or `t.Composite`, and in an object without a `type`
- a `toJSON` that an object inherits or hides no longer adds undeclared fields to a response in a list, or with `normalize: 'typebox'`
- `normalize: false` refused a valid object whose schema has an `anyOf` or `oneOf` with fields of its own next to its `properties`
- a valid response for a `t.Intersect` with a codec that renames a field was a `500`, also inside a `t.Nullable`
- what a codec made of a key was replaced by the raw value when a later member of the `t.Intersect` declares that key too
- `patternProperties` next to the `properties` of a `t.Object` were stripped, now they are kept, checked and decoded
- leaving out an optional `t.Tuple` whose object has an optional field was a `500`
- a getter of a class instance was missing from a response declared as a list of `t.Intersect`
- a codec whose decode throws has that error as `error.cause` in an error hook. It is never sent to the client
- a plain JSON schema `allOf` (`t.Unsafe({ allOf: [...] })`) next to a default that is a function blocked the process on the first request
- `t.Ref` given as `additionalProperties`, `contains` or `not` is resolved, to its own model too. `contains` refused every list, the other two accepted anything
- a field declared next to an `allOf` is no longer dropped, and it is decoded even when no `allOf` member has a codec
- a field declared next to an `anyOf` is decoded and sanitized with `normalize: 'typebox'` too
- an `allOf` member that only lists `required` fields no longer lets undeclared fields through
- a codec (`t.Date`) in the second of two `t.Cyclic` that use the same name inside was not decoded when the first has none
- a schema that refers to its own definitions (`$defs`, `definitions`, `$id`, `$anchor`, in a `t.Unsafe` or next to a `t.Object`) was checked, but not cleaned, sanitized or given its defaults: a response sent every undeclared field and a body kept them
- `t.Partial`, `t.Pick`, … of a `t.Ref` keep the codecs and refinements of the model (`t.Date` was not decoded)
- `t.Refine`, `t.Codec`, `default` and `error` written on a `t.Ref` were ignored: `t.Refine(t.Ref('user'), check)` accepted every user. A bound (`t.Ref('name', { maxLength: 5 })`) applies too, and never loosens the one of the model
- a `t.Codec` over an object, a list of objects, a tuple, a record or an intersection hands over what it decodes to, a `Map` came out as an object of `undefined` fields
- next to a codec, a response value of another type was converted and sent with `normalize: 'typebox'`, `normalize: false` or a shape TypeBox cleans (`5` for a `t.String()`) and a missing key got its default, both are a `500` like any other
- a `t.Codec` over a `t.Numeric`, `t.Integer` or `t.BooleanString` decodes the number or boolean, not the string that was sent
- `sanitize` escapes the strings a `t.Codec` makes, except one its schema has as a literal or `trusted`. A class instance is copied when a string in it changes, without its `#private` fields
- a value nested in a recursive union (a model with a `t.Union` whose members hold a `t.Ref` to it) took twice the work for each level: a body of 300 bytes could block the process for a second. Members that share every key and have nothing but optional ones still do when the value is refused, give them a literal to tell them apart
- a query or params `t.Record` of `t.Number`, `t.Integer` or `t.Boolean` refused every value
- a refused WebSocket upgrade runs `afterResponse`, `defer` and the disposal of `derive` values. A socket whose `close` hook is async or throws is released
- a WebSocket feed (generator) stops when its socket closes, and one returned from `open` lets messages in from its first `yield`
- error hooks get `headers` on a `404` and when `onRequest` throws
- a hook that calls a tagged template in parentheses is read as using the whole context
- a WebSocket route has `context.route`, as on HTTP and in 1.x. A guard that refuses by `route?.startsWith('/admin')` let every upgrade through
- `defer(callback)`: an arrow function written in the call gets every field it names, any other callback gets every field but `body` and `cookie`, which are there when the route reads them. `query`, `headers`, `cookie`, `body` and `route` were missing unless the handler read them too
- `defer()` returned a number, so a hook like `.onBeforeHandle(({ defer }) => defer(log))` answered every request with `1`
- `ws.close()` with a code that is not a number throws before the `close` hook runs
- a decorator or derived method named `send`, `publish`, `subscribe`, `unsubscribe` or `close` sees every context field through `this`. A guard that relied on one could miss `path`, `headers` or `query`
- an async plugin (`.use(import('./auth'))`) that itself uses an async plugin keeps its place: the inner one landed after every plugin registered later, whose routes then ran without its guard
- a named plugin that a child used first and the parent used after it registers its routes on the parent too, instead of only below the child
- the error hook of a named plugin used in two nested groups runs once
- `mount()` below a param (`/:tenant/auth`) forwards the right sub-path. It was cut by the length of the pattern, right only for a value as long as the param's name
- on Node with the web-standard adapter, a client that leaves during a `file()` or Node stream response, a `HEAD` on it, or a cancelled range no longer leaves the file open or ends the process. `@elysiajs/node` needs a release of its own for this
- on Node with the web-standard adapter, a client that leaves during a `form()` or `FormData` response, or a `HEAD` on it, no longer ends the process. `@elysiajs/node` needs a release of its own for this
- off Bun, a stream returned with status `204`, `205` or `304` is closed. It left a file open for each request
- a guard and a route from two schema libraries: a side that returns a field as it was no longer undoes what the other made of it, such as a masked card number in a response
- `normalize: false` with `schema: 'merge'` refused every value for a `t.Record` or `t.Tuple` of objects both sides describe
- on Node, a generator that sets status `204`, `205` or `304` answers it without a body instead of a `500`
- on Node with ESM, values were cleaned, encoded and decoded by TypeBox's own functions instead of Elysia's: undeclared fields were sent, declared ones dropped and valid responses refused in shapes that were right on Bun, in a bundle too
- off Bun without an adapter of its own, `.headers()` made every JSON, number and empty answer a `500`
- AOT: a route whose recursive model has a `t.Refine` in it refused every value
- AOT: a route with a RegExp `pattern` was reported as changed since the build and answered `500` on Workers
- AOT: a route that fails to compile on its first request is logged once, instead of a bare `500`
- AOT: `Validator.create` in an app built with `aot(entry)` names the option it needs, `strip: false`
- [Type] `t.ArrayString` and `t.ObjectString` items were `any` with TypeBox 1.4.6 and later
- [Type] the published types no longer import undici from a vendored path

Chore:

- declare the minimum supported Node.js version (`engines.node`) and test it in CI
- `build()` loads the TypeBox graph once when any route carries a TypeBox schema (~100 ms at boot, flat in route count), so the first schema-bearing request no longer stalls the event loop; schema-less, Standard-Schema-only and AOT apps are unaffected
- a `listen()` boot that fails after the server bound (rejected async plugin, `onStart()` or `build()` throw) is rolled back, logged once as `[Elysia] listen() failed:` and sets `process.exitCode = 1`
- a WebSocket upgrade that arrived before `listen()` finished starting (TypeBox still importing, an async `onStart()`) answered `400`: Bun only upgrades a request on a listener that had a `websocket` config when it arrived, and `listen()` added that config at `server.reload()`. The declared options now go to the initial `Bun.serve()` call, so the socket opens with its limits, and an invalid WebSocket option throws from `listen()`. If the built options end up different (an async plugin, a macro `introspect` or a route added after `listen()` changed them), an upgrade that arrived before then gets `503`, since its socket couldn't take the new limits

Known issue:

- [#2065](https://github.com/elysiajs/elysia/issues/2065) a returned `new Response(stream)` is not observed like a bare `ReadableStream` or a generator, so `derive` dispose / `defer()` / `afterResponse` still run before its body is read: a resource the stream reads from is released under it. Return the stream itself and set headers and status through `set`. Observing a `Response` means reading its body, which on Bun takes every `Response` off the native send path (sent chunked, without a content-length)
- a stream or generator that reaches 64 chunks or 4 MiB and that a later hook replaces, or that a throwing `afterHandle` / `mapResponse` leaves behind, is never drained, so `afterResponse` / dispose for that request do not run; the hook can `return()` / `cancel()` the `responseValue` it drops
- routes served by Bun native static promotion (static-literal `GET` handlers with no hooks other than `error`) answer `HEAD` natively (200) and honour `If-None-Match` against Bun's own `etag` (304), while non-promoted routes answer `HEAD` only when `autoHead` is enabled (404 otherwise) and never send an `etag`. Accepted for 2.0; both divergences are pinned in `test/adapter/bun/native-head-policy.test.ts`
- a static-value route (`.get(path, value)`) keeps the `.headers()` app defaults over a hook: a `request`, `transform`, `derive`, `beforeHandle`, `afterHandle`, `mapResponse` or `trace` hook that overrides or deletes such a header in `set.headers` (e.g. `cache-control: no-store` on a per-user response) is ignored on that route, because the defaults are prepared into its response at startup and a prepared response's own headers outrank `set`. A hook `content-type` likewise loses to the MIME generated for a static string, number, object or array, with or without `.headers()`. Headers that `.headers()` does not declare, and every header on a function route, apply normally. Use a function handler (`.get(path, () => value)`) when a hook must change these headers
- a signed cookie schema loses its signature check when it is rebuilt inside `t.Module` with `t.Pick`, `t.Partial`, `t.Required` or `t.Omit`. Declare `sign` and `secrets` on the app, or derive the schema outside the module
- an error hook has no `cookie` on a `404` and when `onRequest` throws
- an async plugin that awaits something first and then calls `app.use(import('./gate'))` lands the gate after plugins registered later. Load the module first (`const { gate } = await import('./gate')`), then `app.use(gate)`
- `t.Ref` inside `t.ObjectString` / `t.ArrayString` is a `422` without the AOT plugin
- TypeBox looks up the nodes of a `t.Cyclic` by name, so two in one schema need different names, also from those of `.model()`. A valid value is a `422` or a `500` otherwise
- a response schema with a codec (`t.Date` too) sends `[]` or `{}` when a list, a `t.Record` or a union with an object is declared and the value is something else, instead of failing

# 1.4.34 - 19 Dec 2026
Advisory:
- GHSA-rx5h-rxx2-7x7r: preserve response validation for generator routes
- GHSA-mvxc-m8w6-9q33: harden WebSocket message parsing
- GHSA-4jj4-gv6r-5g26: enforce `const` and `enum` on coerced number and boolean

Bug fix:
- 500 on route params with default eg. `t.Number()` and `t.Boolean()` on Bun 1.5.0 (regression from 1.4.31)
- 422 in dynamic mode from generator with response schema with return as `Response`, `ReadableStream`
- decode header schema in dynamic mode, coerced and constraint now work
- match behavior form a query array given one invalid value (`?state=bogus` for `t.Array(t.UnionEnum([...]))`) with 422, instead of a plain text 422 with `aot` and 500 without
- repeated query key using comma was treated as 1 array so the constraint doesn't work
- match behavior for a query array in brackets (`?a=[1,2]`)
- a query array value that only starts with a bracket (`?a=[wip] fix`) is kept as-is

Change:
- chunks of a generator route are cleaned with the response schema: for `sse()` the schema describes the payload (`t.Object({ data })`), a schema that describes the data alone drops it
- `status()` yielded from a generator is now the response when yielded first, otherwise its body is the last chunk and the stream ends
- a WebSocket route with `body: t.String()` now receives a text frame as it was sent, without parsing

# 1.4.33 - 19 Dec 2026
Advisory:
- GHSA-g76c-h378-xrjm: preserve macro hooks listed after a disabled macro
- GHSA-3mp7-6rqv-jg8r: harden lifecycle hook compilation
- GHSA-4pv6-7qgj-c5wr: harden derive and resolve handling
- GHSA-22g6-rhp3-wj5g: preserve lifecycle hooks for inline value handlers
- GHSA-pr2v-8fm7-x6fh: preserve signed-cookie config from standalone guards
- GHSA-qwr8-8mjq-m88j: preserve named standalone guard schemas
- GHSA-ch2p-58r6-w4r7: harden generated body validation, route replacement and path handling
- GHSA-8h73-wc65-jjgj: harden route replacement for static responses
- GHSA-j474-phh8-9rfv: harden request path handling
- GHSA-r559-r4x6-qj3j: harden request path handling
- GHSA-w22m-rfv6-wf3j: harden response mapping
- GHSA-f7cg-xrw5-hf3r: harden streamed response framing
- GHSA-ff5f-6f65-crm6: harden content-type handling
- GHSA-wx9r-32fr-8p32: bound query parsing errors
- GHSA-g5mj-p6p8-5qfp: preserve response validation in dynamic mode
- GHSA-g59w-wh8w-7r7w: harden generated parser handling
- GHSA-wjhr-xfgc-3243: harden generated context creation

Bug fix:
- `mapResponse` hooks are now run in dynamic mode (`aot: false`)

Change:
- `handler.standardHostname` is deprecated and has no effect, path is always read after the URL scheme

# 1.4.31 - 5 Nov 2026
Advisory:
- GHSA-8v2r-hrw2-w54f: harden generated multipart request handling
- GHSA-wfrv-2qh2-qjg3: harden generated route compilation
- GHSA-952m-m7x7-mg46: harden generated schema compilation
- GHSA-g7gw-g6xr-hc3w: harden generated validation
- GHSA-7jpf-w5v7-43vw: harden generated request processing
- GHSA-49jc-gq6m-2p59: harden generated schema processing
- GHSA-8m2q-mx4w-gx5x: harden generated file validation
- GHSA-mmpg-3m88-65rj: harden generated handler compilation
- GHSA-mmpm-xfx6-v8p7: harden object construction and property assignment
- GHSA-8fvr-j2m8-w3g5: strengthen authorization handling
- GHSA-3xqr-x7wh-2j94: strengthen route authorization
- GHSA-wc83-j7p2-6rv9: preserve authorization across plugins
- GHSA-9rcf-wx52-g3qx: strengthen signed-cookie decoding
- GHSA-3mvx-9fjx-ggrv: strengthen signed-cookie decoding
- GHSA-ghvf-2m42-wm6j: strengthen signed-cookie verification
- GHSA-878j-w97q-ggw5: harden incoming WebSocket validation
- GHSA-7f78-4837-6rc4: harden outgoing WebSocket validation
- GHSA-99h3-78f3-ggfr: bound validation-error handling
- GHSA-hrhv-3p8p-5744: bound multipart array parsing
- GHSA-h497-rjj5-w9xr: bound multipart array parsing
- GHSA-xj99-v483-474c: bound multipart array parsing
- GHSA-6wqq-f7gp-pcm7: bound multipart parsing work
- GHSA-pxh4-839p-c8c8: harden encoded path routing
- GHSA-297c-f888-3xh9: harden streamed response framing
- GHSA-2458-2qvh-2p36: harden streamed response framing
- GHSA-w2mg-29g9-g8pq: harden default-value application
- GHSA-jvp4-v264-6m79: bound stream fan-out
- GHSA-29vh-32ww-hrmg: restrict published package contents

# 1.4.30 - 26 Aug 2026

Chore:

- update test case for Bun 1.4

Advisory:

- GHSA-gmm9-qwx3-2m3h
- GHSA-2p5p-r4r9-f9jm
- GHSA-3958-wq4x-729c
- GHSA-46qc-v7pw-4j7j
- GHSA-mx4m-hmpr-4w39

# 1.4.28 - 17 Mar 2025

Feature:

- [#1803](https://github.com/elysiajs/elysia/pull/1803) stream response with pull based backpressure
- [#1802](https://github.com/elysiajs/elysia/pull/1802) handle range header for file/blob response
- [#1722](https://github.com/elysiajs/elysia/pull/1772), [#1741](https://github.com/elysiajs/elysia/issues/1741) direct ReadableStream perf blow-up

Bug fix:

- [#1805](https://github.com/elysiajs/elysia/pull/1805) dynamic imports inside .guard not registering routes
- [#1771](https://github.com/elysiajs/elysia/issues/1771) breaks Bun HTML imports
- [#1797](https://github.com/elysiajs/elysia/pull/1797) await mapped error response promise
- [#1794](https://github.com/elysiajs/elysia/pull/1794) merge app cookie config into route cookie validator config
- [#1796](https://github.com/elysiajs/elysia/pull/1796) check custom parser by full name
- [#1795](https://github.com/elysiajs/elysia/pull/1795) write transformed cookie value to cookie entry directly
- [#1793](https://github.com/elysiajs/elysia/pull/1793) use cookie schema for cookie noValidate check
- [#1792](https://github.com/elysiajs/elysia/pull/1792) throw ValidationError instead of boolean in response encode path
- detect HTML bundle when inline response is Promise

Change:

- [#1613](https://github.com/elysiajs/elysia/pull/1613) export `ElysiaTypeCustomErrors`
- remove Bun specific built
- export `AnySchema`, `UnwrapSchema`, `ModelsToTypes` from root
- conditional set headers of String and Object when no set.headers is set

# 1.4.27 - 1 Mar 2026

Bug fix:

- getSchemaValidator: handle TypeBox as sub type
- handle cookie prototype pollution when parsing cookie

Improvement:

- conditional async on getSchemaValidator when schema is Standard Schema
- use Response.json on Bun

# 1.4.26 - 25 Feb 2026

Bug fix:

- [#1755](https://github.com/elysiajs/elysia/issues/1755) deduplicate local handler from global event
- [#1752](https://github.com/elysiajs/elysia/issues/1752) system router with trailing path doesn't match with non-trailing
- url format redos
- [#1747](https://github.com/elysiajs/elysia/issues/1747) parsing request from mount hang

# 1.4.25 - 12 Feb 2026

Feature:

- export ElysiaStatus

Bug fix:

- macro with conflict literal value per status
- recursive macro with conflict value per status

# 1.4.24 - 11 Feb 2026

Feature:

- graceful unsigned cookie transition

Bug fix:

- [#1733](https://github.com/elysiajs/elysia/pull/1733) preserve multiple set-cookie headers in mounted handlers
- object cookie with secret doesn't deserialized after parsed

# 1.4.23 - 9 Feb 2026

Feature:

- [#1719](https://github.com/elysiajs/elysia/pull/1719) add t.Union/t.Intersection handling in property enumerations/checks
- [#1697](https://github.com/elysiajs/elysia/pull/1697) extend complex formdata support to StandardSchema
- [#1656](https://github.com/elysiajs/elysia/pull/1675) serialize custom array-like custom class with array sub class

Bug fix:

- [#1721](https://github.com/elysiajs/elysia/issues/1721) Promise<Response> with response schema
- [#1700](https://github.com/elysiajs/elysia/issues/1700) distinct union object
- [#1683](https://github.com/elysiajs/elysia/pull/1683) response validation returns 500 instead of 422 for nested schemas in dynamic mode
- [#1679](https://github.com/elysiajs/elysia/pull/1679) preserve headers when throwing from AsyncGenerator
- [#1595](https://github.com/elysiajs/elysia/pull/1595) stream reference should point to teed value
- fix can't modify immutable headers error

Change:

- update exact-mirror to 0.2.7

# 1.4.22 - 14 Jan 2026

Improvement:

- use imperative check for `replaceURLPath` instead of allocating `new URL`
- reduce ts-ignore/ts-expect-error on promise map handler
- [#1655](https://github.com/elysiajs/elysia/pull/1655) decode single values in ArrayQuery

Bug fix:

- [#1671](https://github.com/elysiajs/elysia/issues/1671) mount produces incorrect URL path when Elysia instance has prefix option
- [https://github.com/elysiajs/elysia/issues/1617](https://github.com/elysiajs/elysia/issues/1617), [#1623](https://github.com/elysiajs/elysia/pull/1623) AOT compilation removes beforeHandle when using arrow function expression
- [#1667](https://github.com/elysiajs/elysia/issues/1667) skip body parsing on mount with dynamic mode
- [#1662](https://github.com/elysiajs/elysia/pull/1662) custom thenable fallback in `mapCompactResponse` causing runtime crash with undefined variable
- [#1661](https://github.com/elysiajs/elysia/pull/1661), [#1663](https://github.com/elysiajs/elysia/pull/1663) fix SSE double-wrapping bug when returning pre-formatted Response
- ValueError with summary missing types
- Elysia not using Bun.routes by default

# 1.4.21 - 4 Jan 2026

Improvement:

- [#1654](https://github.com/elysiajs/elysia/pull/1654) encode t.Date() to iso string
- [#1624](https://github.com/elysiajs/elysia/pull/1624) apply macros before merging hooks in group method

Bug fix:

- call Sucrose GC unref when possible (browser fallback)
- add allowUnsafeValidationDetails to Standard Validator

# 1.4.20 - 3 Jan 2026

Improvement:

- add `ModelValidator.schema` for accessing raw schema
- [#1636](https://github.com/elysiajs/elysia/issues/1636) add `subscriptions` to `Elysia.ws` context
- [#1638](https://github.com/elysiajs/elysia/pull/1638) unref Sucrose gc

Bug fix:

- [#1649](https://github.com/elysiajs/elysia/pull/1649) add null check for object properties (t.Record)
- [#1646](https://github.com/elysiajs/elysia/pull/1646) use constant-time comparison for signed cookie verification
- [#1639](https://github.com/elysiajs/elysia/issues/1639) compose: ReferenceError: "\_r_r is not defined" when onError returns plain object & mapResponse exists
- [#1631](https://github.com/elysiajs/elysia/issues/1631) update Exact Mirror to 0.2.6
- [#1630](https://github.com/elysiajs/elysia/issues/1630) enforce fetch to return MaybePromise<Response>

Bug fix:

- `Elysia.models` broke when referencing non typebox model

# 1.4.19 - 13 Dec 2025

Security:

- reject invalid cookie signature when using cookie rotation

Improvement

- [#1609](https://github.com/elysiajs/elysia/issues/1609) calling afterResponse with aot: false
- [#1607](https://github.com/elysiajs/elysia/issues/1607), [#1606](https://github.com/elysiajs/elysia/issues/1606), [#1139](https://github.com/elysiajs/elysia/issues/1138) data coercion on nested form data
- [#1604](https://github.com/elysiajs/elysia/issues/1604) save lazy compilation of `Elysia.fetch` for up to 45x performance improvement
- [#1588](https://github.com/elysiajs/elysia/pull/1588), [#1587](https://github.com/elysiajs/elysia/pull/1587) add seen weakset during mergeDeep

Bug fix:

- [#1614](https://github.com/elysiajs/elysia/issues/1614) Cloudflare Worker with dynamic path
- add set immediate fallback
- [#1597](https://github.com/elysiajs/elysia/issues/1597) safeParse, parse to static type
- [#1596](https://github.com/elysiajs/elysia/issues/1596) handle context pass to function with sub context
- [#1591](https://github.com/elysiajs/elysia/pull/1591), [#1590](https://github.com/elysiajs/elysia/pull/1591) merge set.headers without duplicating Response
- [#1546](https://github.com/elysiajs/elysia/issues/1546) override group prefix type
- [#1526](https://github.com/elysiajs/elysia/issues/1526) default error handler doesn't work in Cloudflare Workers
- handle group with empty prefix in type-level

# 1.4.18 - 4 Dec 2025

Security:

- use `JSON.stringify` over custom escape implementation

# 1.4.17 - 2 Dec 2025

Improvement:

- [#1573](https://github.com/elysiajs/elysia/pull/1573) `Server` is always resolved to `any` when `@types/bun` is missing
- [#1568](https://github.com/elysiajs/elysia/pull/1568) optimize cookie value comparison using FNV-1a hash
- [#1549](https://github.com/elysiajs/elysia/pull/1549) Set-Cookie headers not sent when errors are thrown
- [#1579](https://github.com/elysiajs/elysia/pull/1579) HEAD to handle Promise value

Security:

- cookie injection, prototype pollution, and RCE

Bug fix:

- [#1550](https://github.com/elysiajs/elysia/pull/1550) excess property checking
- allow cookie.sign to be string

Change:

- [#1584](https://github.com/elysiajs/elysia/pull/1584) change customError property to unknown
- [#1556](https://github.com/elysiajs/elysia/issues/1556) prevent sending set-cookie header when cookie value is not modified
- [#1563](https://github.com/elysiajs/elysia/issues/1563) standard schema on websocket
- conditional parseQuery parameter
- conditional pass `c.request` to handler for streaming response
- fix missing `contentType` type on `parser`

# 1.4.16 - 13 Nov 2025

Improvement:

- ValidationError: add `messageValue` as an alias of `errorValue`
- ValidationError.detail now accept optional 2nd parameter `allowUnsafeValidatorDetails`
- macro: add `introspect`
- prevent redundant route compilation
- merge multiple macro resolve response

Bug fix:

- [#1543](https://github.com/elysiajs/elysia/pull/1524) respect toResponse() method on Error classes
- [#1537](https://github.com/elysiajs/elysia/issues/1537) websocket: ping/pong not being called
- [#1536](https://github.com/elysiajs/elysia/pull/1536) export ExtractErrorFromHandle
- [#1535](https://github.com/elysiajs/elysia/pull/1535) skip response validation for generators and streams
- [#1531](https://github.com/elysiajs/elysia/pull/1531) typo in ElysiaTypeCustomErrorCallback: valdation to validation
- [#1528](https://github.com/elysiajs/elysia/issues/1528) error in parsing request body validation errors with Zod
- [#1527](https://github.com/elysiajs/elysia/issues/1527) bracket handling in exact mirror
- [#1524](https://github.com/elysiajs/elysia/pull/1524) head request handler not working

# 1.4.15 - 3 Nov 2025

Bug fix:

- 1.4.14 regression with Eden Treaty, and OpenAPI type gen

# 1.4.14 - 3 Nov 2025

Feature:

- [#1520](https://github.com/elysiajs/elysia/issues/1520), [#1522](https://github.com/elysiajs/elysia/issues/1522) async handlers crash on HEAD request
- [#1510](https://github.com/elysiajs/elysia/issues/1510) strict status response
- [#1503](https://github.com/elysiajs/elysia/pull/1503) add t.NumericEnum() for numeric enum query handling
- [#1450](https://github.com/elysiajs/elysia/pull/1450) call onAfterResponse when onError returns a value
- remove redundant `Prettify`
- prettify response for OpenAPI type gen
- conditional apply macro context in type level
- improve type performance in general

Change:

- remove `Prettify2`, `Partial2`

# 1.4.13 - 23 Oct 2025

Feature:

- [#1453](https://github.com/elysiajs/elysia/issues/1453) add `allowUnsafeValidationDetails` for disabling unsafe validation details in production mode
- allow rapid stream in non browser mode or `ELYSIA_RAPID_STREAM` is set
- `afterResponse` now wait for generator stream to finish
- trace of `handle`, and `afterResponse` now wait for generator stream to finish

Bug fix:

- [#1502](https://github.com/elysiajs/elysia/issues/1502), [#1501](https://github.com/elysiajs/elysia/issues/1501) afterHandle doesn't update status
- [#1500](https://github.com/elysiajs/elysia/issues/1500) export `InvalidFileType` from root
- [#1495](https://github.com/elysiajs/elysia/pull/1495) request server hook parameters are typed as any (Bun 1.3.0)
- [#1483](https://github.com/elysiajs/elysia/pull/1483) handle standard schema validators in ValidationError.all
- [#1459](https://github.com/elysiajs/elysia/pull/1459) fix strictPath behavior when aot: false is set
- [#1455](https://github.com/elysiajs/elysia/pull/1455) graceful shutdown not awaiting server.stop
- [#1499](https://github.com/elysiajs/elysia/pull/1449) fails when merging with t.Optional schema
- remove encoding chunk from native static response in Bun adapter

Change:

- make `@types/bun` an optional dependency

# 1.4.12 - 14 Oct 2025

Improvement:

- named macro function callback
- adjust build script

# 1.4.11 - 12 Oct 2025

Bug fix:

- [#1469](https://github.com/elysiajs/elysia/issues/1469) incorrect ping, pong type signature
- [#1467](https://github.com/elysiajs/elysia/issues/1467) better error union handling in `onError`
- [#1463](https://github.com/elysiajs/elysia/issues/1463) responseValue is undefined in afterHandle when beforeHandle returns status
- [#1460](https://github.com/elysiajs/elysia/issues/1460) compressed response in mapResponse is corrupted if status !== 200
- [#1456](https://github.com/elysiajs/elysia/issues/1456) add response type check for stream
- [#1451](https://github.com/elysiajs/elysia/issues/1451) cookie validation is not running when there's no body schema
- make `file-type` non optional dependency to fix default build problem

# 1.4.10 - 9 Oct 2025

Bug fix:

- [#1406](https://github.com/elysiajs/elysia/issues/1406) enforce return type in OptionalHandler
- static handlers in Bun 1.3
- conditional use `crypto` randomUUID if not available (eg. iOS Safari)

Change:

- `Elysia.file` readstream value is now IIFE to re-read

# 1.4.9 - 29 Sep 2025

Improvement:

- add Cloudflare Worker test
- add `Sucrose.Settings`
- [#1443](https://github.com/elysiajs/elysia/pull/1443) add knip for detecting deadcode

# 1.4.8 - 27 Sep 2025

Improvement:

- automatically clear up sucrose cache when not used
- remove `Bun.hash` from checksum calculation

Change:

- make `file-type` optional to reduce bundle size
- [#1432](https://github.com/elysiajs/elysia/pull/1432) missing context (set) in mapResponse for ElysiaFile
- [#1435](https://github.com/elysiajs/elysia/pull/1435) missing cookies in SSE

# 1.4.7 - 22 Sep 2025

Feature:

- experimental `adapter/cloudflare-worker`
- add `ElysiaAdapter.beforeCompile`

Change:

- do not prettify routes when using `guard`, `group`
- use `process.getBuiltinModule` instead of dynamic import for file
- `Elysia.file.value` on Web Standard Adapter now is not a promise

# 1.4.6 - 18 Sep 2025

Improvement:

- [#1406](https://github.com/elysiajs/elysia/issues/1406) strictly check for 200 inline status code
- coerce union status value and return type
- add `BunHTMLBundleLike` to Elysia inline handler
- [#1405](https://github.com/elysiajs/elysia/issues/1405) prevent Elysia from being a dependency of itself
- [#1416](https://github.com/elysiajs/elysia/issues/1416) check if object is frozen before merging, add try-catch to prevent crash
- [#1419](https://github.com/elysiajs/elysia/issues/1419) guard doesn't apply scoped/global schema to object macro
- [#1425](https://github.com/elysiajs/elysia/issues/1425) DELETE doesn't inherit derive/resolve type

Change:

- [#1409](https://github.com/elysiajs/elysia/issues/1409) onTransform now doesn't include type as it isn't validated yet, creating confusion

Bug fix:

- [#1410](https://github.com/elysiajs/elysia/issues/1410) handle union derive/resolve property
- probably fix mergeDeep attempted to assign to readonly property
- derive/resolve inherit type in inline handler

# 1.4.5 - 15 Sep 2025

Improvement:

- soundness for guard, group
- overwrite primitive value if collide (intersectIfObject)

Bug fix:

- standard schema incorrectly validate cookie and coercion
- merge nested guard, group standalone schema properly

Breaking Change:

- no longer coerce type for .model with `t.Ref` by default

# 1.4.4 - 13 Sep 2025

Bug fix:

- merge schema in GET method
- remove accidental console.log

# 1.4.3 - 13 Sep 2025

Bug fix:

- `mapValueError` should return all possible value both in dev environment and production environment
- inline lifecycle get method doesn't inherit Singleton

# 1.4.2 - 13 Sep 2025

Bug fix:

- remove debug `q` from inline handler

# 1.4.1 - 13 Sep 2025

Bug fix:

- type error for inline Elysia.file

# 1.4.0 - 13 Sep 2025

Feature:

- standard validator
- macro schema, macro extension, macro detail
- lifecycle type soundness
- type inference reduced by ~11%
- [#861](https://github.com/elysiajs/elysia/issues/861) missing HEAD method when register route with GET

Improvement

- [#861](https://github.com/elysiajs/elysia/issues/861) automatically add HEAD method when defining GET route

Change

- ObjectString/ArrayString no longer produce default value by default due to security reasons
- Cookie now dynamically parse when format is likely JSON
- export `fileType` for external file type validation for accurate response

Breaking Change

- remove macro v1 due to non type soundness
- remove `error` function, use `status` instead
- deprecation notice for `response` in `mapResponse`, `afterResponse`, use `responseValue` instead
- remove reference array model by string eg. `user[]`, use `t.Array(t.Ref('user'))` instead

# 1.3.22 - 6 Sep 2025

Bug fix:

- safely unwrap t.Record

# 1.3.21 - 31 Aug 2025

Bug fix:

- [#1356](https://github.com/elysiajs/elysia/pull/1356) webSocket validation error handling in BunAdapter
- [#1358](https://github.com/elysiajs/elysia/pull/1358) allow overriding websocket handler with listen options
- [#1365](https://github.com/elysiajs/elysia/pull/1365) check if the plugin.constructor (fix import module in Bun 1.2.21)
- [#1367](https://github.com/elysiajs/elysia/pull/1367) .trace hooks (onAfterResponse, etc...) not being called
- [#1369](https://github.com/elysiajs/elysia/issues/1369) don't block microtask queue in SSE

# 1.3.20 - 24 Aug 2025

Change:

- mime is undefined when using `Elysia.file` in Web Standard Adapter

# 1.3.19 - 24 Aug 2025

Change:

- [#1357](https://github.com/elysiajs/elysia/issues/1357) return `Response` proxy as-is

Bug fix:

- [elysiajs/node#45](https://github.com/elysiajs/node/issues/45) detect Response polyfill on Node

# 1.3.18 - 23 Aug 2025

Bug fix:

- `ReadableStream` is not pass to `handleStream` in `mapCompactResponse`, and `mapEarlyResponse`

# 1.3.17 - 23 Aug 2025

Bug fix:

- [#1353](https://github.com/elysiajs/elysia/issues/1353) normalize encodeSchema with Transform

# 1.3.16 - 23 Aug 2025

Improvement:

- `sse` now infer type
- `sse` now accepts `ReadableStream` to return stream as `text/event-stream`
- refactor SSE handler
- support returning `ReadableStream` from generator or async generator

Change:

- sse no longer include generated id by default

Bug fix:

- static response now use callback clone instead of bind

# 1.3.15 - 21 Aug 2025

Bug fix:

- ValidationError.detail only handle custom error

# 1.3.14 - 21 Aug 2025

Improvement:

- custom error on production mode
- add `ValidationError.withDetail`
- add `withDetail` for additional error information

# 1.3.13 - 18 Aug 2025

Bug fix:

- important performance degration, exact mirror normalize doesn't apply correctly
- normalize optional property with special character

Change:

- update `exact-mirror` to `0.1.6`

# 1.3.12 - 19 Aug 2025

Bug fix:

- [#1348](https://github.com/elysiajs/elysia/issues/1348) onAfterResponse runs twice if NotFoundError thrown and onError provided

# 1.3.11 - 18 Aug 2025

Bug fix:

- [#1346](https://github.com/elysiajs/elysia/issues/1346) cannot declare 'mep' twice

# 1.3.10 - 18 Aug 2025

Bug fix:

- [#1028](https://github.com/elysiajs/elysia/issues/1028) query array nuqs format in dynamic mode
- unwrap t.Import in dynamic mode

# 1.3.9 - 18 Aug 2025

Feature:

- [#932](https://github.com/elysiajs/elysia/issues/932) add `t.ArrayBuffer`, `t.Uint8Array`

Bug fix:

- [#459](https://github.com/elysiajs/elysia/issues/459) route prefix should give type error when prefix is not start with '/'
- [#669](https://github.com/elysiajs/elysia/issues/669) add nullable field to t.Nullable for OpenAPI 3.0 spec
- [#711](https://github.com/elysiajs/elysia/issues/711) set default headers for non-aot
- [#713](https://github.com/elysiajs/elysia/issues/713) NotFoundError doesn't call onAfterResponse hook
- [#771](https://github.com/elysiajs/elysia/issues/771) skip body parsing if Content-Type is present but body is not
- [#747](https://github.com/elysiajs/elysia/issues/747) mapResponse inside mapError override error value
- [#812](https://github.com/elysiajs/elysia/issues/812) check for minItems length before array validation
- [#833](https://github.com/elysiajs/elysia/issues/833) cookie signing doesn't work in dynamic mode
- [#859](https://github.com/elysiajs/elysia/issues/859) clean non-root additionalProperties
- [#924](https://github.com/elysiajs/elysia/issues/924) decode path param
- [#985](https://github.com/elysiajs/elysia/issues/924) Nullable accept options
- [#1028](https://github.com/elysiajs/elysia/issues/1028) string | string[] query parameter, reference array
- [#1120](https://github.com/elysiajs/elysia/issues/1120) cannot set multiple cookies when response is a file
- [#1124](https://github.com/elysiajs/elysia/issues/1124) validate url encoded query
- [#1158](https://github.com/elysiajs/elysia/issues/1158) prevent side-effect from guard merge
- [#1162](https://github.com/elysiajs/elysia/issues/1162) handle encoded space in array query string
- [#1267](https://github.com/elysiajs/elysia/issues/1267) parse without contentType headers throw Bad Request
- [#1274](https://github.com/elysiajs/elysia/issues/1274) support .use(undefined | false) for conditional plugin
- [#1276](https://github.com/elysiajs/elysia/issues/1276) mapResponse with set inference produce invalid instruction
- [#1268](https://github.com/elysiajs/elysia/issues/1268) using number instead of stringifed value for reporting validation error
- [#1288](https://github.com/elysiajs/elysia/issues/1288) handle array query string in dynamic mode
- [#1294](https://github.com/elysiajs/elysia/issues/1294) return status from `derive` and `resolve` shouldn't call `onError`
- [#1297](https://github.com/elysiajs/elysia/issues/1297), [#1325](https://github.com/elysiajs/elysia/pull/1325) fix HTML imported pages in compiled apps
- [#1319](https://github.com/elysiajs/elysia/pull/1319) fix array of plugin usage causes incorrect path aggregation
- [#1323](https://github.com/elysiajs/elysia/issues/1323) don't duplicate error from plugin
- [#1327](https://github.com/elysiajs/elysia/pull/1327) ensure that t.Date value is Date in Encode
- dynamic handle should handle named parser
- instanceof ElysiaCustomStatusResponse should return true when import from root Elysia module

Improvement:

- remove `finally` from compose
- `NotFoundError` should parse query if inferred
- [#853](https://github.com/elysiajs/elysia/issues/853) Bun Static response now handle pre-compute `onRequest`, and `onError`
- prettify ElysiaWS type
- export `ElysiaCustomStatusResponse`
- handle type-level status check in after response

Change:

- status no longer make value as readonly
- afterResponse now call after response by scheduling setImmediate
- update memoirist to 0.4.0
- update exact-mirror to 0.1.5

# 1.3.8 - 31 Jul 2025

Improvement:

- ElysiaFile doesn't inherits `set.headers` eg. cors
- [Web Standard] automatically set `Content-Type`, `Content-Range` of ElysiaFile

Bug fix:

- [#1316](https://github.com/elysiajs/elysia/pull/1316) fix context type when multiple macros are selected
- [#1306](https://github.com/elysiajs/elysia/pull/1306) preserve type narrowing in getSchemaValidator
- add `set` to `handleFile` when file is `ElysiaFile`
- [Web Standard] inherit set.status for `ElysiaFile`
- make `ElysiaAdapter.stop` optional

# 1.3.7 - 31 Jul 2025

Bug fix:

- [#1314](https://github.com/elysiajs/elysia/issues/1314) coerce TransformDecodeError to ValidationError
- [#1313](https://github.com/elysiajs/elysia/pull/1313) onRequest not firing
- [#1311](https://github.com/elysiajs/elysia/issues/1311) [Exact Mirror] handle property starts with a number
- [#1310](https://github.com/elysiajs/elysia/issues/1310) webSocket fails to connect when inside group and guard
- [#1309](https://github.com/elysiajs/elysia/issues/1309) encode is not called when using dynamic handler
- [#1304](https://github.com/elysiajs/elysia/issues/1304) remove response body from HTTP 101, 204, 205, 304, 307, 308

Change:

- update exact mirror to 0.1.3
- warn when stop is called instead of throwing an error

# 1.3.6 - 24 Jul 2025

Improvement:

- [#1263](https://github.com/elysiajs/elysia/pull/1263) bun adapter add qi to routes that need query from guard
- [#1270](https://github.com/elysiajs/elysia/pull/1270) add Symbol.dispose
- [#1089](https://github.com/elysiajs/elysia/pull/1089) add stop function to ElysiaAdapter type

Bug fix:

- [#1126](https://github.com/elysiajs/elysia/pull/1126) websocket errors not catching
- [#1281](https://github.com/elysiajs/elysia/issues/1281) automatically enforce additional properties in nested schema (eg. array)
- Dynamic handle decode signed cookie secret instead of accidental hardcoded value

# 1.3.5 - 16 Jun 2025

Bug fix:

- [#1255](https://github.com/elysiajs/elysia/issues/1255) regression in serving an imported HTML file
- [#1251](https://github.com/elysiajs/elysia/issues/1251) property 'status' does not exist onError function
- [#1247](https://github.com/elysiajs/elysia/pull/1247) ensure WebSockets get routed properly without AoT compilation
- [#1246](https://github.com/elysiajs/elysia/issues/1246) property 'timeout' does not exist on type 'Server'
- [#1245](https://github.com/elysiajs/elysia/issues/1245) error on onAfterHandle (no property 'response')
- [#1239](https://github.com/elysiajs/elysia/issues/1239) t.Files validator breaks for response schema
- [#1187](https://github.com/elysiajs/elysia/pull/1187), [#1169](https://github.com/elysiajs/elysia/issues/1169) websocket beforeLoad not being executed

# 1.3.4 - 3 Jun 2025

Feature:

- sse helper

Bug fix:

- [#1237](https://github.com/elysiajs/elysia/issues/1237) ws in a group merge error
- [#1235](https://github.com/elysiajs/elysia/issues/1235) errors not handled correctly in resolve hook on dynamic mode
- [#1234](https://github.com/elysiajs/elysia/issues/1234) optional path parameters can't follow required ones
- [#1232](https://github.com/elysiajs/elysia/issues/1232) t.Files fails with array of files

Change:

- When yield is not sse, content-type is set to either `text/plain` or `application/json` based on the response type

# 1.3.3 - 27 May 2025

Bug fix:

- mapResponseContext is not passed to compose
- await `ElysiaFile` when not using Bun
- export `adapter/utils`

# 1.3.2 - 27 May 2025

Feature:

- Support Bun native static response per method for Bun >= 1.2.14
- [#1213](https://github.com/elysiajs/elysia/issues/1213) trace.time is undefined in .trace() callback

Improvement:

- implement all universal type
- offload `AsyncGenerator`, `ReplaceFile` from Eden Treaty to `CreateEden`
- [#1223](https://github.com/elysiajs/elysia/issues/1223) infer `status(200)` response from handler if not specified
- [#1185](https://github.com/elysiajs/elysia/issues/1185) use non-greedy match for `isContextPassToFunction` to prevent false positive

# 1.3.1 - 8 May 2025

Bug fix:

- [#1200](https://github.com/elysiajs/elysia/issues/1200) limited Bun Router to supported method
- [#1199](https://github.com/elysiajs/elysia/issues/1199) object are not normalized when t.Transform is provided
- [#1198](https://github.com/elysiajs/elysia/issues/1198), [#1188](https://github.com/elysiajs/elysia/issues/1188), [#1186](https://github.com/elysiajs/elysia/issues/1186) exclude wildcard route from Bun router
- [#1197](https://github.com/elysiajs/elysia/issues/1197) leave incorrect union field as-is
- [#1195](https://github.com/elysiajs/elysia/issues/1195) invalid onAfterHandle typing
- [#1194](https://github.com/elysiajs/elysia/issues/1194) normalize array response
- [#1193](https://github.com/elysiajs/elysia/issues/1193) undefine value.schema.noValidate
- [#1192](https://github.com/elysiajs/elysia/issues/1192) using a macro inside a group does not call the handler when using the `precompile` option
- [#1190](https://github.com/elysiajs/elysia/issues/1190) derive and resolve handlers not being executed on WS context
- [#1189](https://github.com/elysiajs/elysia/issues/1189) Type Inference Issue with Eden Treaty Group Endpoints
- [#1185](https://github.com/elysiajs/elysia/issues/1185) path is missing from Context when Bun System Router is used
- [#1184](https://github.com/elysiajs/elysia/issues/1184) Missing `mapEarlyResponse` on Bun System Router

Change:

- update `exact-mirror` to `0.1.2`

# 1.3.0 - 5 May 2025

Feature:

- add `exactMirror`
- add `systemRouter` config
- `standalone Validator`
- add `Elysia.Ref` for referencing schema with autocompletion instead of `t.Ref`
- support Ref inside inline schema
- add sucrose cache
- new validation `t.Form`, `t.NoValidate`
- use `file-type` to check file type
- add `INVALID_FILE_TYPE` error
- add `sanitize` options

Improvement:

- `encodeSchema` now stable and enabled by default
- optimize types
- reduce redundant type check when using Encode
- optimize isAsync
- unwrap Definition['typebox'] by default to prevent unnecessary UnwrapTypeModule call
- Elysia.form can now be type check
- refactor type-system
- refactor `_types` into `~Types`
- using aot compilation to check for custom Elysia type, eg. Numeric
- refactor `app.router.static`, and move static router code generation to compile phase
- optimize memory usage on `add`, `_use`, and some utility functions
- improve start up time on multiple route
- dynamically create cookie validator as needed in compilation process
- reduce object cloning
- optimize start index for finding delimiter of a content type header
- Promise can now be a static response
- `ParseError` now keeps stack trace
- refactor `parseQuery` and `parseQueryFromURL`
- add `config` options to `mount`
- recompile automatically after async modules is mounted
- support macro on when hook has function
- support resolve macro on ws
- [#1146](https://github.com/elysiajs/elysia/pull/1146) add support to return web API's File from handler
- [#1165](https://github.com/elysiajs/elysia/pull/1165) skip non-numeric status codes in response schema validation
- [#1177](https://github.com/elysiajs/elysia/issues/1177) cookie does not sign when an error is thrown

Bug fix:

- `Response` returned from `onError` is using octet stream
- unintentional memory allocation when using `mergeObjectArray`
- handle empty space on Date query

Change:

- only provide `c.request` to mapResponse when `maybeStream` is true
- use plain object for `routeTree` instead of `Map`
- remove `compressHistoryHook` and `decompressHistoryHook`
- webstandard handler now return `text/plain` if not on Bun
- use non const value for `decorate` unless explicitly specified
- `Elysia.mount` now set `detail.hide = true` by default

Breaking Change:

- remove `as('plugin')` in favor of `as('scoped')`
- remove root `index` for Eden Treaty
- remove `websocket` from `ElysiaAdapter`
- remove `inference.request`

# 1.2.25 - 6 Mar 2025

Bug fix:

- [#1108](https://github.com/elysiajs/elysia/issues/1108) use validation response instead of return type when schema is provided
- [#1105](https://github.com/elysiajs/elysia/pull/1105), [#1003](https://github.com/elysiajs/elysia/issues/1003) invalid parsing body with missed fields if used object model

# 1.2.24 - 2 Mar 2025

Bug fix:

- 200 object response is not inferring type in type-level
- [#1091](https://github.com/elysiajs/elysia/issues/1091) route is not defined when using trace

# 1.2.23 - 25 Feb 2025

Bug fix:

- [#1087](https://github.com/elysiajs/elysia/pull/1087) websocket to parse string array
- [#1088](https://github.com/elysiajs/elysia/pull/1088) infinite loop when inference body is empty

# 1.2.22 - 24 Feb 2025

Bug fix:

- [#1074](https://github.com/elysiajs/elysia/pull/1074) hasTransform doesn't detect Transform on root
- [#873](https://github.com/elysiajs/elysia/issues/873#issuecomment-2676628776) encode before type check

# 1.2.21 - 22 Feb 2025

Bug fix:

- [#671](https://github.com/elysiajs/elysia/issues/671#issuecomment-2676263442) Transform inside t.Intersect isn't detected

# 1.2.20 - 22 Feb 2025

Bug fix:

- [#671](https://github.com/elysiajs/elysia/issues/671#issuecomment-2675777040) Transform query schema check fails
- model type

# 1.2.19 - 22 Feb 2025

Bug fix:

- [#1078](https://github.com/elysiajs/elysia/issues/1078) array string default to '[]' instead of undefined

# 1.2.18 - 22 Feb 2025

Bug fix:

- duplicated static route may cause index conflict resulting in incorrect route

# 1.2.17 - 21 Feb 2025

Bug fix:

- `.mount` doesn't return pass entire request

# 1.2.16 - 21 Feb 2025

Improvement:

- `AfterHandler` infer response type

Change:

- [#1068](https://github.com/elysiajs/elysia/issues/1068) update `@sinclair/typebox` to `0.34.27`

Bug fix:

- [#1075](https://github.com/elysiajs/elysia/issues/1075) nested async plugins mismatch routes to handlers
- [#1073](https://github.com/elysiajs/elysia/issues/1073) file type validation not working
- [#1070](https://github.com/elysiajs/elysia/issues/1070) .mount is mutating the incoming request method
- mount path is incorrect when using prefix with trailing `*`
- [#873](https://github.com/elysiajs/elysia/issues/873) add `experimental.encodeSchema` for custom `Transform` Encode type

# 1.2.15 - 19 Feb 2025

Bug fix:

- [#1067](https://github.com/elysiajs/elysia/issues/1067) recompile async plugin once registered
- [#1052](https://github.com/elysiajs/elysia/issues/1052) webSocket errors not getting catched by error handler
- [#1038](https://github.com/elysiajs/elysia/issues/1038) incorrect type inference with deferred modules leads to TypeErrors in runtime
- [#1015](https://github.com/elysiajs/elysia/issues/1015) using a model by name in route query leads to type mispatch, yet validation succeeds if doesn't use Ref
- [#1047](https://github.com/elysiajs/elysia/issues/1047) ampersand in URL search params is discarded
- detect `Transform` inside `t.Array` in `hasTransform`

Improvement:

- add test cases for `hasTransform`
- `hasTransform` now supports Union, Intersect
- remove redundant `decodeURIComponent` in nested query

# 1.2.14 - 17 Feb 2025

Feature:

- parse nuqs string array format if query is specified as `t.Array(t.String())`

Improvement:

- handle recursive nested async plugin
- Response now handle proxy streaming
- [#971](https://github.com/elysiajs/elysia/issues/971) wrap import("fs/promises") AND wrap import("fs") in try-catch to avoid error (silly me, tee-hee~)
- handle nested array property swap for `replaceSchemaType`

Breaking Change:

- [Internal] `Elysia.modules` now return void

# 1.2.13 - 16 Feb 2025

Improvement:

- [#977](https://github.com/elysiajs/elysia/pull/977) use Registry instead of TypeSystem
- remove redundant switch-case for path mapping when strictPath is disabled and path is overlapped
- remove redundant allocation for nativeStaticHanlder when strictPath path is overlapped

Bug fix:

- [#1062](https://github.com/elysiajs/elysia/pull/1062) correctly set t.Date() defaults
- [#1050](https://github.com/elysiajs/elysia/issues/1050) app.onRequest(ctx => {ctx.server}): Can't find variable: getServer
- [#1040](https://github.com/elysiajs/elysia/pull/1040) undefined route context on aot=false
- [#1017](https://github.com/elysiajs/elysia/pull/1017) replace t.Number() for Type.Integer()
- [#976](https://github.com/elysiajs/elysia/pull/976) error responses with aot: false
- [#975](https://github.com/elysiajs/elysia/pull/975) await nested async plugins
- [#971](https://github.com/elysiajs/elysia/issues/971) wrap import("fs/promises") in try-catch to avoid error
- [discord](https://discord.com/channels/1044804142461362206/1289400305506844672/1289400305506844672) file format doesn't check for '\*' format

# 1.2.12 - 4 Feb 2025

Bug fix:

- warn when non-existing macro is used
- parser doesn't generate optimize instruction

# 1.2.11 - 1 Feb 2025

Feature:

- Reduce memory usage:
    - Compressed lifecycle event
    - Avoid unnecessary declaration in compose.ts
    - Lazily build radix tree for dynamic router

Change:

- Update TypeBox to 0.34.15

Bug fix:

- [#1039](vhttps://github.com/elysiajs/elysia/issues/1039) Elysia fails to start with an error inside its own code when using decorate twice with Object.create(null)
- [#1005](https://github.com/elysiajs/elysia/issues/1005) Parsing malformed body with NODE_ENV 'production' results in UNKNOWN error
- [#1037](https://github.com/elysiajs/elysia/issues/1037) Validation errors in production throw undefined is not an object (evaluating 'error2.schema')
- [#1036](https://github.com/elysiajs/elysia/issues/1036) Support Bun HTML import

# 1.2.10 - 5 Jan 2025

Feature:

- add shorthand property for macro function

Improvement:

- use `deuri` instead of `fast-decode-uri-component`
- [#985](https://github.com/elysiajs/elysia/issues/985) MaybeEmpty and Nullable should have options args

Bug fix:

- Macro function doesn't inherits local/scoped derive and resolve in type-level

# 1.2.9 - 28 Dec 2024

Bug fix:

- Resolve macro unintentionally return instead of assign new context

# 1.2.8 - 27 Dec 2024

Bug fix:

- [#966](https://github.com/elysiajs/elysia/issues/966) generic error somehow return 200

# 1.2.7 - 27 Dec 2024

Bug fix:

- macro doesn't work with guard
- [#981](https://github.com/elysiajs/elysia/issues/981) unable to deference schema, create default, and coerce value
- [#966](https://github.com/elysiajs/elysia/issues/966) `error`'s value return as-if when thrown
- [#964](https://github.com/elysiajs/elysia/issues/964) InvalidCookieSignature errors are not caught by onError
- [#952](https://github.com/elysiajs/elysia/issues/952) onAfterResponse does not provide mapped response value unless aot is disabled
- `mapResponse.response` is `{}` if no response schema is provided
- Response doesn't reconcile when handler return `Response` is used with `mapResponse`
- `onError` now accepts `error` as `number` when `Elysia.error` is thrown (but not returned)

# 1.2.6 - 25 Dec 2024

Bug fix:

- mapResponse with onError caused compilation error

# 1.2.5 - 25 Dec 2024

Bug fix:

- define universal/file in package export

# 1.2.4 - 25 Dec 2024

Bug fix:

- performance regression from eager access abortSignal

# 1.2.3 - 25 Dec 2024

Bug fix:

- [#973](https://github.com/elysiajs/elysia/issues/973) Parsing malformed body results in `UNKNOWN`-Error instead of `ParseError`
- [#971](https://github.com/elysiajs/elysia/issues/971) remove top level import, use dynamic import instead
- [#969](https://github.com/elysiajs/elysia/issues/969) Invalid context on `.onStart`, `.onStop`
- [#965](https://github.com/elysiajs/elysia/issues/965) [Composer] failed to generate optimized handler. Unexpected identifier 'mapCompactResponse'
- [#962](https://github.com/elysiajs/elysia/pull/962) fix schema default value when AOT is of
- decorator name with space is not working

# 1.2.2 - 24 Dec 2024

Bug fix:

- conditional import and require

# 1.2.1 - 23 Dec 2024

Bug fix:

- conditional import for fs
- object macro parameter maybe array
- optional return for macro

# 1.2.0 - 23 Dec 2024

Feature:

- Commitment to Universal Runtime Support
    - Node Adapter
    - Web Standard Adapter
    - Bun Adapter
    - Universal Utilities
- Name parser
- Add resolve support to Macro
- Improve WebSocket
    - Support ping, pong and latest Bun feature
    - Match type declaration with Bun
    - Support for return, yield
    - Match Context type
    - Performance Improvement
        - Entire rewrite
        - bind over getter return
- Infer 422 validation
- Compilation minification
- Validation Stuff
    - t.MaybeArray
- Typebox Module & Nested model
    - Inline module

Improvement:

- Memory Usage
    - [Internal] Register loosePath in compilation process to reduce memory usage and reduce registration time from O(2n) to O(n)
- Try to accept and coerce different version of Elysia plugin
- Event Listener now infers path parameter automatically based on scope
- Add ‘scoped’ to bulk `as` for casting type to ‘scoped’ similar to ‘plugin’

Change:

- Update `cookie` to 1.0.1
- Update TypeBox to 0.33
- `content-length` now accept number

Breaking Change:

- [Internal] Remove router internal property static.http.staticHandlers
- [Internal] Router history compile now link with history composed

# 1.1.27 - 23 Dec 2024

Bug fix:

- [#963](https://github.com/elysiajs/elysia/pull/963) array parser on query string when AOT is off
- [#961](https://github.com/elysiajs/elysia/pull/961) literal handler when AOT is off

# 1.1.26 - 4 Dev 2024

Bug fix:

- [#907](https://github.com/elysiajs/elysia/issues/907), [#872](https://github.com/elysiajs/elysia/issues/872), [#926](https://github.com/elysiajs/elysia/issues/926) BooleanString is not behave correctly if property is not provided
- [#929](https://github.com/elysiajs/elysia/issues/929) Non-ASCII characters cause querystring index to be incorrectly slice
- [#912](https://github.com/elysiajs/elysia/issues/912) handle JavaScript date numeric offset

# 1.1.25 - 14 Nov 2024

Bug fix:

- [#908](https://github.com/elysiajs/elysia/pull/908) boolean-string converted to string
- [#905](https://github.com/elysiajs/elysia/pull/905) avoid response normailization side effects

Change:

- don't minify identifiers in bun bundle

# 1.1.24 - 31 Oct 2024

Security:

- [#891](https://github.com/elysiajs/elysia/pull/891) Upgrade Cookie to 0.7.x to fix CVE-2024-47764

Bug fix:

- [#885](https://github.com/elysiajs/elysia/pull/885) unwrap transform errors
- [#903](https://github.com/elysiajs/elysia/pull/903) typebox object schemas without properties key

# 1.1.23 - 22 Oct 2024

Bug fix:

- Handle object with `.then` even if it's not promise (looking at you, Drizzle)

# 1.1.22 - 13 Oct 2024

Bug fix:

- Fix `set-cookie` to resent if value is accessed even without set

# 1.1.21 - 13 Oct 2024

Improvement:

- infer 200 response from handle if not specified

# 1.1.20 - 10 Oct 2024

Bug fix:

- merge guard and not specified hook responses status

# 1.1.19 - 7 Oct 2024

Bug fix:

- unable to return `error` from derive/resolve

# 1.1.18 - 4 Oct 2024

Breaking change:

- remove automatic conversion of 1-level deep object with file field to formdata
    - migration: wrap a response with `formdata`
- (internal): remove `ELYSIA_RESPONSE` symbol
- (internal) `error` now use `class ElysiaCustomStatusResponse` instead of plain object

Improvement:

- Optimize `object type` response mapping performance

# 1.1.17 - 29 Sep 2024

Change:

- Coerce number to numeric on body root automatically
- Coerce boolean to booleanString on body root automatically

Bug fix:

- [#838](https://github.com/elysiajs/elysia/issues/838) invalid `onAfterResponse` typing
- [#855](https://github.com/elysiajs/elysia/issues/855) Validation with Numeric & Number options doesn't work
- [#843](https://github.com/elysiajs/elysia/issues/843) Resolve does not work with aot: false

# 1.1.16 - 23 Sep 2024

Bug fix:

- separate between `createStaticHandler` and `createNativeStaticHandler` for maintainability
- performance degradation using inline fetch on text static response and file

# 1.1.15 - 23 Sep 2024

Bug fix:

- `createStaticResponse` unintentionally mutate `set.headers`

# 1.1.14 - 23 Sep 2024

Feature:

- add auto-completion to `Content-Type` headers

Bug fix:

- exclude file from Bun native static response until Bun support
- set 'text/plain' for string if no content-type is set for native static response

# 1.1.13 - 18 Sep 2024

Feature:

- [#813](https://github.com/elysiajs/elysia/pull/813) allow UnionEnum to get readonly array by @BleedingDev

Bug fix:

- [#830](https://github.com/elysiajs/elysia/issues/830) Incorrect type for ws.publish
- [#827](https://github.com/elysiajs/elysia/issues/827) returning a response is forcing application/json content-type
- [#821](https://github.com/elysiajs/elysia/issues/821) handle "+" in query with validation
- [#820](https://github.com/elysiajs/elysia/issues/820) params in hooks inside prefixed groups are incorrectly typed never
- [#819](https://github.com/elysiajs/elysia/issues/819) setting cookie attribute before value cause cookie attribute to not be set
- [#810](https://github.com/elysiajs/elysia/issues/810) wrong inference of response in afterResponse, includes status code

# 1.1.12 - 4 Sep 2024

Feature:

- setup provenance publish
- [#808](https://github.com/elysiajs/elysia/pull/808) add UnionEnum type with JSON schema enum usage
- [#807](https://github.com/elysiajs/elysia/pull/807) add closeActiveConnections to Elysia.stop()

Bug fix:

- [#808](https://github.com/elysiajs/elysia/pull/808) ArrayString type cast as Object instead of Array
- config.nativeStaticResponse is not defined

# 1.1.11 - 1 Sep 2024

Feature:

- native Bun static response
    - can be disabled by setting `app.config.nativeStaticResponse = false`
- [#93](https://github.com/elysiajs/elysia/issues/93) export TypeSystemPolicy
- [#752](https://github.com/elysiajs/elysia/issues/752) tye coercion on dynamic mode

Bug fix:

- [#332](https://github.com/elysiajs/elysia/issues/332) mount() does not preserve body when fetching through http server
- Using as('plugin') cast cause derive key to be unknown

# 1.1.10 30 Aug 2024

Bug fix:

- incorrect named export 'fasti-querystring' to 'fast-querystring'

# 1.1.9 - 28 Aug 2024

Change:

- getter fields no longer stringified to JSON by default on returning response

Bug fix:

- [#796](https://github.com/elysiajs/elysia/issues/796) ValueClone: Unable to clone value after 1.1.8 update
- [#795](https://github.com/elysiajs/elysia/issues/795) Broken Dates after 1.1.8 update
- [#793](https://github.com/elysiajs/elysia/issues/793) Unable to delete property. t.File()

# 1.1.8 - 27 Aug 2024

Feature:

- [#748](https://github.com/elysiajs/elysia/issues/748) add standardHostname config

Bug fix:

- [#787](https://github.com/elysiajs/elysia/issues/787) [#789](https://github.com/elysiajs/elysia/issues/789) [#737](https://github.com/elysiajs/elysia/issues/737) Unexpected TypeError on NODE_ENV=production in mapValueError
- [#793](https://github.com/elysiajs/elysia/issues/793) unable to delete property t.File()
- [#780](https://github.com/elysiajs/elysia/issues/780) error from sending empty body multipart/form-data
- [#779](https://github.com/elysiajs/elysia/issues/779) custom errors thrown in onRequest are not usable when caught in onError
- [#771](https://github.com/elysiajs/elysia/issues/771) error from body-parser when sent Content-Type header without body
- [#679](https://github.com/elysiajs/elysia/issues/679) plugin registered by async inline function don't work
- [#670](https://github.com/elysiajs/elysia/issues/670) support for classes and getter fields

# 1.1.7 - 19 Aug 2024

Bug fix:

- `parseQuery` is not parsing array on body

Change:

- rename `parseQuery` to `parseQueryFromURL`
- export fast-querystring.js path

# 1.1.6 - 12 Aug 2024

Feature:

- [#763](https://github.com/elysiajs/elysia/pull/763) add hide in detail to hide route from OpenAPI/swagger
- add streaming support for fetch proxy

Bug fix:

- [#776](https://github.com/elysiajs/elysia/issues/776) custom errors throw in onRequest do not get proper code set in onError

# 1.1.5 - 2 Aug 2024

Feature:

- refactor fastQuerystring using switch and bitwise flag

Bug fix:

- sucrose: invalid separateFunction on minified async function
- [#758](https://github.com/elysiajs/elysia/issues/758) guard doesn't apply cookie schema

# 1.1.4 - 23 Jul 2024

Feature:

- [#718](https://github.com/elysiajs/elysia/pull/718) implement normalization support for class instances with getter functions

Bug fix:

- removeColonAlias accidentally slice -2 end index for last parameter
- [#726](https://github.com/elysiajs/elysia/pull/726) lazy instantiation of `stringToStructureCoercions`
- [#750](https://github.com/elysiajs/elysia/issues/750) Cookie: Right side of assignment cannot be destructured
- [#749](https://github.com/elysiajs/elysia/issues/749) Query params following an array query are parsed as array items
- [#751](https://github.com/elysiajs/elysia/issues/751) Dynamic mode response failed if null or undefined value is returned
- [#741](https://github.com/elysiajs/elysia/issues/741) stream stringify object

# 1.1.3 - 17 Jul 2024

Change:

- sucrose: exact inference name
- use `mapResponse` instead of `mapCompactResponse` for stream
    - [#727](https://github.com/elysiajs/elysia/issues/727)
- defers first stream execution before returning response
    - [#729](https://github.com/elysiajs/elysia/issues/729)
- [#722](https://github.com/elysiajs/elysia/issues/722) derive context is not passed to onError

Bug fix:

- `onError` with scope not being able to infer context type

# 1.1.2 - 16 Jul 2024

Bug fix:

- [#724](https://github.com/elysiajs/elysia/issues/724), [bun#12594](https://github.com/oven-sh/bun/issues/12594) sucrose: possibly fix `bun build --compile` not being able to infer first, and last context parameter
- derive is being override by resolve in certain function
    - [#722](https://github.com/elysiajs/elysia/issues/722) Type error with global `app.derive` followed by onError
- params on `onError` is now `{ [key in string]: string }` instead of `never`
- [#721](https://github.com/elysiajs/elysia/issues/721) unexpected isContextPassToFunction: minified whitespace of arrow function causing inaccurate separateFunction

# 1.1.1 - 16 Jul 2024

Breaking Change:

- parse query as `string` instead of `string | string[]` unless specified

# 1.1.0 - 16 Jul 2024

Feature:

- Trace v2
- Normalization is on by default
- Data type coercion
- Guard as, bulk as cast
- Response status coercion
- Optional path parameter
- Generator response stream

Breaking Change:

- Parse value as string for all validators unless explicitly specified.
    - See [50a5d92](https://github.com/elysiajs/elysia/commit/50a5d92ea3212c5f95f94552e4cb7d31b2c253ad), [44bf279](https://github.com/elysiajs/elysia/commit/44bf279c3752c6909533d19c83b24413d19d27fa).
    - Remove objects auto-parsing in query unless explicitly specified via query
        - Except query string as defined in RFC 3986, TLDR; query string could be either string or array of string.
- Rename `onResponse` to `onAfterResponse`
- [Internal] Remove $passthrough in favor of toResponse
- [Internal] UnwrapRoute type now always resolve with status code

Improvement:

- Add auto-complete for `set.headers`
- Add `server` property
- `onError` supports array function
- Parse query object with and without schema
- Sucrose: improve isContextPassToFunction, and extractMainParameter stability
- Add `replaceSchemaType`
- Add `route` to `context`
- Optimize recursive MacroToProperty type
- Parse query array and object
- Optimize code path for `composeGeneralHandler`
- Add debug report on compiler panic
- Reduce memory usage of route registration ~36% on large codebase
    - Reduce compilation code path
    - Remove trace inference
    - Reduce router compilation code path
    - removing route handler compilation cache (st${index}, stc${index})
- Add undefined union to cookie in case if cookie is not present
- Optimize response status resolve type inference

Change:

- Deprecated `ObjectString` for parsing array
- Using `Cookie<unknown>` instead of `Cookie<any>` if schema is not defined
- Remove prototype poluation from hook
- remove static analysis for query name
- remove query replace '+' in favor removing static query analysis
- mapResponse is now called in error event
- reconcilation decorator in type level

Bug fix:

- Normalize headers accidentally use query validator check instead
- `onError` missing trace symbol
- Headers validator compilation is not cached
- Deduplicate macro propagation
- Websocket in nested group now work
- Error response is not check unless successful status code is provided

# 1.0.27 - 2 Jul 2024

Bug fix:

- [#640](https://github.com/elysiajs/elysia/issues/640) Unable to access root level macros in plugins
- [#606](https://github.com/elysiajs/elysia/issues/606) Object encoding in query parameters

# 1.0.26 - 30 Jun 2024

Bug fix:

- mapResponse is not called on beforeHandle, and afterHandle

# 1.0.25 - 21 Jun 2024

Bug fix:

- type is resolved as `File` if `@types/bun` is not installed when using with Eden Treaty

# 1.0.24 - 18 Jun 2024

Bug fix:

- `derive`, `resolve` support void return
- [#677](https://github.com/elysiajs/elysia/issues/677) Query params validation for array of string fail

# 1.0.23 - 9 Jun 2024

Feature:

- add `toResponse` for mapping custom response
- [#606](https://github.com/elysiajs/elysia/issues/606) Object encoding in query parameters

Bug fix:

- [#654](https://github.com/elysiajs/elysia/pull/654) set correct normalization behavior for addtional properties
- [#649](https://github.com/elysiajs/elysia/pull/649) cookie decode value might be null
- [#664](https://github.com/elysiajs/elysia/issues/664) "default" option is not being applied on validation
- [#656](https://github.com/elysiajs/elysia/issues/656) ctx.query doesn't work in some case
    - set forceDynamicQuery to true by default
- [#658](https://github.com/elysiajs/elysia/issues/658) aot does not recognize the use of ctx.body within a try catch
- [#630](https://github.com/elysiajs/elysia/issues/630) accessing ctx.query directly breaks the object

# 1.0.22 - 23 May 2024

Breaking Change:

- set default cookie path to `/`

Feature:

- add `form` utility for returning explicit formdata
- add object with image to return as `formdata`

Bug fix:

- return `Bun.file` by specifying `t.File()` and `t.Object({ any: t.File() })` as a response

# 1.0.21 - 21 May 2024

Breaking Change:

- `t.type({ error })` now accepts `(error: ({ type, validator, value, errors }) => unknown)` instead of `(error: (type, validator, value) => unknown)`

Improvement:

- `t.type({ error })` accepts `string | number | boolean | Object` instead of `string`
- `t.type({ error })` return `string | number | boolean | Object | void` instead of `string`
- add `errors: ValueError[]` to `t.type({ error({ errors }) {} })`

Bug fix:

- [#644](https://github.com/elysiajs/elysia/issues/644) redirect doesn't work with `aot: false`
- [#641](https://github.com/elysiajs/elysia/issues/641) cookie schema validation doesn't work with `aot: true`
- [#615](https://github.com/elysiajs/elysia/issues/615) highlight derive and resolve when using `onError`

# 1.0.20 - 13 May 2024

Bug fix:

- macro is not inherits inside group

# 1.0.19 - 13 May 2024

Bug fix:

- remove set.clone spread operator for mapping Response

# 1.0.18 - 11 May 2024

Feature:

- add support for partitioned cookie

Bug fix:

- recursive MacroToProperty type on unknown macro

# 1.0.17 - 9 May 2024

Improvement:

- add context.url to get full URL string (including query)
- reduce query parsing instruction

# 1.0.16 - 2 May 2024

Bug fix:

- [ratelimit#28](https://github.com/rayriffy/elysia-rate-limit/issues/28) trace hang when using server-timing with rate-limit plugin

# 1.0.15 - 27 Apr 2024

Feature:

- add `redirect` function to `Context`

Improvement:

- sucrose: remove unreachable query bracket check, reduce bracket instruction
- sucrose: query accessor keyword check at initialization instead of in loop
- sucrose: remove accessor check
- sucrose: skip query check for immediate return

Change:

- sucrose: add `isArrowReturn` to `separateFunction`
- sucrose: skip inference queries check if `query` is not found

Change:

- allow custom parser when `type` is specified
- add `contentType` to context
- soft deprecate `contentType` as 2nd `parse` parameter

Bug fix:

- [#622](https://github.com/elysiajs/elysia/issues/622) sucrose: mistake cookie for query
- duplicate format found
- using `parse`, `type`, `body` generate invalid syntax

# 1.0.14 - 22 Apr 2024

Improvement:

- [#596](https://github.com/elysiajs/elysia/pull/596) account for 20x response status schemas for type safety

Bug fix:

- [#615](https://github.com/elysiajs/elysia/issues/615)
- [588](https://github.com/elysiajs/elysia/issues/588) separate async derive/resolve function doesn't get await
- primitive thrown result in invalid type

# 1.0.12 - 5 Apr 2024

Improvement:

- export `InferContext` and `InferHandler`

Bug fix:

- remove accidental `console.log` in `compile`

# 1.0.12 - 5 Apr 2024

Feature:

- add `InferContext`

Bug fix:

- returning null with response validation cause error

# 1.0.11 - 2 Apr 2024

Bug fix:

- possibly fix for "Duplicate type kind 'Files' detected"
- add ajv-formats
- [#562](https://github.com/elysiajs/elysia/pull/575) %26 (&) to be interpreted as & (query separator)

# 1.0.10 - 30 Mar 2024

Bug fix:

- [ServerTiming#1](https://github.com/elysiajs/elysia-server-timing/issues/1) late beforeHandle on set trace inference doesn't produce exit instruction

# 1.0.9 - 25 Mar 2024

Feature:

- `Elysia.config.detail` constructor
- shorthand `Elysia.tags` to constructor, `LocalHook`
- guard inherits detail

Bug fix:

- inference link on `precompile: false` creating unnecessary instruction

# 1.0.8 - 25 Mar 2024

Feature:

- [#562](https://github.com/elysiajs/elysia/pull/562) add `normalize` config

Improvement:

- Scope cookie instruction to route level instead of global config
- [#557](https://github.com/elysiajs/elysia/pull/557) cache tsc buildinfo for running faster
- [#551](https://github.com/elysiajs/elysia/pull/551) use AnyElysia instead of inline Elysia<any>

Bug fix:

- [#564](https://github.com/elysiajs/elysia/pull/564) Fixing "ReadableStream is locked"
- [#552](https://github.com/elysiajs/elysia/pull/552) fix: shift promise in PromiseGroup even when rejected

# 1.0.7 - 20 Mar 2024

Feature:

- add Elysia.propagate to propagate hook type from 'local' to 'scoped'

Improvement:

- remove function.$elysia
- remove function extension

Bug fix:

- duplicate macro call
- [#548](https://github.com/elysiajs/elysia/issues/548) additional case for "accessing all query params using property name (ctx.query) doesn't work anymore"
- [#599](https://github.com/elysiajs/elysia/issues/559) plugin with scoped settings not functioning correctly

# 1.0.6 - 20 Mar 2024

Bug fix:

- inline function doesn't propagate correctly on type level

# 1.0.5 - 19 Mar 2024

Improvement:

- using regex for date pattern matching before using new Date validation
- using tsc to emit declaration file instead of tsup
- add `mapResponse` to MacroManager

Bug fix:

- Ephemeral and Volatile type isn't recognize by MacroManager
- inline guard cookie doesn't apply to local instance

# 1.0.4 - 18 Mar 2024

Improvement:

- resolve, derive soundness

# 1.0.3 - 18 Mar 2024

Improvement:

- Reduce instruction for static resource

Bug fix:

- Fix returning mulitple status code using `error` doesn't accept the response

# 1.0.2 - 18 Mar 2024

Feature:

- add `scoped` support for `derive` and `resolve`

Improvement:

- Type soundness
- type inference performance improvement

# 1.0.1 - 18 Mar 2024

Improvement:

- `mapHandler` now check passthrough once instead of twice
- exclude return type of`ELYSIA_RESPONSE` type from `derive` and `resolve`
- throw error if `error` is return in `derive` and `resolve`
- handle `return error` on `transform`
- [#502](https://github.com/elysiajs/elysia/pull/502) merge response schema from parent scope

Bug fix:

- explicit `type: 'json'` with body schema throw unexpected `body.Check` is not a function
- [#549](https://github.com/elysiajs/elysia/pull/549) await the .modules of nested Elysia instances
- [#548](https://github.com/elysiajs/elysia/issues/548) Accessing all query params using property name (ctx.query) doesn't work anymore

# 1.0.0 - 16 Mar 2024

Improvement:

- fine-grained reactive cookie
- using single source of truth for cookie
- macro support for websocket
- add `mapResolve`
- add `{ as: 'global' | 'scoped' | 'local' }` to lifecycle event
- add ephemeral type
- inline `error` to handler
- inline `error` has auto-completion and type checking based on status code
- handler now check return type of `error` based on status code
- utility `Elysia._types` for types inference
- [#495](https://github.com/elysiajs/elysia/issues/495) Provide user friendly error for failed parse
- handler now infers return type for error status for Treaty
- `t.Date` now allow stringified date
- improves type test case
- add test case for all life-cycle
- resolve, mapResolve, derive, mapDerive use ephemeral type to scope down accurately
- inference query dynamic variable

Breaking Change:

- [#513](https://github.com/elysiajs/elysia/issues/513) lifecycle is now local first

Change:

- group private API property
- move `Elysia.routes` to `Elysia.router.history`
- detect possible json before return
- unknown response now return as-is instead of JSON.stringify()
- change Elysia validation error to JSON instead of string
- static content evalute hook JIT instead of AOT

Bug fix:

- [#466](https://github.com/elysiajs/elysia/issues/466) Async Derive leaks request context to other requests if `aot: true`
- [#505](https://github.com/elysiajs/elysia/issues/505) Empty ObjectString missing validation inside query schema
- [#503](https://github.com/elysiajs/elysia/issues/503) Beta: undefined class when using decorate and derive
- onStop callback called twice when calling .stop
- mapDerive now resolve to `Singleton['derive']` instead of `Singleton['store']`
- `ValidationError` doesn't return `content-type` as `application/json`
- validate `error(status, value)` validate per status
- derive/resolve always scoped to Global
- duplicated onError call if not handled
- [#516](https://github.com/elysiajs/elysia/issues/516) server timing breaks beforeHandle guards
- cookie.remove() doesn't set correct cookie path

# 0.8.17 - 12 Feb 2024

Feature:

- [#474](https://github.com/elysiajs/elysia/pull/474) Numeric Cookie with length >= 16 cant be parsed to number
- [#476](https://github.com/elysiajs/elysia/pull/476) Using a query key that contains a hyphen or a dot raises a SyntaxError
- [#460](https://github.com/elysiajs/elysia/pull/460)
    - [#458](https://github.com/elysiajs/elysia/pull/458) Multiple scoped plugins do not register routes
    - [#457](https://github.com/elysiajs/elysia/pull/457) Elysia arguments scoped and prefix do not work at the same time

Change:

- [#472](https://github.com/elysiajs/elysia/pull/472) Move documentation issue template to documentation repository

# 0.8.16 - 6 Feb 2024

Feature:

- [#448](https://github.com/elysiajs/elysia/pull/448) BooleanString - @bogeychan

Bug fix:

- [#451](https://github.com/elysiajs/elysia/pull/464) handle spread operator use on possible null or undefined
- [#460](https://github.com/elysiajs/elysia/pull/460)
    - [#457](https://github.com/elysiajs/elysia/pull/457) scoped plugin instances now respect the prefix property
    - [#458](https://github.com/elysiajs/elysia/pull/458) adding a second scoped plugin does not unmount the route handler of a previously added scoped instance anymore.

# 0.8.15 - 30 Jan 2024

Bug fix:

- [#451](https://github.com/elysiajs/elysia/issues/451) macro does not run when it should (macro deduplication)
- [#450](https://github.com/elysiajs/elysia/issues/450) Local hook parse doesn't get executed with `aot: false`

# 0.8.14 - 26 Jan 2024

Bug fix:

- types are missing in `exports.*`
- [#441](https://github.com/elysiajs/elysia/issues/441) Vite doesn't get bundle without main

# 0.8.13 - 26 Jan 2024

Bug fix:

- types is not import
- bun build regression on export \* from '@sinclair/typebox/system'
- update memoirist to use mjs

# 0.8.12 - 26 Jan 2024

Change:

- using .mjs for es module

# 0.8.11 - 26 Jan 2024

Change:

- using tsup instead of swc
- [#441](https://github.com/elysiajs/elysia/issues/441) remove nanoid, using web crypto randomInt instead

Bug fix:

- [#446](https://github.com/elysiajs/elysia/pull/446) numeric string check to use Number instead of parseInt
- [#445](https://github.com/elysiajs/elysia/pull/445) empty body custom response when set.headers is empty

# 0.8.10 - 24 Jan 2024

Bug fix:

- [#440](https://github.com/elysiajs/elysia/pull/440) query params with + sign did not get converted
- [#433](https://github.com/elysiajs/elysia/pull/433) remove crypto, unblock vite bundling, cloudflare worker support
- [#422](https://github.com/elysiajs/elysia/pull/422) add check for instanceof if constructor.name doesn't match

# 0.8.9 - 11 Jan 2024

Bug fix:

- macro panic

# 0.8.8. - 2 Jan 2024

Bug fix:

- Add TypeBox back to Bun bundle

# 0.8.7 - 1 Jan 2024

Improvement:

- [#385](https://github.com/elysiajs/elysia/issues/385) If error is instanceof Response, respond with it

Bug fix:

- onRequest doesn't early return
- handle thrown error function
- [#373](https://github.com/elysiajs/elysia/issues/373) cookie is not set when File is return
- [#379](https://github.com/elysiajs/elysia/issues/379) WebSocket: Sending a space character ' ' receives 0
- [#317](https://github.com/elysiajs/elysia/issues/317) Exclude TypeBox from bundling

# 0.8.6. - 29 Dec 2023

Bug fix:

- body without default value thrown Object.assign error

# 0.8.5. - 27 Dec 2023

Bug fix:

- Bun entry point

# 0.8.4. - 27 Dec 2023

Bug fix:

- macro caused an Object.entries cannot be undefined
- `mapResponse` and `afterHandle` missing decorators

# 0.8.3. - 23 Dec 2023

Bug fix:

- add early return on `isContextPassToFunction` for static content to prevent invalid regex

# 0.8.2 - 23 Dec 2023

Bug fix:

- `ctx.path` and `ctx.qi` is missing when using `onRequest`

# 0.8.1 - 23 Dec 2023

Bug fix:

- `be` is undefined when using `afterResponse` with `mapResponse`

# 0.8.0 - 23 Dec 2023

Feature:

- `headers` initialization function
- macro
- static content
- default property
- error function
- add stack trace to plugin checksum configurable by `config.analytic` (default to false)
- new life-cycle
    - `resolve`: derive after validation
    - `mapResponse`: custom response mapping

Improvement:

- lazy query reference
- add content-range header to `File` and `Blob` by default if etag is not used
- update TypeBox to 0.32
- override lifecycle response of `be` and `af`

Breaking Change:

- `afterHandle` no longer early return

Change:

- change validation response to JSON
- differentiate derive from `decorator['request']` as `decorator['derive']`
- `derive` now don't show infer type in onRequest

Bug fix:

- remove `headers`, `path` from `PreContext`
- remove `derive` from `PreContext`
- Elysia type doesn't output custom `error`
- `onStart` doesn't reflect server

# 0.7.31 - 9 Dec 2023

Improvement:

- [#345](https://github.com/elysiajs/elysia/pull/345) add font to `SchemaOptions`
- Update `@types/cookie` to `^0.6.0`

Bug fix:

- [#338](https://github.com/elysiajs/elysia/pull/338) guard sandbox did not inherit global config.
- [#330](https://github.com/elysiajs/elysia/pull/330) preserve query params for mounted handler
- [#332](https://github.com/elysiajs/elysia/pull/332) reexport TSchema from typebox
- [#319](https://github.com/elysiajs/elysia/pull/319) TypeBox Ref error when using Elysia.group()

# 0.7.30 - 5 Dec 2023

Bug fix:

- Emergency release override latest beta

# 0.7.29 - 19 Nov 2023

Bug fix:

- WebSocket params conflict with defined type
- Inherits status code on custom error

# 0.7.28 - 16 Nov 2023

Chore:

- Update `cookie` to `0.6.0`

Bug fix:

- [#314](https://github.com/elysiajs/elysia/pull/314) Unable to dereference schema with 'undefined' when using t.Ref

# 0.7.27 - 16 Nov 2023

Bug fix:

- [#312](https://github.com/elysiajs/elysia/issues/312) default params type suggestion for WebSocket
- [#310](https://github.com/elysiajs/elysia/issues/310) Preserve original hostname when using `.mount()`
- [#309](https://github.com/elysiajs/elysia/issues/309) t.RegExp doesn't work due to requiring default value
- [#308](https://github.com/elysiajs/elysia/issues/308) t.Numeric should not convert empty string to 0
- [#305](https://github.com/elysiajs/elysia/issues/305) Elysia({ scoped: true }) should still expose defined routes on type level
- [#304](https://github.com/elysiajs/elysia/issues/304) Using a hook/guard/schema with a handler function and request without body results in a "Unexpected end of JSON input"-error
- [#299](https://github.com/elysiajs/elysia/issues/299) Missing request.path parameter in .onRequest
- [#289](https://github.com/elysiajs/elysia/issues/289) Ability to localize TypeBox errors
- [#272](https://github.com/elysiajs/elysia/issues/272) onError handler has error property as undefined on Cloudflare Workers
- [#210](https://github.com/elysiajs/elysia/issues/210) t.Numeric not validating properly
- [#188](https://github.com/elysiajs/elysia/issues/188) Status codes of the error classes don't match the response through onError
- [#140](https://github.com/elysiajs/elysia/issues/140) plugin hierarchy messes up derive function in child plugin
- [#27](https://github.com/elysiajs/elysia/issues/27) Websocket definition in groups

# 0.7.26 - 15 Nov 2023

Bug fix:

- duplicated lifecycle event if using function plugin async

# 0.7.25 - 14 Nov 2023

Bug fix:

- Leaked type from `guard` callback and `group guard`

# 0.7.24 - 8 Nov 2023

Bug fix:

- add `ReadableStream` to response mapping to `mapResponse`

# 0.7.23 - 8 Nov 2023

Bug fix:

- Send `exit` status on early return with trace set

# 0.7.22 - 8 Nov 2023

Change:

- Rewrite `trace`

Bug fix:

- trace not awaiting multiple trace process
- trace hang on early `beforeHandle` return
- `afterHandle` with `trace.afterHandle` AoT cause duplicate value header

# 0.7.21 - 27 Oct 2023

Bug fix:

- [#281](https://github.com/elysiajs/elysia/pull/281) add cookie.remove options
- add `await traceDone` to early return

# 0.7.20 - 26 Oct 2023

Bug fix:

- `trace` is stuck when inherits to plugin

Improvement:

- add unit test for `mapCompactResponse`, `Passthrough`

# 0.7.19 - 25 Oct 2023

Bug fix:

- add `$passthrough` for `mapCompactResponse`

# 0.7.18 - 24 Oct 2023

Feature:

- add map handler for `ReadableStream`
- add `$passthrough` for custom property for response mapping

Bug fix:

- `.route` accept `string[]` instead of `string`

Change:

- remove `ElyEden`

# 0.7.17 - 15 Oct 2023

Feature:

- add `ElyEden`
- re-add `id` to websocket

Bug fix:

- [#255](https://github.com/elysiajs/elysia/issues/255) removeCookie sends HTTP-Header that is ignored by the Browser
- [#263](https://github.com/elysiajs/elysia/issues/263) http and websocket on same route
- [#269](https://github.com/elysiajs/elysia/pull/269) Correct handling of Buffer object

# 0.7.16 - 10 Oct 2023

Improvement:

- `t.Cookie` cookie option type
- [#253](https://github.com/elysiajs/elysia/pull/253) platform agnostic cookie
- Decorator like `state`, `decorate` and `derive`, doesn't apply to WebSocket `data`
- re-export `Static` from

# 0.7.15 - 26 Sep 2023

Change:

- Update TypeBox to 0.31.17
- [#218](https://github.com/elysiajs/elysia/pull/218) Fix [#213](https://github.com/elysiajs/elysia/pull/213) prepend async redefined routes (partial fix)
- Using set `onRequest` doesn't set headers and status on empty error handler

# 0.7.14 - 26 Sep 2023

Bug fix:

- Make `t.Files` parameter optional
- model remap now using `TSchema` instead of literal type for creating type abstraction

# 0.7.13 - 25 Sep 2023

Improvement:

- Using listener instead of microtick to handle `trace.set`
- Set default cookie path to '/'

Bug fix:

- Duplicate group path when hook is provided

# 0.7.12 - 23 Sep 2023

Bug fix:

- Handle cookie expire time
- Set default value of config.cookie.path to '/'

# 0.7.11 - 23 Sep 2023

Improvement:

- Skip cookie validation if schema is empty object

Bug fix:

- Accept cookie property from constructor when schema is not defined

# 0.7.10 - 23 Sep 2023

Bug fix:

- handle FFI object in deepMerge, fix Prisma

# 0.7.9 - 23 Sep 2023

Bug fix:

- async instance cause config to be undefined

# 0.7.8 - 23 Sep 2023

Bug fix:

- async instance cause type conflict

# 0.7.7 - 22 Sep 2023

Bug fix:

- [#210](https://github.com/elysiajs/elysia/issues/210) `t.Numeric` allowing plain `String`
- `t.ObjectString` allowing plain `String`
- [#209](https://github.com/elysiajs/elysia/issues/209) `t.MaybeEmpty` tolerate `null` and `undefined`
- [#205](https://github.com/elysiajs/elysia/issues/205) WebSocket routes not working in plugins
- [#195](https://github.com/elysiajs/elysia/pull/195), [#201](https://github.com/elysiajs/elysia/pull/201) allow WebSocket destructuring

# 0.7.6 - 21 Sep 2023

Bug fix:

- Separate return type by status

# 0.7.5 - 21 Sep 2023

Bug fix:

- inject derive to `GraceHandler`

# 0.7.4 - 21 Sep 2023

Bug fix:

- check for class-like object
- add `GraceHandler` to access both `app` and `context`

# 0.7.3 - 21 Sep 2023

Bug fix:

- resolve 200 by default when type is not provided

# 0.7.2 - 20 Sep 2023

Bug fix:

- decorator and store is resolved as `undefined` in `onError` hook
- deepMerge with Module object
- Retain comment in `.d.ts`

# 0.7.1 - 20 Sep 2023

Bug Fix:

- Class property is removed when calling deepMerge

# 0.7.0 - 20 Sep 2023

Feature:

- rewrite type
- rewrite Web Socket
- add mapper method
- add affix, prefix, suffix
- trace
- typeBox.Transfom
- rewrite Type.ElysiaMeta to use TypeBox.Transform
- new type:
    - t.Cookie
    - t.ObjectString
    - t.MaybeEmpty
    - t.Nullable
- add `Context` to `onError`
- lifecycle hook now accept array function
- true encapsulation scope

Improvement:

- static Code Analysis now support rest parameter
- breakdown dynamic router into single pipeline instead of inlining to static router to reduce memory usage
- set `t.File` and `t.Files` to `File` instead of `Blob`
- skip class instance merging
- handle `UnknownContextPassToFunction`
- [#157](https://github.com/elysiajs/elysia/pull/179) WebSocket - added unit tests and fixed example & api by @bogeychan
- [#179](https://github.com/elysiajs/elysia/pull/179) add github action to run bun test by @arthurfiorette

Breaking Change:

- remove `ws` plugin, migrate to core
- rename `addError` to `error`

Change:

- using single findDynamicRoute instead of inlining to static map
- remove `mergician`
- remove array routes due to problem with TypeScript

Bug fix:

- strictly validate response by default
- `t.Numeric` not working on headers / query / params
- `t.Optional(t.Object({ [name]: t.Numeric }))` causing error
- add null check before converting `Numeric`
- inherits store to instance plugin
- handle class overlapping
- [#187](https://github.com/elysiajs/elysia/pull/187) InternalServerError message fixed to "INTERNAL_SERVER_ERROR" instead of "NOT_FOUND" by @bogeychan
- [#167](https://github.com/elysiajs/elysia/pull/167) mapEarlyResponse with aot on after handle

# 0.6.24 - 18 Sep 2023

Feature:

- [#149](https://github.com/elysiajs/elysia/pulls/149) support additional status codes in redirects

Improvement:

- [#157](https://github.com/elysiajs/elysia/pulls/157) added unit tests and fixed example & api

Bug fix:

- [#167](https://github.com/elysiajs/elysia/pulls/167) mapEarlyResponse with aot on after handle
- [#160](https://github.com/elysiajs/elysia/pulls/160) typo in test suite name
- [#152](https://github.com/elysiajs/elysia/pulls/152) bad code in Internal server error class

# 0.6.23 - 12 Sep 2023

Bug fix:

- Maximum callstack for duplicated deep class / object
- [#121](https://github.com/elysiajs/elysia/issues/121) Cannot use PrismaClient in .decorate or .state

# 0.6.22 - 11 Sep 2023

Bug fix:

- Remove `const` and `RemoveDeepWritable` from decorate to allow function call

# 0.6.21 - 10 Sep 2023

Feature:

- [#112](https://github.com/elysiajs/elysia/issues/112) Route arrays

# 0.6.20 - 9 Sep 2023

Bug fix:

- [#107](https://github.com/elysiajs/elysia/issues/107) Elysia handler local hooks not recognizing registered errors on app instance

# 0.6.19 - 7 Sep 2023

Bug fix:

- Inherits state and error from plugin instance

# 0.6.18 - 5 Sep 2023

Improvement:

- Automatically parse File to `Files` if set

# 0.6.17 - 4 Sep 2023

Bug fix:

- [#98](https://github.com/elysiajs/elysia/issues/98) Add context.set.cookie to accept array of string
- [#92](https://github.com/elysiajs/elysia/pull/92) WebSocket beforeHandle unable to access plugins / state / derive's

# 0.6.16 - 1 Sep 2023

Bug fix:

- inherits `onError` lifecycle from plugin instance

# 0.6.15 - 31 Aug 2023

Bug fix:

- inherits `set` if `Response` is returned

# 0.6.14 - 28 Aug 2023

Bug fix:

- deduplicate plugin via global model
- duplicated life-cycle
- top-down plugin deduplication
- plugin life-cycle leak on new model
- add `Elysia.scope` to contain lifecycle, store, and decorators

# 0.6.13 - 28 Aug 2023

Bug fix:

- make this.server.reload optional to make Node compatability work
- duplicate path name when using prefix config with group
- don't filter local event inside new plugin model group
- Remove post.handler in return

# 0.6.12 - 26 Aug 2023

Bug fix:

- Make this.server.reload optional to make Node compatability work

# 0.6.11 - 16 Aug 2023

Bug fix:

- [#86](https://github.com/elysiajs/elysia/issues/86) Group prefix repeating on inline function callback
- [#88](https://github.com/elysiajs/elysia/issues/88), onResponse hooks validation return non 400

# 0.6.10 - 13 Aug 2023

Bug fix:

- Query is set to pathname when ? not presented in dynamic mode

# 0.6.9 - 11 Aug 2023

Bug fix:

- Derive not working on dynamic mode

# 0.6.8 - 11 Aug 2023

Bug fix:

- append routes on dynamic mode

# 0.6.7 - 11 Aug 2023

Bug fix:

- use: Plugin type inference

# 0.6.6 - 11 Aug 2023

Bug fix:

- Collide Elysia.prefix on other methods

# 0.6.5 - 11 Aug 2023

Bug fix:

- Collide Elysia.prefix type

# 0.6.4 - 11 Aug 2023

Bug fix:

- Collide Elysia.prefix type
- Add skip group with prefix instance see [#85](https://github.com/elysiajs/elysia/pull/85)

# 0.6.3 - 8 Aug 2023

Bug fix:

- resolve .code and [ERROR_CODE]

# 0.6.2 - 8 Aug 2023

Change:

- Add **ErrorCode** symbol

Bug fix:

- Inline guard hook
- Error code not handled
- Set default query to {} when presented

# 0.6.1 - 6 Aug 2023

Improvement:

- Drop usage of `node:process` to support Cloudflare Worker

# 0.6.0 - 6 Aug 2023

Feature:

- Introducing Dynamic Mode (aot: false)
- Introducing `.mount`
- Introducing `.error` for handling Strict Error Type
- Plugin checksum for plugin deduplication
- Add `.onResponse`

Improvement:

- TypeBox 0.30
- AfterHandle now automatically maps the value
- Using Bun Build for targeting Bun
- Support Cloudflare worker with Dynamic Mode (and ENV)

Change:

- Moved registerSchemaPath to @elysiajs/swagger

# 0.6.0-alpha.4

Feature:

- Add `addError` to declaratively add Error to scope
- Add `afterHandle` now can return a literal value instead of limited to only `Response`

# 0.6.0-alpha.3 - 29 Jul 2023

Feature:

- Introduce `.mount`
- Add dynamic mode for TypeBox
- Add $elysiaChecksum to deduplicate lifecycle event
- Add $elysiaHookType to differentiate between global and local hook in `use`

Fix:

- Deduplication of plugin's lifecycle (see $elysiaHookType)

Change:

- Using Bun Build for target Bun

Breaking Change:

- [Internal] refactored `getSchemaValidator`, `getResponseSchemaValidator` to named parameters
- [Internal] moved `registerSchemaPath` to `@elysiajs/swagger`

# 0.6.0-alpha.2

Feature:

- [Internal] Add qi (queryIndex) to context
- Add `error` field to Elysia type system for adding custom error message

# 0.6.0-alpha.1

Feature:

- [Internal] Add support for accessing composedHandler via routes

# 0.6.0-alpha.0

Feature:

- Dynamic mode for Cloudflare Worker
- Support for registering custom error code
- Using `loosePath` (by default), and add `config.strictPath
- Support for setting basePath
- Recursive path typing

Improvement:

- Slighty improve type checking speed

Bug Fix:

- recursive schema collision causing infinite type

Breaking Change:

- Remove Elysia Symbol (Internal)

# 0.5.25 - 25 Jul 2023

Bug fix:

- ws resolve type to undefined instead of unknown cause unexpected type mismatched when not provided

# 0.5.24 - 22 Jul 2023

Bug fix:

- [#68](https://github.com/elysiajs/elysia/issues/68) invalid path params when using numeric

# 0.5.23 - 20 Jul 2023

Bug fix:

- [#68](https://github.com/elysiajs/elysia/issues/68) invalid optional query params when using numeric

# 0.5.22 - 9 Jul 2023

Bug fix:

- update onAfterHandle to be Response only

# 0.5.20 - 23 Jun 2023

Bug fix:

- async fn on Static Code Analysis

# 0.5.19 - 19 Jun 2023

Bug fix:

- optimize `ws` plugin type

# 0.5.18 - 11 Jun 2023

Bug fix:

- `mapEarlyResponse` is missing on request

# 0.5.17 - 7 Jun 2023

Improvement:

- Respect explicit body type first
- `mapCompactResponse` on `null` or `undefined` type

Bug fix:

- Mapped unioned type on Static Code Analysis
- `form` is `undefined` when using parsing `formData`

# 0.5.16 - 5 Jun 2023

Improvement:

- Respect inner scope of lifecycle first
- Add type support for local `afterHandle`

Bug fix:

- `onAfterHandler` cause response to mutate on void

# 0.5.15 - 4 Jun 2023

Improvement:

- Map CommonJS module in package.json

# 0.5.14 - 4 June 2023

Improvement:

- Using tsc to compile CommonJS instead of SWC to support `module.exports` syntax

# 0.5.13 - 4 June 2023

Bug fix:

- Add loosen type for onError's code for defying custom error status

# 0.5.12 - 3 June 2023

Bug fix:

- Multiple onRequest cause error

# 0.5.11 - 31 May 2023

Improvement:

- Experimental basic support for Static Code Analysis in Nodejs

# 0.5.10 - 31 May 2023

Bug fix:

- h is undefined when using headers in Node environment
- Update Memoirist to 0.1.4 to support full CommonJS

# 0.5.9 - 30 May 2023

Improvement:

- Add content-type support for 'none', 'arrayBuffer' / 'application/octet-stream'
- Add type support type registration of wildcard params
- Add support for 'config.basePath'

# 0.5.8 - 27 May 2023

Improvement:

- Add support for returning a class instance

# 0.5.7 - 25 May 2023

Bug fix:

- Bun is undefined on other runtime

# 0.5.6 - 25 May 2023

Improvement:

- Using `new Response` instead of factory `Response.json`

# 0.5.5 - 25 May 2023

Improvement:

- Using request.json() to handle application/json body instead of JSON.parse(await c.text())

# 0.5.4 - 25 May 2023

Improvement:

- Add Static Code Analysis for conditional try-catch
- Reduce usage of method to accessor

# 0.5.3 - 22 May 2023

Improvement:

- Add `mapCompactResponse` for static code analysis
- Using `constructor.name` to inline object mapping
- Using single assignment for URL destructuring
- Using default map for dynamic route to remove static map label and break

Bug fix:

- Web Socket context.headers is empty [Elysia#46](https://github.com/elysiajs/elysia/issues/46)

# 0.5.2 - 16 May 2023

Improvement:

- Static Code Analysis for fallback route

Bug fix:

- Remove constant generic from `state` to be mutable

# 0.5.1 - 16 May 2023

Bug fix:

- Syntax error if multiple numeric type is set
- Prevent fallthrough behavior of switch map

# 0.5.0 - 15 May 2023

Improvement:

- Add CommonJS support for running Elysia with Node adapter
- Remove manual fragment mapping to speed up path extraction
- Inline validator in `composeHandler` to improve performance
- Use one time context assignment
- Add support for lazy context injection via Static Code Analysis
- Ensure response non nullability
- Add unioned body validator check
- Set default object handler to inherits
- Using `constructor.name` mapping instead of `instanceof` to improve speed
- Add dedicated error constructor to improve performance
- Conditional literal fn for checking onRequest iteration
- improve WebSocket type

Bug fix:

- Possible

Breaking Change:

- Rename `innerHandle` to `fetch`
    - to migrate: rename `.innerHandle` to `fetch`
- Rename `.setModel` to `.model`
    - to migrate: rename `setModel` to `model`
- Remove `hook.schema` to `hook`

    - to migrate: remove schema and curly brace `schema.type`:

    ```ts
    // from
    app.post('/', ({ body }) => body, {
    	schema: {
    		body: t.Object({
    			username: t.String()
    		})
    	}
    })

    // to
    app.post('/', ({ body }) => body, {
    	body: t.Object({
    		username: t.String()
    	})
    })
    ```

- remove `mapPathnameRegex` (internal)

# 0.5.0-beta.8 - 15 May 2023

Bug fix:

- it recompile on async

# 0.5.0-beta.7 15 May 2023

Bug fix:

- detect promise on parse
- using swc to compile to commonjs

# 0.5.0-beta.6 - 15 May 2023

Improvement:

- Improve merge schema type

# 0.5.0-beta.5 - 15 May 2023

Bug fix:

- Add support for ALL method for dynamic path
- Add support for parser in pre-compiled body

# 0.5.0-beta.4 - 15 May 2023

Bug fix:

- Use Memoirist instead of Raikiri in ws

# 0.5.0-beta.3 - 15 May 2023

Improvement:

- Static Code Analysis on derive

# 0.5.0-beta.2 - 14 May 2023

Improvement:

- Re-compile on lazy modules

# 0.5.0-beta.1 - 14 May 2023

Improvement:

- Merge nested schema type

# 0.4.14 - 2 May 2023

Fix:

- set default object handler to inherits

# 0.4.13 - 28 Apr 2023

Fix:

- emergency override experimental version

# 0.4.12 - 26 Apr 2023

Fix:

- CatchResponse to return 200 status code by default when using Eden Treaty

# 0.4.11 - 26 Apr 2023

Fix:

- response schema doesn't unwrap response type

# 0.4.10 - 25 Apr 2023

Fix:

- Update Raikiri stability

# 0.4.9 - 21 Apr 2023

Improvement:

- Add support for `parse` in websocket [#33](https://github.com/elysiajs/elysia/pull/33)

Fix:

- Inherits out-of-order `onError` life cycle in nested group
- Update Raikiri to 0.1.2 to handle mangled part

# 0.4.8 - 18 Apr 2023

Fix:

- Fix LocalHandler doesn't check single type response

# 0.4.7 - 18 Apr 2023

Improvement:

- Update Raikiri to ^1.1.0

# 0.4.6 - 10 Apr 2023

Improvement:

- perf: add static route main class
- perf: reduce `ComposedHandler` to function instead of nested object

Fix:

- `group` and `guard` shouldn't decorate a request on type-level (acceptable on run-time level for shared memory)

# 0.4.5 - 6 Apr 2023

Fix:

- Using default value check for `set.status` instead truthy value

# 0.4.4 - 6 Apr 2023

Improvement:

- using `isNotEmpty` for `mapResponse`
- pre check if `set.headers['Set-Cookie']` is array before converting to headers
- using `mapPathnameAndQueryRegEx.exec(request.url)` instead of `request.url.match(mapPathnameAndQueryRegEx)`

# 0.4.3 - 31 Mar 2023

Fix:

- Scoped decorators

# 0.4.2 - 31 Mar 2023

Improvement:

- Use constructor name for faster handler matching
- Map Promise

# 0.4.1 - 31 Mar 2023

Fix:

- remove type module from package.json

# 0.4.0 - 30 Mar 2023

Feature:

- Ahead of Time compilation
- TypeBox 0.26
- Validate response per status instead of union
- Add `if` for conditional route
- Custom Validation Error

Improvement:

- Update TypeBox to 0.26.8
- Inline a declaration for response type
- Refactor some type for faster response
- Use Typebox `Error().First()` instead of iteration
- Add `innerHandle` for returning an actual response (for benchmark)

Breaking Change:

- Separate `.fn` to `@elysiajs/fn`

# 0.3.2 - 26 Mar 2023

Fix:

- child to inhertis WebSocket plugin (https://github.com/elysiajs/elysia/issues/27)
- multiple status response does not work with the group (https://github.com/elysiajs/elysia/issues/28)

# 0.3.1 - 17 Mar 2023

Fix:

- Wildcard fallback of Raikiri

# 0.3.0 - 17 Mar 2023

Feature:

- Elysia Fn
- Suport `multipart/form-data`
- `t.File` and `t.Files` for file validation
- `schema.content` for specifying content type

Improvement:

- Add string format: 'email', 'uuid', 'date', 'date-time'
- Update @sinclair/typebox to 0.25.24
- Update Raikiri to 0.2.0-beta.0 (ei)
- Add file upload test thanks to #21 (@amirrezamahyari)
- Pre compile lowercase method for Eden
- Reduce complex instruction for most Elysia types
- Change store type to `unknown`
- Compile `ElysiaRoute` type to literal
- Optimize type compliation, type inference and auto-completion
- Improve type compilation speed
- Improve TypeScript inference between plugin registration
- Optimize TypeScript inference size
- Context creation optimization
- Use Raikiri router by default
- Remove unused function
- Refactor `registerSchemaPath` to support OpenAPI 3.0.3
- Add `error` inference for Eden
- Mark `@sinclair/typebox` as optional `peerDenpendencies`

Fix:

- Raikiri 0.2 thrown error on not found
- Union response with `t.File` is not working
- Definitions isn't defined on Swagger
- details are missing on group plugin
- group plugin, isn't unable to compile schema
- group is not exportable because EXPOSED is a private property
- Multiple cookies doesn't set `content-type` to `application/json`
- `EXPOSED` is not export when using `fn.permission`
- Missing merged return type for `.ws`
- Missing nanoid
- context side-effects
- `t.Files` in swagger is referring to single file
- Eden response type is unknown
- Unable to type `setModel` inference definition via Eden
- Handle error thrown in non permission function
- Exported variable has or is using name 'SCHEMA' from external module
- Exported variable has or is using name 'DEFS' from external module
- Possible errors for building Elysia app with `declaration: true` in `tsconfig.json`

Breaking Change:

- Rename `inject` to `derive`
- Depreacate `ElysiaRoute`, changed to inline
- Remove `derive`
- Update from OpenAPI 2.x to OpenAPI 3.0.3
- Move context.store[SYMBOL] to meta[SYMBOL]

# 0.3.0-rc.9 - 16 Mar 2023

Improvement:

- Add string format: 'email', 'uuid', 'date', 'date-time'

# 0.3.0-rc.8 - 16 Mar 2023

Fix:

- Raikiri 0.2 thrown error on not found

# 0.3.0-rc.7 - 16 Mar 2023

Improvement:

- Update @sinclair/typebox to 0.25.24
- Update Raikiri to 0.2.0-beta.0 (ei)
- Add file upload test thanks to #21 (@amirrezamahyari)

# 0.3.0-rc.6 - 10 Mar 2023

Fix:

- Union response with `t.File` is not working

# 0.3.0-rc.5 - 10 Mar 2023

Fix:

- Definitions isn't defined on Swagger
- details are missing on group plugin
- group plugin, isn't unable to compile schema
- group is not exportable because EXPOSED is a private property

# 0.3.0-rc.4 - 9 Mar 2023

Fix:

- console.log while using cookie

# 0.3.0-rc.3 - 9 Mar 2023

Breaking Change:

- Rename `inject` to `derive`

Fix:

- Multiple cookies doesn't set `content-type` to `application/json`
- `EXPOSED` is not export when using `fn.permission`

# 0.3.0-rc.2 - 7 Mar 2023

Fix:

- Missing merged return type for `.ws`

# 0.3.0-rc.1 - 7 Mar 2023

Fix:

- Missing nanoid

# 0.3.0-beta.6 - 4 Mar 2023

Fix:

- context side-effects

# 0.3.0-beta.5 - 1 Mar 2023

Improvement:

- Pre compile lowercase method for Eden

# 0.3.0-beta.3 - 27 Feb 2023

Improvement:

- ~33% faster for compiling type inference
- Reduce complex instruction for most Elysia types
- Change store type to `unknown`

Fix:

- `t.Files` in swagger is referring to single file
- Eden response type is unknown

# 0.3.0-beta.2 - 27 Feb 2023

Improvement:

- Compile `ElysiaRoute` type to literal
- Optimize type compliation, type inference and auto-completion
- Improve type compilation speed by ~3x

Fix:

- Unable to type `setModel` inference definition via Eden

Breaking Change:

- Depreacate `ElysiaRoute`, changed to inline

# 0.3.0-beta.1 - 25 Feb 2023

Fix:

- Handle error thrown in non permission function

# 0.3.0-beta.0 - 25 Feb 2023

Feature:

- Elysia Fn
- Suport `multipart/form-data`
- `t.File` and `t.Files` for file validation
- `schema.content` for specifying content type

Improvement:

- Improve TypeScript inference between plugin registration
- Optimize TypeScript inference size
- Context creation optimization
- Use Raikiri router by default
- Remove unused function
- Refactor `registerSchemaPath` to support OpenAPI 3.0.3
- Add `error` inference for Eden
- Mark `@sinclair/typebox` as optional `peerDenpendencies`

Fix:

- Exported variable has or is using name 'SCHEMA' from external module
- Exported variable has or is using name 'DEFS' from external module
- Possible errors for building Elysia app with `declaration: true` in `tsconfig.json`

Breaking Change:

- Remove `derive`
- Update from OpenAPI 2.x to OpenAPI 3.0.3
- Move context.store[SYMBOL] to meta[SYMBOL]

# 0.2.9 - 20 Feb 2023

Bug fix:

- `group` doesn't inherits `onError`

# 0.2.8 - 20 Feb 2023

Bug fix:

- `group` doesn't inherits `onError`

# 0.2.7 - 15 Feb 2023

Improvement:

- Remove `bind(this)`

# 0.2.6 - 10 Feb 2023

Feature:

- Add supports for multiple cookie

# 0.2.5 - 1 Feb 2023

Improvement:

- Minor optimization

# 0.2.4 - 1 Feb 2023

Improvement:

- Using SWC to bundle and minification
- Minor optimization

# 0.2.3 - 30 Jan 2023

Improvement:

- Update Raikiri to 0.0.0-beta.4

Change:

- Remove strictPath option and enabled by default

# 0.2.2 - 30 Jan 2023

Improvement:

- Migrate from @medley/router to Raikiri
- Minor optimization

# 0.2.0-rc.1 - 24 Jan 2023

Improvement:

- Map OpenAPI's schema detail on response
- Fix Type instantiation is excessively deep and possibly infinite
- Improve TypeScript inference time by removing recursive type in generic
- Inferred body is never instead of unknown

# 0.2.0-rc.0 - 23 Jan 2023

Feature:

- Add support for reference model via `.model`
- Add support for OpenAPI's `definitions` field

# 0.2.0-beta.2 - 22 Jan 2023

Feature:

- Add support for custom openapi field using `schema.detail`
- Add support for custom code for `response`

Improvement:

- Unioned status type for response
- Optimize TypeScript inference performance

# 0.2.0-beta.1 - 22 Jan 2023

Breaking Change:

- `onParse` now accepts `(context: PreContext, contentType: string)` instead of `(request: Request, contentType: string)`
    - To migrate, add `.request` to context to access `Request`

Feature:

- `onRequest` and `onParse` now can access `PreContext`
- Support `application/x-www-form-urlencoded` by default

Improvement:

- body parser now parse `content-type` with extra attribute eg. `application/json;charset=utf-8`

# 0.2.0-beta.0 - 17 Jan 2023

Feature:

- Support for Async / lazy-load plugin

Improvement:

- Decode URI parameter path parameter
- Handle union type correctly

# 0.1.3 - 12 Jan 2023

Improvement:

- Validate `Response` object
- Union type inference on response

# 0.1.2 - 31 Dec 2022

Bug fix:

- onRequest doesn't run in `group` and `guard`

# 0.1.1 - 28 Dec 2022

Improvement:

- Parse encoded URI on querystring
- Exclude URI fragment from querystring
- Blasphemy hack for updating Elysia server using `--hot`
- Exclude fragment on `getPath`

# 0.1.0 - 24 Dec 2022

[[Reburn](https://youtu.be/xVPDszGmTgg?t=1139)] is the first _stable_ beta release for Elysia.

Happy Christmas, wishing you happy tonight as we release the first stable release of Elysia.

With this API is now stabilized, and Elysia will focus on growing its ecosystem and plugins for common patterns.

## Eden

Introducing [Eden](https://elysiajs.com/plugins/eden.html), a fully type-safe client for Elysia server like tRPC.

A 600 bytes client for Elysia server, no code generation need, creating a fully type-safe, and auto-complete for both client and server.

See Eden in action [on Twitter](https://twitter.com/saltyAom/status/1602362204799438848?s=20&t=yqyxaNx_W0MNK9u3wnaK3g)

## The fastest

With a lot effort put into micro-optimization and re-architecture, Elysia is the fastest Bun web framework benchmarked on 24 December 2022, outperformed 2/3 category put into test.

See benchmark results at [Bun http benchmark](https://github.com/SaltyAom/bun-http-framework-benchmark)

## Improved Documentation

Elysia now have an improved documentation at [elysiajs.com](https://elysiajs.com).

Now with a proper landing page, searchable content, and revised content put into.

## Afterward

Merry Christmas, and happy new year.

As 0.1 released, we recommended to give Elysia a try and build stuff with it.

With the wonderful tools, we are happy to looking forward to see what wonderful software will you build.

---

> Fly away, let me fly away
> Never hide in dark
> Head on, start a riot
> Fly away, defying fate in my way
> Crush it
> Make it!
> Feel
> My
> Heart!

# 0.1.0.rc.10 - 21 Dec 2022

Change:

- Remove cjs format as Bun can import ESM from CJS
- Remove comment on build file, rely on .t.ds instead

# 0.1.0.rc.9 - 19 Dec 2022

Change:

- Support plugins which use `getPath`, and `mapQuery` on 0.1.0-rc.6

# 0.1.0.rc.8 - 16 Dec 2022

Improvement:

- Infers type from `group`, and `guard`

Change:

- `Elysia.handle` now only accept valid `URL`

# 0.1.0.rc.7 - 15 Dec 2022

Improvement:

- Minor optimization
- `Router.register` now returns type
- Inline default bodyParser

# 0.1.0.rc.6 - 13 Dec 2022

Fix:

- `.listen` object is now optional

# 0.1.0.rc.5 - 13 Dec 2022

Breaking Change:

- `onError` change its type:

```typescript
// Previously
onError: (error: Error, code: ErrorCode)

// Now
onError: (params: {
    error: Error
    code: ErrorCode
    set: Context['set']
}) => any
```

To migrate, add curly brace to `onError` parameters.

- `onRequest` change its type:

```typescript
// Previously
onRequest: (request: Request, store: Instance['Store']) => any

// Now
onRequest: (params: {
    request: Request,
    store: Instance['store']
    set: Context['set']
})
```

To migrate, add curly brace to `onRequest` parameters.

Feature:

- Manual patch for [bun#1435](https://github.com/oven-sh/bun/issues/1435), and unblock test suite for error handler.

# 0.1.0.rc.4 - 12 Dec 2022

Fix:

- Remove `console.log` for '\*'

# 0.1.0.rc.3 - 12 Dec 2022

Feature:

- Strict type for `SCHEMA`
- Infered type parameters for `SCHEMA`

Fix:

- Auto prefix path with `/` for non
- Fallback catch all route for registered parameter

# 0.1.0.rc.2 - 8 Dec 2022

Fix:

- skip body parsing for 'HEAD'
- missing response status on some error
- compatability for cjs
- add main fields for Bundlephobia supports
- add declaration file for both esm and cjs
- ship `src` for TypeScript support with `declare global`

# 0.1.0.rc.1 - 6 Dec 2022

Stabilized API

Feature:

- add header access to context via `context.header`

Breaking Change:

- rename `schema.header` to `schema.headers`

# 0.0.0-experimental.55 - 1 Dec 2022

Bug fix:

- `inject` now accept `Context`

# 0.0.0-experimental.54 - 1 Dec 2022

Feature:

- `derive` to creating derive state
- `inject` to decorate method based on context

# 0.0.0-experimental.53 - 24 Nov 2022

Feature:

- `.all` for registering path with any method

Improvement:

- `getSchemaValidator` now infer output type to be reusable with `@kingworldjs/trpc`

Bug fix:

- `handler.hooks` is undefined on 404

# 0.0.0-experimental.52 - 23 Nov 2022

Improvement:

- Decorators is now lazily allocate
- `.serve` now accept numberic string as port for convenient with `process.env`

# 0.0.0-experimental.51 - 22 Nov 2022

[[Just Right Slow]](https://youtu.be/z7nN7ryqU28) introduce breaking major changes of KingWorld, specific on a plugin system.

Previously, we define plugin by accepting 2 parameters, `KingWorld` and `Config` like this:

```typescript
const plugin = (app: KingWorld, config) => app

new KingWorld().use(plugin, {
	// Provide some config here
})
```

However, this has flaw by the design because:

- No support for async plugin
- No generic for type inference
- Not possible to accept 3...n parameters (if need)
- Hard/heavy work to get type inference

To fix all of the problem above, KingWorld now accept only one parameter.

A callback which return KingWorld Instance, but accept anything before that.

```typescript
const plugin = (config) => (app: KingWorld) => app

new KingWorld().use(
	plugin({
		// provide some config here
	})
)
```

This is a workaround just like the way to register async plugin before exp.51, we accept any parameters in a function which return callback of a KingWorld instance.

This open a new possibility, plugin can now be async, generic type is now possible.

More over that, decorate can now accept any parameters as it doesn't really affect any performance or any real restriction.

Which means that something like this is now possible.

```typescript
const a = <Name extends string = string>(name: Name) => (app: KingWorld) => app.decorate(name, {
    hi: () => 'hi'
})

new KingWorld()
    .use(a('customName'))
    // Retrieve generic from plugin, not possible before exp.51
    .get({ customName } => customName.hi())
```

This lead to even more safe with type safety, as you can now use any generic as you would like.

The first plugin to leverage this feature is [jwt](https://github.com/saltyaom/kingworld-jwt) which can introduce jwt function with custom namespace which is type safe.

Change:

- new `decorators` property for assigning fast `Context`

# 0.0.0-experimental.50 - 21 Nov 2022

Improvement:

- Faster router.find performance
- Faster query map performance
- Early return on not found
- Better type for `router`

Change:

- Remove `storeFactory` from router

# 0.0.0-experimental.49 - 19 Nov 2022

Bug fix:

- Conditionally return header in response

# 0.0.0-experimental.48 - 18 Nov 2022

Bug fix:

- Import Context as non-default
- TypeScript's type not infering Context

# 0.0.0-experimental.47 - 18 Nov 2022

Bug fix:

- Remove `export default Context` as it's a type
- Import Context as non-default

# 0.0.0-experimental.46 - 18 Nov 2022

Bug fix:

- Add custom response to `Blob`

# 0.0.0-experimental.45 - 18 Nov 2022

Bug fix:

- Set default HTTP status to 200 (https://github.com/oven-sh/bun/issues/1523)

# 0.0.0-experimental.44 - 18 Nov 2022

Improvement:

- Faster object iteration for setting headers
- `KingWorld` config now accept `Serve` including `SSL`

Change:

- Use direct comparison for falsey value

# 0.0.0-experimental.42 - 13 Nov 2022

Bug fix:

- Router doesn't handle part which start with the same letter

# 0.0.0-experimental.41 - 9 Nov 2022

Change:

- Internal schema now use correct OpenAPI type (KingWorld need CORRECTION 💢💢)

# 0.0.0-experimental.40 - 9 Nov 2022

Breaking Change:

- `Context` is now `interface` (non-constructable)
- `responseHeaders`, `status`, `redirect` is now replaced with `set`

    - To migrate:

    ```typescript
    // From
    app.get('/', ({ responseHeaders, status, redirect }) => {
    	responseHeaders['server'] = 'KingWorld'
    	status(401)
    	redirect('/')
    })

    // To
    app.get('/', ({ set }) => {
    	set.headers['server'] = 'KingWorld'
    	set.status = 401
    	set.redirect = '/'
    })
    ```

Improvement:

- Global `.schema` now infer type for handler
- Add JSDocs for main method with example
- `.listen` now accept `Bun.Server` as a callback function
- Response support for `FileBlob`

# 0.0.0-experimental.39 - 8 Nov 2022

Breaking Change:

- `method` is changed to `route`

Improvement:

- `LocalHook` now prefers the nearest type instead of the merge
- Merge the nearest schema first
- add `contentType` as a second parameter for `BodyParser`

Bug fix:

- Correct type for `after handle`
- Fix infinite cycling infer type for `Handler`

# 0.0.0-experimental.38 - 7 Nov 2022

Bug fix:

- Correct type for `afterHandle`

# 0.0.0-experimental.37 - 6 Nov 2022

[[Sage]](https://youtu.be/rgM5VGYToQQ) is one of the major experimental releases and breaking changes of KingWorld.

The major improvement of Sage is that it provides almost (if not) full support for TypeScript and type inference.

## Type Inference

KingWorld has a complex type of system. It's built with the DRY principle in mind, to reduce the developer's workload.

That's why KingWorld tries to type everything at its best, inferring type from your code into TypeScript's type.

For example, writing schema with nested `guard` is instructed with type and validation.
This ensures that your type will always be valid no matter what, and inferring type to your IDE automatically.
![FgqOZUYVUAAVv6a](https://user-images.githubusercontent.com/35027979/200132497-63d68331-cf96-4e12-9f4d-b6a8d142eb69.jpg)

You can even type `response` to make your that you didn't leak any important data by forgetting to update the response when you're doing a migration.

## Validator

KingWorld's validator now replaced `zod`, and `ajv` with `@sinclair/typebox`.

With the new validator, validation is now faster than the previous version by 188x if you're using zod, and 4.1x if you're using ajv adapter.

With Edge Computing in mind, refactoring to new validate dropped the unused packages and reduced size by 181.2KB.
To give you an idea, KingWorld without a validator is around 10KB (non-gzipped).

Memory usage is also reduced by almost half by changing the validator.

###### According to M1 Max running `example/simple.ts`, running exp.36 uses 24MB of memory while exp.37 use 12MB of memory

This greatly improves the performance of KingWorld in a long run.

## Changelog

Breaking Change:

- Replace `zod`, `zod-to-json-schema`, `ajv`, with `@sinclair/typebox`

Improvement:

- `use` now accept any non `KingWorld<{}, any>`
- `use` now combine typed between current instance and plugin
- `use` now auto infer type if function is inline
- `LocalHook` can now infer `params` type from path string

Change:

- `TypedSchema` is now replaced with `Instance['schema']`

# 0.0.0-experimental.36 - 4 Nov 2022

Breaking Change:

- `AfterRequestHandle` now accept (`Context`, `Response`) instead of `(Response, Context)`

Improvement:

- `.guard` now combine global and local recursively
- `.use` now inherits schema

# 0.0.0-experimental.35 - 3 Nov 2022

Bug fix:

- Remove `console.log` on failed validation

# 0.0.0-experimental.34 - 3 Nov 2022

Improvement:

- Add Ajv 8.11.0
- Error log for validation is updated to `instancePath`

# 0.0.0-experimental.33 - 3 Nov 2022

Feature:

- `.schema` for global schema validation
- `.start`, `.stop` and accept `KingWorld<Instance>` as first parameter

Improvement:

- `.guard` now auto infer type from schema to `Handler`
- scoped `.guard` now inherits hook
- `NewInstance` now inherits `InheritSchema`

Bug fix:

- Rename `afterHandle` to `onAfterHandle` to match naming convention
- Make `afterHandle` in `RegisterHook` optional
- Internal type conversion between `Hook`, `LocalHook`

# 0.0.0-experimental.32 - 2 Nov 2022

Feature:

- add `afterHandle` hook

Improvement:

- Using `WithArray<T>` to reduce redundant type

Bug fix:

- `beforeHandle` hook doesn't accept array

# 0.0.0-experimental.31 - 2 Nov 2022

Bug fix:

- Add `zod` by default

# 0.0.0-experimental.30 - 2 Nov 2022

Bug fix:

- Add `zod-to-json-schema` by default

# 0.0.0-experimental.29 - 2 Nov 2022

[Regulus]

This version introduces rework for internal architecture. Refine, and unify the structure of how KingWorld works internally.

Although many refactoring might require, I can assure you that this is for the greater good, as the API refinement lay down a solid structure for the future of KingWorld.

Thanks to API refinement, this version also introduced a lot of new interesting features, and many APIs simplified.

Notable improvements and new features:

- Define Schema, auto-infer type, and validation
- Simplifying Handler's generic
- Unifying Life Cycle into one property
- Custom Error handler, and body-parser
- Before start/stop and clean up effect

# 0.0.0-experimental.28 - 30 Oct 2022

Happy halloween.

This version named [GHOST FOOD] is one of the big improvement for KingWorld, I have been working on lately.
It has a lot of feature change for better performance, and introduce lots of deprecation.

Be sure to follow the migration section in `Breaking Change`.

Feature:

- Auto infer type from `plugin` after merging with `use`
- `decorate` to extends `Context` method
- add `addParser`, for custom handler for parsing body

Breaking Change:

- Moved `store` into `context.store`

    - To migrate:

    ```typescript
    // From
    app.get(({}, store) => store.a)

    // To
    app.get(({ store }) => store.a)
    ```

- `ref`, and `refFn` is now removed
- Remove `Plugin` type, simplified Plugin type declaration

    - To migrate:

    ```typescript
    // From
    import type { Plugin } from 'kingworld'
    const a: Plugin = (app) => app

    // To
    import type { KingWorld } from 'kingworld'
    const a = (app: KingWorld) => app
    ```

- Migrate `Header` to `Record<string, unknown>`

    - To migrate:

    ```typescript
    app.get('/', ({ responseHeader }) => {
    	// From
    	responseHeader.append('X-Powered-By', 'KingWorld')

    	// To
    	responseHeader[('X-Powered-By', 'KingWorld')]

    	return 'KingWorld'
    })
    ```

Change:

- Store is now globally mutable

Improvement:

- Faster header initialization
- Faster hook initialization

# 0.0.0-experimental.27 - 23 Sep 2022

Feature:

- Add `config.strictPath` for handling strict path

# 0.0.0-experimental.26 - 10 Sep 2022

Improvement:

- Improve `clone` performance
- Inline `ref` value
- Using object to store internal route

Bug fix:

- 404 on absolute path

# 0.0.0-experimental.25 - 9 Sep 2022

Feature:

- Auto infer typed for `params`, `state`, `ref`
- `onRequest` now accept async function
- `refFn` syntax sugar for adding fn as reference instead of `() => () => value`

Improvement:

- Switch from `@saltyaom/trek-router` to `@medley/router`
- Using `clone` instead of flatten object
- Refactor path fn for inline cache
- Refactor `Context` to class

Bug fix:

- `.ref()` throw error when accept function

# 0.0.0-experimental.24 - 21 Aug 2022

Change:

- optimized for `await`

# 0.0.0-experimental.23 - 21 Aug 2022

Feature:

- Initialial config is now available, starting with `bodyLimit` config for limiting body size

Breaking Change:

- `ctx.body` is now a literal value instead of `Promise`
    - To migrate, simply remove `await`

Change:

- `default` now accept `Handler` instead of `EmptyHandler`

Bug fix:

- Default Error response now return `responseHeaders`
- Possibly fixed parsing body error benchmark

# 0.0.0-experimental.22 - 19 Aug 2022

Breaking Change:

- context.body is now deprecated, use request.text() or request.json() instead

Improvement:

- Using reference header to increase json response speed
- Remove `body` getter, setter

Change:

- Using `instanceof` to early return `Response`

# 0.0.0-experimental.21 - 14 Aug 2022

Breaking Change:

- `context.headers` now return `Header` instead of `Record<string, string>`

Feature:

- Add status function to `Context`
- `handle` now accept `number | Serve`
- Remove `querystring` to support native Cloudflare Worker
- Using raw headers check to parse `body` type

# 0.0.0-experimental.20 - 13 Aug 2022

Feature:

- Handle error as response

# 0.0.0-experimental.19 - 13 Aug 2022

Change:

- Use Array Spread instead of concat as it's faster by 475%
- Update to @saltyaom/trek-router 0.0.7 as it's faster by 10%
- Use array.length instead of array[0] as it's faster by 4%

# 0.0.0-experimental.18 - 8 Aug 2022

Change:

- With lazy initialization, KingWorld is faster by 15% (tested on 14' M1 Max)
- Micro optimization
- Remove `set` from headers

# 0.0.0-experimental.17 - 15 Jul 2022

Change:

- Remove dependencies: `fluent-json-schema`, `fluent-schema-validator`
- Update `@saltyaom/trek-router` to `0.0.2`

# 0.0.0-experimental.16 - 15 Jul 2022

Breaking Change:

- Move `hook.schema` to separate plugin, [@kingworldjs/schema](https://github.com/saltyaom/kingworld-schema)
    - To migrate, simply move all `hook.schema` to `preHandler` instead

Change:

- Rename type `ParsedRequest` to `Context`
- Exposed `#addHandler` to `_addHandler`

# 0.0.0-experimental.15 - 14 Jul 2022

Breaking Change:

- Rename `context.responseHeader` to `context.responseHeaders`
- Change type of `responseHeaders` to `Header` instead of `Record<string, string>`
