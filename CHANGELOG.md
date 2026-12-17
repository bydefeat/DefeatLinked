# Changelog

## 1.0.1

- The `state` now lives only in the signed cookie, with its expiry: `{url}/linked-role` no longer writes to the store, so anonymous requests cannot fill it, and the callback works on any process with the same `clientSecret`. Reusing a callback still fails, since the cookie is cleared and Discord accepts each code once.
- Linking again keeps the role connection sent last, so `$setLinkedValue` no longer drops the other values and the platform username.
- `$unlinkUser` refreshes an expired token before clearing the role connection and revoking, so the connection is really cleared.
- A `429` asking to wait more than 5 seconds fails at once instead of holding the command.
- `listener` answers `400` to requests a `Request` cannot hold (`TRACE`, `GET //`) instead of a `500` reported to `onError`, and passes on only the cookie header.

## 1.0.0

First stable release. Needs `@bydefeat/defeatscript` 1.2.1 or later (a peer dependency).

- The linked roles OAuth2 flow at `{url}/linked-role` and `{url}/callback`: a one-use `state` in the store and an HMAC-signed cookie against CSRF, then the code exchange and the `userLinked` event.
- Serves itself on `port` with `node:http`, or mounts anywhere with `handle(Request)` (Bun, Deno, Hono, ...) and `listener(req, res)` (Express, `http.createServer`).
- The metadata schema (up to 5 records) from the `metadata` option, registered when it changed, or from `$registerLinkedMetadata`.
- `$setRoleConnection`, `$setLinkedValue`, `$getRoleConnection`, `$unlinkUser`, `$linkedUsers`, `$isLinked`, `$linkedUrl` and `$linkedMetadata`. Values are checked and converted for their metadata type: booleans to `1`/`0`, dates to ISO 8601, integers must be safe integers.
- User tokens are encrypted (AES-256-GCM, with a key derived from the client secret) and kept in the client's store; they are refreshed when they expire. A user who removed the app is unlinked and `userUnlinked` runs.
- Every function that writes is `admin`, so it is off in sandbox mode.
