import { afterEach, describe, expect, test } from "bun:test"
import { connect } from "node:net"
import { arg, Container, compile, DefeatClient, defineFunction, run } from "@bydefeat/defeatscript"
import { defeatLinked, type LinkedOptions, type MetadataRecord, MetadataType } from "@/index"

const SCHEMA: MetadataRecord[] = [
  { type: MetadataType.IntegerGreaterThanOrEqual, key: "level", name: "Level", description: "Level at least" },
  { type: MetadataType.BooleanEqual, key: "member", name: "Member", description: "Is a member" },
  { type: MetadataType.DatetimeGreaterThanOrEqual, key: "since", name: "Since", description: "Days since joining" },
]

const real = globalThis.fetch
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
  globalThis.fetch = real
})

const until = async (cond: () => unknown, ms = 3000) => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting")
    await Bun.sleep(5)
  }
}

interface Call {
  method: string
  path: string
  auth: string
  body: unknown
}

const fakeDiscord = () => {
  const fake = {
    calls: [] as Call[],
    schema: [] as MetadataRecord[],
    connections: new Map<string, unknown>(),
    access: new Map<string, string>(),
    refresh: new Map<string, string>(),
    revoked: new Set<string>(),
    expiresIn: 604800,
    rateLimit: 0,
    retryAfter: 0.01,
    refreshDelay: 0,
    codes: new Set<string>(),
    n: 0,
  }
  const issue = (user: string) => {
    const n = ++fake.n
    fake.access.set(`a${n}`, user)
    fake.refresh.set(`r${n}`, user)
    return {
      access_token: `a${n}`,
      refresh_token: `r${n}`,
      expires_in: fake.expiresIn,
      scope: "identify role_connections.write",
    }
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname !== "discord.com") return real(input, init)
    const method = init?.method ?? "GET"
    const path = url.pathname.replace("/api/v10", "")
    const auth = new Headers(init?.headers).get("authorization") ?? ""
    const raw = typeof init?.body === "string" ? init.body : ""
    const form = path.startsWith("/oauth2/token")
    const body = form ? Object.fromEntries(new URLSearchParams(raw)) : raw ? JSON.parse(raw) : undefined
    fake.calls.push({ method, path, auth, body })
    if (path === "/applications/1/role-connections/metadata") {
      if (method === "PUT") fake.schema = body
      return Response.json(fake.schema)
    }
    if (path === "/oauth2/token") {
      const f = body as Record<string, string>
      if (f.client_secret !== "secret") return Response.json({ error: "invalid_client" }, { status: 401 })
      if (f.grant_type === "authorization_code") {
        if (!f.code?.startsWith("code-") || fake.codes.has(f.code))
          return Response.json({ error: "invalid_grant" }, { status: 400 })
        fake.codes.add(f.code)
        return Response.json(issue(f.code.slice(5)))
      }
      await Bun.sleep(fake.refreshDelay)
      const user = fake.refresh.get(f.refresh_token ?? "")
      if (!user) return Response.json({ error: "invalid_grant" }, { status: 400 })
      fake.refresh.delete(f.refresh_token ?? "")
      return Response.json(issue(user))
    }
    if (path === "/oauth2/token/revoke") return new Response(null, { status: 200 })
    const user = fake.access.get(auth.replace("Bearer ", ""))
    if (!user || fake.revoked.has(user)) return Response.json({ message: "401: Unauthorized" }, { status: 401 })
    if (path === "/users/@me") return Response.json({ id: user, username: `u${user}` })
    if (path === "/users/@me/applications/1/role-connection") {
      if (fake.rateLimit > 0) {
        fake.rateLimit--
        return Response.json({ message: "slow down", retry_after: fake.retryAfter }, { status: 429 })
      }
      if (method === "PUT") fake.connections.set(user, body)
      return Response.json(fake.connections.get(user) ?? {})
    }
    return Response.json({ message: "not found" }, { status: 404 })
  }) as typeof fetch
  return fake
}

