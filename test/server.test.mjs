// Testes de ponta a ponta: cliente MCP real ↔ servidor stdio ↔ API DIVZ falsa.
import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const PROJECTS = [
  { id: "p1", name: "Loja", slug: "loja", status: "ACTIVE", region: "br", pgVersion: 16, branches: [{ name: "main" }] },
  { id: "p2", name: "Blog", slug: "blog", status: "ACTIVE", region: "de", pgVersion: 16, branches: [{ name: "main" }] },
]
const calls = []
let api, apiUrl

function answerSql(sql) {
  if (/information_schema\.columns/.test(sql) && /has_default/.test(sql)) return [
    { table_name: "pedidos", column_name: "id", udt_name: "int8", nullable: false, has_default: true },
    { table_name: "pedidos", column_name: "status", udt_name: "status_pedido", nullable: false, has_default: false },
    { table_name: "pedidos", column_name: "itens", udt_name: "jsonb", nullable: true, has_default: false },
    { table_name: "pedidos", column_name: "tags", udt_name: "_text", nullable: true, has_default: false },
  ]
  if (/pg_enum/.test(sql)) return [{ name: "status_pedido", labels: ["novo", "pago"] }]
  if (/^EXPLAIN/.test(sql)) return [{ "QUERY PLAN": "Seq Scan on pedidos" }]
  if (/relrowsecurity AND NOT EXISTS|AND c.relrowsecurity/.test(sql)) return []
  if (/NOT c.relrowsecurity/.test(sql)) return [{ t: "pedidos" }]
  if (/contype = 'f'/.test(sql) && /indkey\[0\]/.test(sql)) return [{ t: "itens", fk: "itens_pedido_fk" }]
  return [{ ok: 1 }]
}

before(async () => {
  api = http.createServer((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null })
      const send = (code, data) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(data)) }
      if (req.headers.authorization !== "Bearer divz_test") return send(401, { error: "não autorizado" })
      const u = req.url
      if (u === "/api/v1/projects" && req.method === "GET") return send(200, PROJECTS)
      if (u === "/api/v1/projects" && req.method === "POST") return send(201, { id: "p3", name: JSON.parse(body).name, status: "PROVISIONING" })
      if (/\/query$/.test(u)) { const sql = JSON.parse(body).sql; return send(200, { columns: [], rows: answerSql(sql), rowCount: 1 }) }
      if (/\/roles$/.test(u)) return send(200, { appRole: { name: "loja_app", connectionString: "postgresql://loja_app:x@db.divz.com.br/loja", ready: true }, owner: { name: "loja_owner", connectionString: "postgresql://loja_owner:y@db.divz.com.br/loja", ready: true }, extra: [] })
      if (/\/ip-allow$/.test(u)) return send(200, { allowedIps: [] })
      send(404, { error: "not found" })
    })
  })
  await new Promise((r) => api.listen(0, "127.0.0.1", r))
  apiUrl = `http://127.0.0.1:${api.address().port}`
})
after(() => api.close())

async function connect(env = {}, args = []) {
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["dist/index.js", ...args],
    env: { ...process.env, DIVZ_API_KEY: "divz_test", DIVZ_API_URL: apiUrl, ...env }, stderr: "pipe",
  })
  const client = new Client({ name: "test", version: "1" })
  await client.connect(transport)
  return client
}
const text = (r) => r.content.map((c) => c.text).join("")

test("lista as ferramentas com anotações e instruções", async () => {
  const c = await connect()
  const { tools } = await c.listTools()
  const names = tools.map((t) => t.name)
  for (const n of ["list_projects", "describe_project", "run_sql", "run_sql_transaction", "explain_sql", "list_slow_queries", "describe_table",
    "get_database_schema", "generate_typescript_types", "get_advisors", "create_branch", "get_connection_string", "search_docs", "set_ip_allow"]) {
    assert.ok(names.includes(n), `falta ${n}`)
  }
  assert.equal(tools.find((t) => t.name === "list_projects").annotations.readOnlyHint, true)
  assert.equal(tools.find((t) => t.name === "set_ip_allow").annotations.destructiveHint, true)
  assert.match(c.getInstructions() ?? "", /DIVZ/)
  await c.close()
})

