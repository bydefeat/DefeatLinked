import type { IncomingMessage, Server, ServerResponse } from "node:http"
import {
  arg,
  contextUser,
  type DefeatClient,
  DefeatError,
  defineExtension,
  defineFunction,
  type Extension,
  type Store,
  type Value,
} from "@bydefeat/defeatscript"

export const MetadataType = {
  IntegerLessThanOrEqual: 1,
  IntegerGreaterThanOrEqual: 2,
  IntegerEqual: 3,
  IntegerNotEqual: 4,
  DatetimeLessThanOrEqual: 5,
  DatetimeGreaterThanOrEqual: 6,
  BooleanEqual: 7,
  BooleanNotEqual: 8,
} as const

export interface MetadataRecord {
  type: number
  key: string
  name: string
  description: string
  name_localizations?: Record<string, string>
  description_localizations?: Record<string, string>
}

export interface LinkedOptions {
  clientId: string
  clientSecret: string
  url: string
  port?: number
  metadata?: MetadataRecord[]
  platformName?: string
  done?: string
}

export interface RoleConnection {
  platform_name?: string
  platform_username?: string
  metadata?: Record<string, string>
}

interface Token {
  access_token: string
  refresh_token?: string
  expires_in: number
  scope: string
}

interface Saved {
  t: string
  e: number
  s: string
  c?: RoleConnection
}

export const LINKED_EVENTS = ["userLinked", "userUnlinked"]

const API = "https://discord.com/api/v10"
const AUTHORIZE = "https://discord.com/oauth2/authorize"
const SCOPES = "identify role_connections.write"
const COOKIE = "defeat_linked"
const STATE_TTL = 600_000
const USER = "linked:user:"

const enc = new TextEncoder()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)))

const toB64 = (bytes: Uint8Array) => {
  let s = ""
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}
const fromB64 = (text: string) =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))

const text = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } })

const pick = (r: MetadataRecord) => {
  const out: Record<string, unknown> = { type: r.type, key: r.key, name: r.name, description: r.description }
  if (r.name_localizations) out.name_localizations = r.name_localizations
  if (r.description_localizations) out.description_localizations = r.description_localizations
  return out
}

const between = (v: unknown, min: number, max: number) => typeof v === "string" && v.length >= min && v.length <= max

export function validateMetadata(records: unknown, fn = "metadata"): MetadataRecord[] {
  if (!Array.isArray(records)) throw new DefeatError(`${fn}: the schema must be an array of records`)
  if (records.length > 5) throw new DefeatError(`${fn}: Discord allows at most 5 records, got ${records.length}`)
  const keys = new Set<string>()
  return records.map((r: MetadataRecord, i) => {
    const at = `${fn}: record ${i + 1}`
    if (typeof r !== "object" || r === null) throw new DefeatError(`${at} is not an object`)
    if (!Number.isInteger(r.type) || r.type < 1 || r.type > 8) throw new DefeatError(`${at}: type must be 1 to 8`)
    if (typeof r.key !== "string" || !/^[a-z0-9_]{1,50}$/.test(r.key))
      throw new DefeatError(`${at}: key must be 1 to 50 of a-z, 0-9 and _`)
    if (keys.has(r.key)) throw new DefeatError(`${at}: key ${r.key} is used twice`)
    keys.add(r.key)
    if (!between(r.name, 1, 100)) throw new DefeatError(`${at}: name must be 1 to 100 characters`)
    if (!between(r.description, 1, 200)) throw new DefeatError(`${at}: description must be 1 to 200 characters`)
    return pick(r) as unknown as MetadataRecord
  })
}

const convert = (record: MetadataRecord, value: unknown, fn: string): string => {
  const bad = () => new DefeatError(`${fn}: ${JSON.stringify(value)} is not a valid value for ${record.key}`)
  if (record.type <= 4) {
    const n = typeof value === "string" && value.trim() ? Number(value) : value
    if (typeof n !== "number" || !Number.isSafeInteger(n)) throw bad()
    return String(n)
  }
  if (record.type <= 6) {
    const ms =
      typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN
    const date = new Date(Number.isNaN(ms) && typeof value === "string" ? value : ms)
    if (Number.isNaN(date.getTime())) throw bad()
    return date.toISOString()
  }
  if (value === true || value === 1 || value === "1" || value === "true") return "1"
  if (value === false || value === 0 || value === "0" || value === "false") return "0"
  throw bad()
}

