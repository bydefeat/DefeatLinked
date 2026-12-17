import assert from "node:assert/strict"
import { createServer } from "node:http"
import { connect } from "node:net"
import { Container, compile, DefeatClient, run } from "@bydefeat/defeatscript"
import { defeatLinked, LINKED_EVENTS } from "../dist/index.js"

const ext = defeatLinked({ clientId: "1", clientSecret: "s", url: "https://bot.test/discord/" })
const client = new DefeatClient({ token: "t", extensions: [ext] })
const exec = (code) =>
  run(compile(code, client.registry), {
    data: { client, container: new Container(), message: { id: "m", channel_id: "c", author: { id: "u" } }, args: [] },
  })

const names = new Set(client.registry.names())
for (const name of ["$linkedUrl", "$isLinked", "$setRoleConnection", "$setLinkedValue", "$unlinkUser", "$linkedUsers"])
  assert.ok(names.has(name), name)
assert.deepEqual(LINKED_EVENTS, ["userLinked", "userUnlinked"])
assert.equal(await exec("$linkedUrl"), "https://bot.test/discord/linked-role")
assert.equal(await ext.linked.open(await ext.linked.seal("token")), "token")
assert.equal((await ext.handle(new Request("https://bot.test/discord/linked-role"))).status, 503)
const server = createServer(ext.listener)
await new Promise((resolve) => server.listen(0, resolve))
const res = await fetch(`http://localhost:${server.address().port}/discord/linked-role`)
assert.equal(res.status, 503)
const trace = await new Promise((resolve, reject) => {
  const socket = connect(server.address().port, "127.0.0.1", () =>
    socket.end("TRACE / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"),
  )
  let out = ""
  socket.on("data", (d) => {
    out += d
  })
  socket.on("end", () => resolve(out))
  socket.on("error", reject)
})
assert.match(trace, /^HTTP\/1.1 40[05]/)
server.close()
console.log(`${"Deno" in globalThis ? `deno ${Deno.version.deno}` : `node ${process.version}`} smoke ok`)