test("modo só leitura esconde escrita e recusa SQL de escrita", async () => {
  const c = await connect({ DIVZ_READ_ONLY: "1" })
  const names = (await c.listTools()).tools.map((t) => t.name)
  for (const n of ["create_project", "create_branch", "run_sql_transaction", "set_ip_allow", "rotate_credentials", "install_extension"]) assert.ok(!names.includes(n), `${n} deveria sumir`)
  assert.ok(names.includes("run_sql"))
  const r = await c.callTool({ name: "run_sql", arguments: { project: "loja", sql: "DELETE FROM pedidos" } })
  assert.equal(r.isError, true)
  const ok = await c.callTool({ name: "run_sql", arguments: { project: "loja", sql: "select 1" } })
  assert.ok(!ok.isError)
  await c.close()
})

test("projeto travado: lista só ele e recusa outro", async () => {
  const c = await connect({}, ["--project=loja"])
  const list = JSON.parse(text(await c.callTool({ name: "list_projects", arguments: {} })))
  assert.deepEqual(list.map((p) => p.slug), ["loja"])
  const r = await c.callTool({ name: "list_tables", arguments: { project: "blog" } })
  assert.equal(r.isError, true)
  const ok = await c.callTool({ name: "list_tables", arguments: {} })
  assert.ok(!ok.isError)
  await c.close()
})

test("transação embrulha em BEGIN/COMMIT e recusa BEGIN do usuário", async () => {
  const c = await connect()
  calls.length = 0
  const r = await c.callTool({ name: "run_sql_transaction", arguments: { project: "loja", statements: ["create table a(id int);", "create index on a(id)"] } })
  assert.ok(!r.isError, text(r))
  const sql = calls.find((x) => /\/query$/.test(x.url)).body.sql
  assert.equal(sql, "BEGIN;\ncreate table a(id int);\ncreate index on a(id);\nCOMMIT;")
  const bad = await c.callTool({ name: "run_sql_transaction", arguments: { project: "loja", statements: ["commit", "drop table a"] } })
  assert.equal(bad.isError, true)
  await c.close()
})

test("explain com analyze só aceita SELECT puro", async () => {
  const c = await connect()
  const bad = await c.callTool({ name: "explain_sql", arguments: { project: "loja", sql: "delete from pedidos", analyze: true } })
  assert.equal(bad.isError, true)
  const bad2 = await c.callTool({ name: "explain_sql", arguments: { project: "loja", sql: "select * from f(); drop table x", analyze: true } })
  assert.equal(bad2.isError, true)
  const ok = await c.callTool({ name: "explain_sql", arguments: { project: "loja", sql: "select * from pedidos" } })
  assert.match(text(ok), /Seq Scan/)
  await c.close()
})

test("tipos TypeScript: enum, jsonb, array, opcionais no Insert", async () => {
  const c = await connect()
  const ts = text(await c.callTool({ name: "generate_typescript_types", arguments: { project: "loja" } }))
  assert.match(ts, /export type StatusPedido = "novo" \| "pago"/)
  assert.match(ts, /"id": string\n/)
  assert.match(ts, /"itens": Json \| null/)
  assert.match(ts, /"tags": string\[\] \| null/)
  assert.match(ts, /export interface PedidosInsert \{\n  "id"\?: string/)
  await c.close()
})

test("advisors acham RLS desligado e FK sem índice", async () => {
  const c = await connect()
  const r = JSON.parse(text(await c.callTool({ name: "get_advisors", arguments: { project: "loja" } })))
  const checks = r.map((f) => f.check)
  assert.ok(checks.includes("rls_disabled"))
  assert.ok(checks.includes("unindexed_foreign_keys"))
  assert.ok(checks.includes("ip_allowlist_open"))
  await c.close()
})

test("connection string usa o role de app por padrão", async () => {
  const c = await connect()
  const r = JSON.parse(text(await c.callTool({ name: "get_connection_string", arguments: { project: "loja" } })))
  assert.equal(r.role, "app")
  assert.match(r.connectionString, /loja_app/)
  await c.close()
})

test("identificador malicioso no describe_table é recusado pelo schema", async () => {
  const c = await connect()
  const r = await c.callTool({ name: "describe_table", arguments: { project: "loja", table: "x'; drop table y; --" } })
  assert.equal(r.isError, true)
  await c.close()
})

test("chave errada vira erro legível, sem derrubar o servidor", async () => {
  const c = await connect({ DIVZ_API_KEY: "divz_errada" })
  const r = await c.callTool({ name: "list_projects", arguments: {} })
  assert.equal(r.isError, true)
  assert.match(text(r), /401/)
  await c.close()
})