export class Linked {
  client?: DefeatClient
  server?: Server
  schema: MetadataRecord[] = []
  readonly options: LinkedOptions
  private readonly base: string
  private readonly refreshing = new Map<string, Promise<string | undefined>>()
  private keys?: Promise<{ aes: CryptoKey; hmac: CryptoKey }>

  constructor(options: LinkedOptions) {
    if (!options.clientId) throw new DefeatError("DefeatLinked needs clientId")
    if (!/^https?:\/\//i.test(options.url ?? ""))
      throw new DefeatError("DefeatLinked needs url, starting with https://")
    if (options.metadata) options = { ...options, metadata: validateMetadata(options.metadata) }
    this.options = options
    this.base = new URL(options.url).href.replace(/\/+$/, "")
  }

  get url(): string {
    return `${this.base}/linked-role`
  }

  get redirect(): string {
    return `${this.base}/callback`
  }

  private key() {
    if (!this.keys) {
      const raw = crypto.subtle.importKey("raw", enc.encode(this.options.clientSecret), "HKDF", false, ["deriveKey"])
      const derive = (info: string, alg: AesKeyGenParams | HmacKeyGenParams, usages: KeyUsage[]) =>
        raw.then((k) =>
          crypto.subtle.deriveKey(
            { name: "HKDF", hash: "SHA-256", salt: enc.encode("defeat.linked"), info: enc.encode(info) },
            k,
            alg,
            false,
            usages,
          ),
        )
      this.keys = Promise.all([
        derive("token", { name: "AES-GCM", length: 256 }, ["encrypt", "decrypt"]),
        derive("state", { name: "HMAC", hash: "SHA-256", length: 256 }, ["sign", "verify"]),
      ]).then(([aes, hmac]) => ({ aes, hmac }))
    }
    return this.keys
  }

  async seal(plain: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, (await this.key()).aes, enc.encode(plain))
    return `${toB64(iv)}.${toB64(new Uint8Array(data))}`
  }

