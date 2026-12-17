<p align="center">
  <img src=".github/icon.svg" alt="DefeatLinked" width="128" height="128">
</p>

<h1 align="center">@bydefeat/defeat.linked</h1>

<p align="center">
  Discord linked roles for <a href="https://github.com/bydefeat/DefeatScript">DefeatScript</a>.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@bydefeat/defeat.linked"><img alt="npm version" src="https://img.shields.io/npm/v/%40bydefeat%2Fdefeat.linked?style=for-the-badge&labelColor=18181b&color=ff1f7a&logo=npm&label=npm"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/bydefeat/DefeatLinked?style=for-the-badge&labelColor=18181b&color=71717a"></a>
  <a href="https://discord.defeat.vn"><img alt="Discord" src="https://img.shields.io/badge/Discord-Join%20us-5865F2?style=for-the-badge&labelColor=18181b&logo=discord&logoColor=white"></a>
</p>

<p align="center">
  <a href="https://docs.defeat.vn/defeat-linked">Documentation</a> ·
  <a href="https://www.npmjs.com/package/@bydefeat/defeat.linked">npm</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

- The whole [linked roles](https://docs.discord.com/developers/tutorials/configuring-app-metadata-for-linked-roles) flow: the verification URL, the OAuth2 callback with a one-use `state` and a signed cookie, and the `userLinked` event where your script decides what the user gets.
- Your metadata schema (up to 5 records) registered from the options or from a script.
- `$setRoleConnection` and `$setLinkedValue` check and convert values for their type, and can run any time later: tokens are kept, encrypted, and refreshed when they expire.
- A user who removes the app is unlinked and `userUnlinked` runs.
- Serves itself on a port, or mounts in Express, Bun, Deno or Hono.
- No dependencies. Works on Bun, Node 22.13+ and Deno 2.

Not to be confused with ForgeScript's ForgeLinked, which plays music: this package is about Discord's linked roles.

## Install

```sh
bun add @bydefeat/defeatscript @bydefeat/defeat.linked
```

## Discord setup

1. In the [Developer Portal](https://discord.com/developers/applications), open your app. Under **General Information**, set **Linked Roles Verification URL** to `{url}/linked-role`.
2. Under **OAuth2**, add `{url}/callback` to **Redirects**, and copy the client secret.
3. Server admins add a linked role in **Server Settings → Roles → Links**, using the records of your schema.

`{url}` is the `url` option: the public HTTPS address of the bot, such as `https://bot.example.com/discord`. The extension speaks plain HTTP, so put a reverse proxy (Caddy, nginx), Cloudflare Tunnel or ngrok in front of it for HTTPS.

## Quick start

```ts
import { DefeatClient } from "@bydefeat/defeatscript"
import { defeatDB } from "@bydefeat/defeat.db"
import { defeatLinked, MetadataType } from "@bydefeat/defeat.linked"

const client = new DefeatClient({
  token: process.env.TOKEN!,
  prefixes: ["!"],
  extensions: [
    defeatDB({ url: process.env.DATABASE_URL!, variables: { level: 0, vip: false } }),
    defeatLinked({
      clientId: process.env.CLIENT_ID!,
      clientSecret: process.env.CLIENT_SECRET!,
      url: "https://bot.example.com/discord",
      port: 3000,
      platformName: "My Game",
      metadata: [
        { type: MetadataType.IntegerGreaterThanOrEqual, key: "level", name: "Level", description: "Level at least" },
        { type: MetadataType.BooleanEqual, key: "vip", name: "VIP", description: "Has VIP" },
      ],
    }),
  ],
  commands: [
    {
      type: "userLinked",
      code: '$setRoleConnection[$authorID;{"level":$getUserVar[level;$authorID],"vip":$getUserVar[vip;$authorID]}]',
    },
    {
      name: "levelup",
      code: "$let[level;$incrementVar[user;level]]$if[$isLinked;$setLinkedValue[$authorID;level;$get[level]]]Level $get[level]",
    },
    { name: "link", code: "Get your roles: $linkedUrl" },
  ],
})
await client.login()
```

Tokens live in the client's store. Without a store such as [DefeatDB](https://github.com/bydefeat/DefeatDB) they are kept in memory, lost on restart, and every user has to link again; the extension warns about it through `onError`.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `clientId` | required | The application ID. |
| `clientSecret` | required | The OAuth2 client secret. Tokens are encrypted with a key derived from it, so after resetting it every user has to link again. |
| `url` | required | The public base address. The routes are `{url}/linked-role` and `{url}/callback`. |
| `port` | | Serves the routes on this port with `node:http`. Leave it out to mount them yourself. |
| `metadata` | | The schema, up to 5 records. When the bot logs in it is registered if it differs from Discord's. Without it, Discord's current schema is used. |
| `platformName` | | The default `platform_name` shown on the user's profile, up to 50 characters. |
| `done` | | Where to send the user after linking. By default they see a short "you can close this tab" page. |

A metadata record is `{ type, key, name, description, name_localizations?, description_localizations? }`. `key` is 1 to 50 of `a-z`, `0-9` and `_`. `type` is one of `MetadataType`:

| `MetadataType` | | The user's value |
| --- | --- | --- |
| `IntegerLessThanOrEqual` `IntegerGreaterThanOrEqual` `IntegerEqual` `IntegerNotEqual` | 1 to 4 | a whole number |
| `DatetimeLessThanOrEqual` `DatetimeGreaterThanOrEqual` | 5, 6 | a date (the role compares the days since it) |
| `BooleanEqual` `BooleanNotEqual` | 7, 8 | `true` or `false` |

### Mounting it yourself

`defeatLinked()` returns the extension with `handle`, a Fetch handler (`Request` to `Response`), and `listener`, a `node:http` one. Both answer GET on paths ending in `/linked-role` and `/callback`.

```ts
const linked = defeatLinked({ clientId, clientSecret, url: "https://bot.example.com/discord" })

app.use("/discord", linked.listener)
Bun.serve({ port: 3000, fetch: linked.handle })
Deno.serve({ port: 3000 }, linked.handle)
```

Only one process needs to serve the routes. Other processes sharing the same store can still call the functions.

## Functions

Arguments with `?` are optional. An empty `user` means the user of the command or event.

| Function | |
| --- | --- |
| `$linkedUrl` | `{url}/linked-role`, to send to users |
| `$isLinked[user?]` | whether the user linked and the token still works (it is refreshed if it expired) |
| `$linkedMetadata` | the schema, as JSON |
| `$setRoleConnection[user;metadata;platform name?;platform username?]` | sets the user's role connection. `metadata` is a JSON object of schema keys; it replaces what was set before. Integers must be whole numbers, dates are milliseconds or a date string, booleans are `true`/`false`/`1`/`0`. Unknown keys and invalid values are errors. **admin** |
| `$setLinkedValue[user;key;value]` | changes one key and keeps the rest of the last `$setRoleConnection`; an empty value removes the key. **admin** |
| `$getRoleConnection[user;property?]` | the user's role connection from Discord: `platform_name`, `platform_username`, `metadata`. **admin** |
| `$unlinkUser[user]` | clears the role connection, revokes the token and forgets the user; returns whether they were linked. **admin** |
| `$linkedUsers` | the IDs of every linked user, for a sync job. **admin** |
| `$registerLinkedMetadata[json]` | registers a schema (an array of records) from a script. **admin** |

A role connection applies to the user in every server that has the bot, so every function that writes is `admin`: in sandbox mode only `$linkedUrl`, `$isLinked` and `$linkedMetadata` remain.

## Events

| Event | When | `$event` |
| --- | --- | --- |
| `userLinked` | a user finished linking | `user` (the Discord user), `user_id`, `scopes` |
| `userUnlinked` | `$unlinkUser`, or Discord refused the user's token (they removed the app in **Authorized Apps**) | `user_id` |

`$authorID` is the user in both. The events have no channel, so their output is not sent anywhere.

## Tokens

User tokens are encrypted with AES-256-GCM, with a key derived from the client secret (HKDF), and stored under `linked:user:<id>`. A token that expires within a minute is refreshed before use, once even when several commands need it at the same time. When Discord answers 401 or refuses the refresh, the token is deleted and `userUnlinked` runs, without retrying. A 429 with a `retry_after` of 5 seconds or less waits and tries once more; a longer one fails at once.

## Development

```sh
bun test
bun run typecheck
bun run lint
bun run build && bun run smoke
```

## License

[LGPL-3.0-or-later](LICENSE): the GNU Lesser General Public License, version 3 or (at your option) any later version. It adds permissions to the GNU General Public License version 3, in [COPYING](COPYING).