const setup = async (options: Partial<LinkedOptions> = {}, extra: { sandbox?: boolean } = {}) => {
  const fake = fakeDiscord()
  const events: string[] = []
  const errors: unknown[] = []
  const ext = defeatLinked({
    clientId: "1",
    clientSecret: "secret",
    url: "https://bot.test/discord/",
    metadata: SCHEMA,
    platformName: "Game",
    ...options,
  })
  const client = new DefeatClient({
    token: "t",
    extensions: [ext],
    onError: (e) => errors.push(e),
    sandbox: extra.sandbox,
    functions: [
      defineFunction({
        name: "$record",
        args: [arg.string()],
        run: (_ctx, s) => {
          events.push(s)
        },
      }),
    ],
    commands: [
      { type: "userLinked", code: "$record[linked $authorID $event.scopes]" },
      { type: "userUnlinked", code: "$record[unlinked $authorID]" },
    ],
  })
  await ext.setup?.(client)
  cleanups.push(() => ext.destroy(client))
  const exec = (code: string, user = "42") =>
    run(compile(code, client.registry), {
      data: {
        client,
        container: new Container(),
        message: { id: "m", channel_id: "c", author: { id: user } },
        args: [],
      },
    })
  const start = async () => {
    const res = await ext.handle(new Request("https://bot.test/discord/linked-role"))
    const location = new URL(res.headers.get("location") ?? "")
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
    return { res, location, state: location.searchParams.get("state") ?? "", cookie }
  }
  const callback = (query: string, cookie?: string) =>
    ext.handle(new Request(`https://bot.test/discord/callback?${query}`, { headers: cookie ? { cookie } : undefined }))
  const link = async (user: string) => {
    const { state, cookie } = await start()
    const res = await callback(`code=code-${user}&state=${state}`, cookie)
    expect(res.status).toBe(200)
    await until(() => events.includes(`linked ${user} ["identify","role_connections.write"]`))
  }
  return { fake, ext, linked: ext.linked, client, events, errors, exec, start, callback, link }
}

describe("crypto", () => {
  test("HKDF and AES-GCM round-trip with a fresh IV", async () => {
    const { linked } = defeatLinked({ clientId: "1", clientSecret: "secret", url: "https://bot.test" })
    const a = await linked.seal("hello")
    const b = await linked.seal("hello")
    expect(a).not.toBe(b)
    expect(await linked.open(a)).toBe("hello")
    expect(await linked.open(b)).toBe("hello")
    const other = defeatLinked({ clientId: "1", clientSecret: "other", url: "https://bot.test" }).linked
    await expect(other.open(a)).rejects.toThrow()
    const [iv, data = ""] = a.split(".")
    await expect(linked.open(`${iv}.${data.startsWith("A") ? "B" : "A"}${data.slice(1)}`)).rejects.toThrow()
  })

  test("tokens are stored encrypted", async () => {
    const t = await setup()
    await t.link("42")
    const saved = JSON.stringify(await t.client.baseStore.get("linked:user:42"))
    expect(saved).not.toContain("a1")
    expect(saved).not.toContain("r1")
    expect((await t.linked.read("42"))?.a).toBe("a1")
  })
})