  async open(sealed: string): Promise<string> {
    const [iv = "", data = ""] = sealed.split(".")
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64(iv) },
      (await this.key()).aes,
      fromB64(data),
    )
    return new TextDecoder().decode(plain)
  }

  private async sign(value: string): Promise<string> {
    return toB64(new Uint8Array(await crypto.subtle.sign("HMAC", (await this.key()).hmac, enc.encode(value))))
  }

  private async verify(value: string, sig: string): Promise<boolean> {
    try {
      return await crypto.subtle.verify("HMAC", (await this.key()).hmac, fromB64(sig), enc.encode(value))
    } catch {
      return false
    }
  }

  get store(): Store {
    if (!this.client) throw new DefeatError("DefeatLinked is not set up on a client")
    return this.client.baseStore
  }

  async attach(client: DefeatClient): Promise<void> {
    this.client = client
    const { store, extensions = [] } = client.options
    if (!store && !extensions.some((e) => e.store))
      client.report(
        new DefeatError(
          "DefeatLinked keeps tokens in memory: they are lost on restart and every user has to link again. Add a store such as DefeatDB",
        ),
      )
    const path = `/applications/${this.options.clientId}/role-connections/metadata`
    const current = validateMetadata(await client.rest.request<MetadataRecord[]>("GET", path))
    const wanted = this.options.metadata
    if (wanted && JSON.stringify(wanted) !== JSON.stringify(current)) await this.register(wanted)
    else this.schema = current
    if (this.options.port !== undefined) {
      const { createServer } = await import("node:http")
      const server = createServer(this.listener)
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject)
        server.listen(this.options.port, () => {
          server.off("error", reject)
          resolve()
        })
      })
      server.on("error", (e) => this.client?.report(e))
      this.server = server
    }
  }

  close(): void {
    this.server?.close()
    this.server?.closeAllConnections?.()
    this.server = undefined
  }

  async register(records: MetadataRecord[]): Promise<void> {
    if (!this.client) throw new DefeatError("DefeatLinked is not set up on a client")
    const path = `/applications/${this.options.clientId}/role-connections/metadata`
    this.schema = validateMetadata(await this.client.rest.request<MetadataRecord[]>("PUT", path, records))
  }

  handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url)
    if (req.method !== "GET") return text(405, "Method not allowed", { Allow: "GET" })
    if (url.pathname.endsWith("/linked-role")) return this.start()
    if (url.pathname.endsWith("/callback")) return this.callback(url, req.headers.get("cookie") ?? "")
    return text(404, "Not found")
  }

  listener = (req: IncomingMessage, res: ServerResponse): void => {
    let request: Request
    try {
      request = new Request(new URL(req.url ?? "/", "http://localhost"), {
        method: req.method,
        headers: { cookie: req.headers.cookie ?? "" },
      })
    } catch {
      res.writeHead(400).end()
      return
    }
    this.handle(request)
      .then(async (r) => {
        const body = new Uint8Array(await r.arrayBuffer())
        res.writeHead(r.status, Object.fromEntries(r.headers))
        res.end(body)
      })
      .catch((e) => {
        this.client?.report(e)
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" })
        res.end("Something went wrong")
      })
  }

  private cookie(value: string, age: number): string {
    const secure = this.base.startsWith("https:") ? "; Secure" : ""
    return `${COOKIE}=${value}; Path=${new URL(this.base).pathname}; Max-Age=${age}; HttpOnly; SameSite=Lax${secure}`
  }

  private async start(): Promise<Response> {
    if (!this.client) return text(503, "Not ready, try again in a moment")
    const state = toB64(crypto.getRandomValues(new Uint8Array(32)))
    const signed = `${state}.${Date.now() + STATE_TTL}`
    const to = new URL(AUTHORIZE)
    to.search = new URLSearchParams({
      response_type: "code",
      client_id: this.options.clientId,
      redirect_uri: this.redirect,
      scope: SCOPES,
      state,
      prompt: "consent",
    }).toString()
    return new Response(null, {
      status: 302,
      headers: { Location: to.href, "Set-Cookie": this.cookie(`${signed}.${await this.sign(signed)}`, 600) },
    })
  }

  private async callback(url: URL, cookies: string): Promise<Response> {
    if (!this.client) return text(503, "Not ready, try again in a moment")
    const clear = { "Set-Cookie": this.cookie("", 0) }
    const q = url.searchParams
    if (q.get("error")) return text(400, "Linking was cancelled.", clear)
    const state = q.get("state") ?? ""
    const code = q.get("code") ?? ""
    const value =
      cookies
        .split(";")
        .map((c) => c.trim())
        .find((c) => c.startsWith(`${COOKIE}=`))
        ?.slice(COOKIE.length + 1) ?? ""
    const [cookieState = "", expires = "", sig = ""] = value.split(".")
    const fresh =
      state &&
      code &&
      cookieState === state &&
      Number(expires) > Date.now() &&
      (await this.verify(`${state}.${expires}`, sig))
    if (!fresh) return text(400, "This link has expired or was already used. Start again from Discord.", clear)
    try {
      const token = await this.grant({ grant_type: "authorization_code", code, redirect_uri: this.redirect })
      if (token === "invalid") return text(400, "This link has expired. Start again from Discord.", clear)
      const res = await this.bearer(token.access_token, "GET", "/users/@me")
      if (!res.ok) throw new DefeatError(`DefeatLinked: Discord API ${res.status} reading the user`)
      const user = (await res.json()) as { id: string } & Record<string, Value>
      await this.save(user.id, token, ((await this.store.get(USER + user.id)) as Saved | undefined)?.c)
      this.client.emit("userLinked", { event: { user, user_id: user.id, scopes: token.scope.split(" ") } })
    } catch (e) {
      this.client.report(e)
      return text(502, "Discord did not accept the link, try again.", clear)
    }
    if (this.options.done)
      return new Response(null, { status: 302, headers: { Location: this.options.done, ...clear } })
    return text(200, "Your account is linked. You can close this tab.", clear)
  }

  private async grant(params: Record<string, string>): Promise<Token | "invalid"> {
    let res: Response
    try {
      res = await fetch(`${API}/oauth2/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: this.options.clientId,
          client_secret: this.options.clientSecret,
          ...params,
        }).toString(),
        signal: AbortSignal.timeout(15_000),
      })
    } catch (e) {
      throw new DefeatError(`DefeatLinked: Discord is unreachable: ${asError(e).message}`)
    }
    const json = (await res.json().catch(() => null)) as (Token & { error?: string }) | null
    if (json?.error === "invalid_grant") return "invalid"
    if (!res.ok || !json?.access_token)
      throw new DefeatError(`DefeatLinked: Discord refused the token request (${res.status} ${json?.error ?? ""})`)
    return json
  }

  private bearer(access: string, method: string, path: string, body?: unknown): Promise<Response> {
    return fetch(API + path, {
      method,
      headers: {
        Authorization: `Bearer ${access}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
  }

  private async save(user: string, token: Token, connection?: RoleConnection, refresh?: string): Promise<void> {
    const r = token.refresh_token ?? refresh ?? ""
    const saved: Saved = {
      t: await this.seal(JSON.stringify({ a: token.access_token, r })),
      e: Date.now() + token.expires_in * 1000,
      s: token.scope,
    }
    if (connection) saved.c = connection
    await this.store.set(USER + user, saved as unknown as Value)
  }

  async read(user: string): Promise<(Saved & { a: string; r: string }) | undefined> {
    const saved = (await this.store.get(USER + user)) as Saved | undefined
    if (!saved) return undefined
    try {
      return { ...saved, ...(JSON.parse(await this.open(saved.t)) as { a: string; r: string }) }
    } catch {
      await this.drop(user)
      return undefined
    }
  }

  async drop(user: string): Promise<void> {
    if (!(await this.store.delete(USER + user))) return
    this.client?.emit("userUnlinked", { event: { user: { id: user }, user_id: user } })
  }

  async access(user: string): Promise<string | undefined> {
    const saved = await this.read(user)
    if (!saved) return undefined
    if (saved.e - 60_000 > Date.now()) return saved.a
    let pending = this.refreshing.get(user)
    if (!pending) {
      pending = this.refresh(user, saved).finally(() => this.refreshing.delete(user))
      this.refreshing.set(user, pending)
    }
    return pending
  }

  private async refresh(user: string, saved: Saved & { r: string }): Promise<string | undefined> {
    const token = await this.grant({ grant_type: "refresh_token", refresh_token: saved.r })
    if (token !== "invalid") {
      await this.save(user, token, saved.c, saved.r)
      return token.access_token
    }
    const now = (await this.store.get(USER + user)) as Saved | undefined
    if (now && now.t !== saved.t && now.e - 60_000 > Date.now()) return (await this.read(user))?.a
    await this.drop(user)
    return undefined
  }

  async call(user: string, fn: string, method: string, path: string, body?: unknown): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const access = await this.access(user)
      if (!access) throw new DefeatError(`${fn}: user ${user} has not linked their account`)
      let res: Response
      try {
        res = await this.bearer(access, method, path, body)
      } catch (e) {
        throw new DefeatError(`${fn}: Discord is unreachable: ${asError(e).message}`)
      }
      const json = (await res.json().catch(() => null)) as { message?: string; retry_after?: number } | null
      if (res.status === 401) {
        await this.drop(user)
        throw new DefeatError(`${fn}: user ${user} removed the app's access, they are unlinked now`)
      }
      const wait = json?.retry_after ?? Number(res.headers.get("retry-after") ?? 1)
      if (res.status === 429 && attempt === 0 && wait <= 5) {
        await sleep(Math.ceil(wait * 1000))
        continue
      }
      if (!res.ok) throw new DefeatError(`${fn}: Discord API ${res.status}: ${json?.message ?? res.statusText}`)
      return json
    }
  }

  metadata(values: Record<string, unknown>, fn: string): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(values)) {
      const record = this.schema.find((r) => r.key === key)
      if (!record) throw new DefeatError(`${fn}: ${key} is not in the metadata schema`)
      if (value === null || value === "") continue
      out[key] = convert(record, value, fn)
    }
    return out
  }

  async push(user: string, fn: string, connection: RoleConnection): Promise<void> {
    const body: RoleConnection = {}
    const platformName = connection.platform_name || this.options.platformName
    if (platformName) {
      if (platformName.length > 50) throw new DefeatError(`${fn}: platform name is over 50 characters`)
      body.platform_name = platformName
    }
    if (connection.platform_username) {
      if (connection.platform_username.length > 100)
        throw new DefeatError(`${fn}: platform username is over 100 characters`)
      body.platform_username = connection.platform_username
    }
    body.metadata = connection.metadata ?? {}
    await this.call(user, fn, "PUT", `/users/@me/applications/${this.options.clientId}/role-connection`, body)
    const saved = (await this.store.get(USER + user)) as Saved | undefined
    if (saved) await this.store.set(USER + user, { ...saved, c: body } as unknown as Value)
  }

  async unlink(user: string): Promise<boolean> {
    if (!(await this.read(user))) return false
    await this.access(user)
      .then(async (access) => {
        const saved = await this.read(user)
        if (!access || !saved) return
        await this.bearer(access, "PUT", `/users/@me/applications/${this.options.clientId}/role-connection`, {})
        await fetch(`${API}/oauth2/token/revoke`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: this.options.clientId,
            client_secret: this.options.clientSecret,
            token: saved.r || access,
          }).toString(),
          signal: AbortSignal.timeout(15_000),
        })
      })
      .catch((e) => this.client?.report(e))
    await this.drop(user)
    return true
  }
}

const parseJSON = (json: string, fn: string): unknown => {
  try {
    return JSON.parse(json)
  } catch {
    throw new DefeatError(`${fn}: invalid JSON`)
  }
}

const functions = (linked: Linked) => [
  defineFunction({ name: "$linkedUrl", run: () => linked.url }),
  defineFunction({
    name: "$isLinked",
    args: [arg.string().optional()],
    run: async (ctx, user) => (await linked.access(contextUser(ctx, "$isLinked", user))) !== undefined,
  }),
  defineFunction({ name: "$linkedMetadata", run: () => linked.schema as unknown as Value }),
  defineFunction({
    name: "$setRoleConnection",
    tier: "admin",
    args: [arg.string(), arg.string(), arg.string().optional(), arg.string().optional()],
    run: async (ctx, user, json, platformName, platformUsername) => {
      const fn = "$setRoleConnection"
      const values = json.trim() ? parseJSON(json, fn) : {}
      if (typeof values !== "object" || values === null || Array.isArray(values))
        throw new DefeatError(`${fn}: metadata must be a JSON object`)
      await linked.push(contextUser(ctx, fn, user), fn, {
        platform_name: platformName,
        platform_username: platformUsername,
        metadata: linked.metadata(values as Record<string, unknown>, fn),
      })
    },
  }),
  defineFunction({
    name: "$setLinkedValue",
    tier: "admin",
    args: [arg.string(), arg.string(), arg.string()],
    run: async (ctx, user, key, value) => {
      const fn = "$setLinkedValue"
      const id = contextUser(ctx, fn, user)
      const saved = await linked.read(id)
      if (!saved) throw new DefeatError(`${fn}: user ${id} has not linked their account`)
      const c = saved.c ?? {}
      const kept = Object.entries(c.metadata ?? {}).filter(([k]) => linked.schema.some((r) => r.key === k))
      await linked.push(id, fn, { ...c, metadata: linked.metadata({ ...Object.fromEntries(kept), [key]: value }, fn) })
    },
  }),
  defineFunction({
    name: "$getRoleConnection",
    tier: "admin",
    args: [arg.string(), arg.string().optional()],
    run: async (ctx, user, property) => {
      const fn = "$getRoleConnection"
      const id = contextUser(ctx, fn, user)
      const data = (await linked.call(
        id,
        fn,
        "GET",
        `/users/@me/applications/${linked.options.clientId}/role-connection`,
      )) as Record<string, Value>
      return property ? (data?.[property] ?? null) : data
    },
  }),
  defineFunction({
    name: "$unlinkUser",
    tier: "admin",
    args: [arg.string()],
    run: (ctx, user) => linked.unlink(contextUser(ctx, "$unlinkUser", user)),
  }),
  defineFunction({
    name: "$linkedUsers",
    tier: "admin",
    run: async () => (await linked.store.list(USER)).map(([k]) => k.slice(USER.length)),
  }),
  defineFunction({
    name: "$registerLinkedMetadata",
    tier: "admin",
    args: [arg.string()],
    run: async (_ctx, json) => {
      const fn = "$registerLinkedMetadata"
      await linked.register(validateMetadata(parseJSON(json, fn), fn))
    },
  }),
]

export function defeatLinked(options: LinkedOptions): Extension & {
  linked: Linked
  handle: (req: Request) => Promise<Response>
  listener: (req: IncomingMessage, res: ServerResponse) => void
  destroy: (client: DefeatClient) => void
} {
  const linked = new Linked(options)
  return {
    linked,
    handle: linked.handle,
    listener: linked.listener,
    destroy: () => linked.close(),
    ...defineExtension({
      name: "@bydefeat/defeat.linked",
      functions: functions(linked),
      events: LINKED_EVENTS,
      setup: (client) => linked.attach(client),
    }),
  }
}

export const definitions = (): Extension =>
  defeatLinked({ clientId: "0", clientSecret: "", url: "https://localhost/discord" })