describe("schema", () => {
  test("registers the options schema once, when it changed", async () => {
    const t = await setup()
    expect(t.fake.calls.filter((c) => c.method === "PUT")).toHaveLength(1)
    expect(t.fake.calls[1]?.auth).toBe("Bot t")
    expect(await t.exec("$linkedMetadata")).toBe(JSON.stringify(SCHEMA))
    const schema = t.fake.schema
    const again = await setup()
    again.fake.schema = schema
    again.fake.calls.length = 0
    await again.ext.setup?.(again.client)
    expect(again.fake.calls.filter((c) => c.method === "PUT")).toHaveLength(0)
  })

  test("$registerLinkedMetadata validates and registers", async () => {
    const t = await setup({ metadata: undefined })
    expect(t.fake.schema).toEqual([])
    await expect(
      t.exec(`$registerLinkedMetadata[[{"type":9,"key":"x","name":"X","description":"d"}]]`),
    ).rejects.toThrow(/type must be 1 to 8/)
    await expect(
      t.exec(`$registerLinkedMetadata[[{"type":1,"key":"Bad Key","name":"X","description":"d"}]]`),
    ).rejects.toThrow(/key must be/)
    await t.exec(`$registerLinkedMetadata[[{"type":1,"key":"xp","name":"XP","description":"at most"}]]`)
    expect(t.fake.schema).toEqual([{ type: 1, key: "xp", name: "XP", description: "at most" }])
    expect(await t.exec("$linkedMetadata[]")).toContain('"xp"')
  })

  test("more than 5 records are refused", () => {
    const metadata = Array.from({ length: 6 }, (_, i) => ({ type: 1, key: `k${i}`, name: "n", description: "d" }))
    expect(() => defeatLinked({ clientId: "1", clientSecret: "s", url: "https://x", metadata })).toThrow(/at most 5/)
  })
})

describe("OAuth flow", () => {
  test("/linked-role redirects to Discord with a signed state cookie", async () => {
    const t = await setup()
    const { res, location, state } = await t.start()
    expect(res.status).toBe(302)
    expect(location.origin + location.pathname).toBe("https://discord.com/oauth2/authorize")
    expect(location.searchParams.get("redirect_uri")).toBe("https://bot.test/discord/callback")
    expect(location.searchParams.get("scope")).toBe("identify role_connections.write")
    expect(location.searchParams.get("client_id")).toBe("1")
    expect(state.length).toBeGreaterThan(40)
    const cookie = res.headers.get("set-cookie") ?? ""
    expect(cookie).toContain("HttpOnly")
    expect(cookie).toContain("Secure")
    expect(cookie).toContain("SameSite=Lax")
    expect(cookie).toContain("Path=/discord")
  })

  test("callback links the user, emits userLinked, and the event can set the role connection", async () => {
    const t = await setup()
    t.client.addCommands({ type: "userLinked", code: '$setRoleConnection[$authorID;{"level":5,"member":true}]' })
    await t.link("42")
    await until(() => t.fake.connections.has("42"))
    expect(t.fake.connections.get("42")).toEqual({ platform_name: "Game", metadata: { level: "5", member: "1" } })
    const token = t.fake.calls.find((c) => c.path === "/oauth2/token")
    expect(token?.body).toMatchObject({
      grant_type: "authorization_code",
      redirect_uri: "https://bot.test/discord/callback",
    })
    expect(await t.exec("$isLinked|$isLinked[7]")).toBe("true|false")
    expect(await t.exec("$linkedUsers")).toBe('["42"]')
  })

  test("bad, missing and reused state is refused with 400", async () => {
    const t = await setup()
    const { state, cookie } = await t.start()
    expect((await t.callback(`code=code-1&state=${state}`)).status).toBe(400)
    expect((await t.callback(`code=code-1&state=other`, cookie)).status).toBe(400)
    expect((await t.callback(`code=code-1`, cookie)).status).toBe(400)
    const forged = `${cookie.split(".")[0]}.AAAA`
    expect((await t.callback(`code=code-1&state=${state}`, forged)).status).toBe(400)
    expect((await t.callback(`code=code-1&state=${state}`, cookie)).status).toBe(200)
    expect((await t.callback(`code=code-1&state=${state}`, cookie)).status).toBe(400)
    const second = await t.start()
    expect((await t.callback(`error=access_denied&state=${second.state}`, second.cookie)).status).toBe(400)
    expect(t.fake.calls.filter((c) => c.path === "/oauth2/token")).toHaveLength(2)
  })

  test("/linked-role writes nothing to the store, and another process can take the callback", async () => {
    const t = await setup()
    const other = await setup()
    for (let i = 0; i < 20; i++) await t.start()
    const { state, cookie } = await t.start()
    expect(await t.client.baseStore.list("linked:")).toEqual([])
    expect((await other.callback(`code=code-3&state=${state}`, cookie)).status).toBe(200)
    expect(await other.client.baseStore.get("linked:user:3")).toBeDefined()
  })

  test("an expired state cookie is refused", async () => {
    const t = await setup()
    const { state, cookie } = await t.start()
    const now = Date.now
    Date.now = () => now() + 601_000
    cleanups.push(() => {
      Date.now = now
    })
    expect((await t.callback(`code=code-1&state=${state}`, cookie)).status).toBe(400)
  })

  test("done redirects after linking, Discord failures give 502", async () => {
    const t = await setup({ done: "https://site.test/thanks" })
    const { state, cookie } = await t.start()
    const res = await t.callback(`code=code-9&state=${state}`, cookie)
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toBe("https://site.test/thanks")
    const bad = await setup({ clientSecret: "wrong" })
    const s = await bad.start()
    expect((await bad.callback(`code=code-9&state=${s.state}`, s.cookie)).status).toBe(502)
    expect(bad.errors).toHaveLength(2)
  })
})

describe("tokens", () => {
  test("refreshes an expired token once for concurrent calls", async () => {
    const t = await setup()
    t.fake.expiresIn = 30
    await t.link("42")
    t.fake.expiresIn = 604800
    t.fake.refreshDelay = 20
    const [a, b] = await Promise.all([t.linked.access("42"), t.linked.access("42")])
    expect(a).toBe("a2")
    expect(b).toBe("a2")
    expect(
      t.fake.calls.filter((c) => (c.body as { grant_type?: string })?.grant_type === "refresh_token"),
    ).toHaveLength(1)
    expect(await t.linked.access("42")).toBe("a2")
    expect((await t.linked.read("42"))?.r).toBe("r2")
  })

  test("invalid_grant on refresh unlinks the user", async () => {
    const t = await setup()
    t.fake.expiresIn = 30
    await t.link("42")
    t.fake.refresh.clear()
    expect(await t.exec("$isLinked")).toBe("false")
    await until(() => t.events.includes("unlinked 42"))
    expect(await t.client.baseStore.get("linked:user:42")).toBeUndefined()
  })

  test("401 deletes the token and emits userUnlinked, without retrying", async () => {
    const t = await setup()
    await t.link("42")
    t.fake.revoked.add("42")
    await expect(t.exec('$setRoleConnection[42;{"level":1}]')).rejects.toThrow(/unlinked now/)
    await until(() => t.events.includes("unlinked 42"))
    expect(await t.client.baseStore.get("linked:user:42")).toBeUndefined()
    expect(t.fake.calls.filter((c) => c.path.endsWith("/role-connection"))).toHaveLength(1)
    await expect(t.exec('$setRoleConnection[42;{"level":1}]')).rejects.toThrow(/has not linked/)
  })

  test("429 waits retry_after and tries once more", async () => {
    const t = await setup()
    await t.link("42")
    t.fake.rateLimit = 1
    await t.exec('$setRoleConnection[42;{"level":3}]')
    expect(t.fake.calls.filter((c) => c.path.endsWith("/role-connection"))).toHaveLength(2)
    expect(t.fake.connections.get("42")).toMatchObject({ metadata: { level: "3" } })
    t.fake.rateLimit = 2
    await expect(t.exec('$setRoleConnection[42;{"level":4}]')).rejects.toThrow(/429/)
  })

  test("429 with a long retry_after fails at once", async () => {
    const t = await setup()
    await t.link("42")
    t.fake.rateLimit = 1
    t.fake.retryAfter = 3600
    const started = Date.now()
    await expect(t.exec('$setRoleConnection[42;{"level":3}]')).rejects.toThrow(/429/)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  test("$unlinkUser refreshes an expired token so the connection is cleared", async () => {
    const t = await setup()
    await t.link("42")
    await t.exec('$setRoleConnection[42;{"level":5}]')
    t.fake.access.delete("a1")
    const now = Date.now
    Date.now = () => now() + 8 * 86_400_000
    cleanups.push(() => {
      Date.now = now
    })
    expect(await t.exec("$unlinkUser[42]")).toBe("true")
    expect(t.fake.connections.get("42")).toEqual({})
    expect(t.fake.calls.find((c) => c.path === "/oauth2/token/revoke")?.body).toMatchObject({ token: "r2" })
  })

  test("$unlinkUser clears the connection, revokes and forgets the user", async () => {
    const t = await setup()
    await t.link("42")
    expect(await t.exec("$unlinkUser[42]|$unlinkUser[42]")).toBe("true|false")
    expect(t.fake.connections.get("42")).toEqual({})
    expect(t.fake.calls.some((c) => c.path === "/oauth2/token/revoke")).toBe(true)
    await until(() => t.events.includes("unlinked 42"))
    expect(await t.exec("$linkedUsers")).toBe("[]")
  })
})

describe("metadata", () => {
  test("converts values by type", async () => {
    const t = await setup()
    await t.link("42")
    await t.exec('$setRoleConnection[42;{"level":"12","member":"false","since":0};Other;alice]')
    expect(t.fake.connections.get("42")).toEqual({
      platform_name: "Other",
      platform_username: "alice",
      metadata: { level: "12", member: "0", since: "1970-01-01T00:00:00.000Z" },
    })
    await t.exec('$setRoleConnection[42;{"since":"2024-01-02","member":1}]')
    expect(t.fake.connections.get("42")).toMatchObject({
      metadata: { member: "1", since: "2024-01-02T00:00:00.000Z" },
    })
    expect(await t.exec("$getRoleConnection[42;metadata]")).toBe('{"since":"2024-01-02T00:00:00.000Z","member":"1"}')
  })

  test("refuses unknown keys, bad values and long platform fields", async () => {
    const t = await setup()
    await t.link("42")
    await expect(t.exec('$setRoleConnection[42;{"nope":1}]')).rejects.toThrow(/not in the metadata schema/)
    await expect(t.exec('$setRoleConnection[42;{"level":1.5}]')).rejects.toThrow(/not a valid value for level/)
    await expect(t.exec('$setRoleConnection[42;{"level":"abc"}]')).rejects.toThrow(/not a valid value/)
    await expect(t.exec('$setRoleConnection[42;{"level":9007199254740993}]')).rejects.toThrow(/not a valid value/)
    await expect(t.exec('$setRoleConnection[42;{"member":"yes"}]')).rejects.toThrow(/not a valid value for member/)
    await expect(t.exec('$setRoleConnection[42;{"since":"soon"}]')).rejects.toThrow(/not a valid value for since/)
    await expect(t.exec("$setRoleConnection[42;[1]]")).rejects.toThrow(/JSON object/)
    await expect(t.exec(`$setRoleConnection[42;{};${"x".repeat(51)}]`)).rejects.toThrow(/over 50/)
    await expect(t.exec(`$setRoleConnection[42;{};Game;${"x".repeat(101)}]`)).rejects.toThrow(/over 100/)
    expect(t.fake.calls.filter((c) => c.path.endsWith("/role-connection"))).toHaveLength(0)
  })

  test("linking again keeps the last connection for $setLinkedValue", async () => {
    const t = await setup()
    await t.link("42")
    await t.exec('$setRoleConnection[42;{"level":5,"member":true};Game;alice]')
    t.events.length = 0
    const { state, cookie } = await t.start()
    expect((await t.callback(`code=code-42&state=${state}`, cookie)).status).toBe(400)
    const again = await t.start()
    t.fake.codes.clear()
    expect((await t.callback(`code=code-42&state=${again.state}`, again.cookie)).status).toBe(200)
    await t.exec("$setLinkedValue[42;level;7]")
    expect(t.fake.connections.get("42")).toEqual({
      platform_name: "Game",
      platform_username: "alice",
      metadata: { level: "7", member: "1" },
    })
  })

  test("$setLinkedValue merges into the last connection", async () => {
    const t = await setup()
    await t.link("42")
    await t.exec('$setRoleConnection[42;{"level":5,"member":true};Game;alice]')
    await t.exec("$setLinkedValue[42;level;7]")
    expect(t.fake.connections.get("42")).toEqual({
      platform_name: "Game",
      platform_username: "alice",
      metadata: { level: "7", member: "1" },
    })
    await t.exec("$setLinkedValue[42;member;]")
    expect(t.fake.connections.get("42")).toMatchObject({ metadata: { level: "7" } })
    await expect(t.exec("$setLinkedValue[7;level;1]")).rejects.toThrow(/has not linked/)
  })
})

describe("sandbox", () => {
  test("every write function is admin and refused under sandbox", async () => {
    const t = await setup({}, { sandbox: true })
    for (const code of [
      "$setRoleConnection[1;{}]",
      "$setLinkedValue[1;a;b]",
      "$getRoleConnection[1]",
      "$unlinkUser[1]",
      "$linkedUsers",
      "$registerLinkedMetadata[[]]",
    ])
      expect(() => compile(code, t.client.registry, { sandbox: true })).toThrow(/disabled in sandbox mode/)
    for (const code of ["$linkedUrl", "$isLinked", "$linkedMetadata"])
      expect(() => compile(code, t.client.registry, { sandbox: true })).not.toThrow()
  })
})

describe("server", () => {
  test("port serves the listener through node:http", async () => {
    const t = await setup({ port: 0 })
    const address = t.linked.server?.address()
    const port = typeof address === "object" && address ? address.port : 0
    expect(port).toBeGreaterThan(0)
    const res = await real(`http://localhost:${port}/discord/linked-role`, { redirect: "manual" })
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toStartWith("https://discord.com/oauth2/authorize?")
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
    const state = new URL(res.headers.get("location") ?? "").searchParams.get("state")
    const back = await real(`http://localhost:${port}/discord/callback?code=code-5&state=${state}`, {
      headers: { cookie },
    })
    expect(back.status).toBe(200)
    expect(await back.text()).toContain("linked")
    expect((await real(`http://localhost:${port}/nope`)).status).toBe(404)
    expect((await real(`http://localhost:${port}/discord/linked-role`, { method: "POST" })).status).toBe(405)
    t.ext.destroy(t.client)
    expect(t.linked.server).toBeUndefined()
  })

  test("requests Request cannot hold are 400 and not reported", async () => {
    const t = await setup({ port: 0 })
    const address = t.linked.server?.address()
    const port = typeof address === "object" && address ? address.port : 0
    const raw = (line: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = connect(port, "127.0.0.1", () => socket.end(`${line}\r\nHost: x\r\nConnection: close\r\n\r\n`))
        let out = ""
        socket.on("data", (d) => {
          out += d
        })
        socket.on("end", () => resolve(out))
        socket.on("error", reject)
      })
    const before = t.errors.length
    expect(await raw("TRACE /discord/callback HTTP/1.1")).toMatch(/^HTTP\/1.1 40[05]/)
    expect(await raw("GET // HTTP/1.1")).toStartWith("HTTP/1.1 400")
    expect(t.errors).toHaveLength(before)
  })

  test("$linkedUrl and the memory store warning", async () => {
    const t = await setup()
    expect(await t.exec("$linkedUrl")).toBe("https://bot.test/discord/linked-role")
    expect(String(t.errors[0])).toContain("memory")
  })
})
