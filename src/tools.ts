/**
 * Ferramentas do servidor MCP do DIVZ. Registradas por `registerDivzTools`, que
 * serve tanto o bin stdio quanto o servidor remoto (HTTP).
 *
 * Princípios:
 * - Só operações reversíveis. Excluir projeto/branch e PITR ficam de fora de
 *   propósito: são irreversíveis e estariam a uma frase de distância.
 * - O escopo da API key manda. Uma chave READ recebe 403 em mutação, e o SQL
 *   dela roda numa transação READ ONLY no servidor (um comando por chamada).
 * - `readOnly` esconde as ferramentas de escrita; `project` trava o servidor num
 *   projeto só (o agente não vê nem mexe nos outros).
 * - Credencial só sai por ferramenta que avisa que devolve segredo.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { DivzClient } from "./client.js"

export interface DivzToolOptions {
  /** Esconde as ferramentas que escrevem. */
  readOnly?: boolean
  /** Trava o servidor neste projeto (id, slug ou nome). */
  project?: string
  /** Base das páginas de documentação usadas por search_docs. */
  docsUrl?: string
}

type Result = { content: { type: "text"; text: string }[]; isError?: boolean }
const ok = (data: unknown): Result => ({ content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] })
const fail = (msg: string): Result => ({ content: [{ type: "text", text: msg }], isError: true })

/** Literal SQL seguro (aspas simples duplicadas). Usado só em consultas de catálogo. */
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`
const IDENT = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
const RISKY = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }

export function registerDivzTools(server: McpServer, client: DivzClient, opts: DivzToolOptions = {}) {
  const docsUrl = (opts.docsUrl ?? "https://divz.com.br").replace(/\/+$/, "")
  const locked = opts.project

  // Com projeto travado, o parâmetro vira opcional e qualquer outro valor é recusado.
  const projectArg = locked
    ? z.string().optional().describe(`Ignored: this server is locked to project "${locked}".`)
    : z.string().describe("Project id, slug or name (see list_projects)")

  async function project(ref?: string) {
    if (locked) {
      const p = await client.resolveProject(locked)
      if (ref && ![p.id, p.slug, p.name].includes(ref)) throw new Error(`This MCP server is locked to project "${locked}".`)
      return p
    }
    if (!ref) throw new Error("Missing project. Call list_projects first.")
    return client.resolveProject(ref)
  }

  type Handler = (args: any) => Promise<Result>
  function tool(name: string, title: string, description: string, schema: Record<string, z.ZodTypeAny>, annotations: Record<string, boolean>, handler: Handler) {
    const writes = annotations.readOnlyHint === false
    if (writes && opts.readOnly) return
    server.registerTool(name, { title, description, inputSchema: schema, annotations: { title, ...annotations } }, async (args: any) => {
      try { return await handler(args) } catch (e: any) { return fail(e?.message ?? String(e)) }
    })
  }

  const rows = async (projectId: string, sql: string, max = 1000) => (await client.query(projectId, sql, max)).rows ?? []

  // ───────────────────────── Projetos ─────────────────────────
  tool("list_projects", "List projects",
    "List the DIVZ PostgreSQL projects (databases) of this account with status, region and branches. A project in PROVISIONING does not accept connections yet.",
    {}, READ, async () => {
      let list = await client.listProjects()
      if (locked) { const p = await project(); list = list.filter((x) => x.id === p.id) }
      return ok(list.map((p) => ({
        id: p.id, name: p.name, slug: p.slug, status: p.status, region: p.region, pgVersion: p.pgVersion,
        createdAt: p.createdAt, branches: (p.branches ?? []).map((b: any) => b.name),
      })))
    })

  tool("describe_project", "Describe project",
    "Overview of one DIVZ project: status, region, Postgres version, branches, size, tables, connections, cache hit ratio and largest tables. No secrets.",
    { project: projectArg }, READ, async ({ project: ref }) => {
      const p = await project(ref)
      const [stats, branches] = await Promise.all([
        client.get(`/api/v1/projects/${p.id}/stats`).catch(() => null),
        client.get(`/api/v1/projects/${p.id}/branches`).catch(() => null),
      ])
      const { live, ...s } = stats ?? {}
      return ok({
        id: p.id, name: p.name, slug: p.slug, status: p.status, region: p.region, pgVersion: p.pgVersion,
        branches: branches?.branches ?? [], stats: stats ? { ...s, qps: live?.qps ?? null, p99ms: live?.p99ms ?? null } : null,
      })
    })

  tool("create_project", "Create project",
    "Create a new serverless PostgreSQL project on DIVZ. It becomes ACTIVE in seconds; then use get_connection_string.",
    { name: z.string().min(1).max(60).describe("Project name") }, WRITE,
    async ({ name }) => ok(await client.post("/api/v1/projects", { name })))

  tool("project_stats", "Project stats",
    "Live statistics of a DIVZ project: size, table count, connections, cache hit ratio, QPS, p99 latency and largest tables.",
    { project: projectArg }, READ, async ({ project: ref }) => {
      const p = await project(ref)
      const { live, ...rest } = await client.get(`/api/v1/projects/${p.id}/stats`)
      return ok({ ...rest, qps: live?.qps ?? null, p99ms: live?.p99ms ?? null })
    })

  tool("project_activity", "Project activity",
    "Latest audited actions on a DIVZ project (who changed what and when).",
    { project: projectArg }, READ, async ({ project: ref }) => {
      const p = await project(ref)
      return ok(await client.get(`/api/v1/projects/${p.id}/activity`))
    })

  // ───────────────────────── SQL ─────────────────────────
  tool("run_sql", "Run SQL",
    "Run one SQL statement on the main branch of a DIVZ project and return the rows (max 1000). With a READ API key the server runs it inside a READ ONLY transaction and accepts a single statement. For several writes that must succeed together, use run_sql_transaction.",
    { project: projectArg, sql: z.string().min(1).describe("SQL to run"), max_rows: z.number().int().min(1).max(1000).optional().describe("Row limit, default 200") },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async ({ project: ref, sql, max_rows }) => {
      const p = await project(ref)
      return ok(await client.query(p.id, sql, max_rows ?? 200))
    })

  // run_sql precisa existir também no modo só leitura: lá ele é seguro porque a
  // chave READ força a transação READ ONLY no servidor. Registramos uma versão
  // marcada como leitura quando readOnly está ligado.
  if (opts.readOnly) {
    server.registerTool("run_sql", {
      title: "Run SQL (read-only)",
      description: "Run one read-only SQL statement (SELECT, SHOW, EXPLAIN) on a DIVZ project and return the rows (max 1000). Writes are refused. Use a READ API key so the server enforces it.",
      inputSchema: { project: projectArg, sql: z.string().min(1), max_rows: z.number().int().min(1).max(1000).optional() },
      annotations: { title: "Run SQL (read-only)", ...READ },
    }, async ({ project: ref, sql, max_rows }: any) => {
      try {
        if (!/^\s*(select|with|show|explain|values|table)\b/i.test(sql)) return fail("Read-only mode: only SELECT/WITH/SHOW/EXPLAIN/VALUES/TABLE are allowed.")
        const p = await project(ref)
        return ok(await client.query(p.id, sql, max_rows ?? 200))
      } catch (e: any) { return fail(e?.message ?? String(e)) }
    })
  }

  tool("run_sql_transaction", "Run SQL transaction",
    "Run several SQL statements in ONE transaction on a DIVZ project: either all apply or none does. Good for migrations (CREATE TABLE + INDEX + data). Requires a READ_WRITE API key. Test risky migrations on a branch first (create_branch).",
    { project: projectArg, statements: z.array(z.string().min(1)).min(1).max(100).describe("Statements in order, without BEGIN/COMMIT") },
    RISKY, async ({ project: ref, statements }) => {
      const p = await project(ref)
      const body = statements.map((s: string) => s.trim().replace(/;+\s*$/, "")).join(";\n")
      if (/^\s*(begin|commit|rollback)\b/im.test(body)) return fail("Do not include BEGIN/COMMIT/ROLLBACK: the transaction is opened and closed for you.")
      await client.query(p.id, `BEGIN;\n${body};\nCOMMIT;`)
      return ok({ committed: true, statements: statements.length })
    })

  tool("explain_sql", "Explain SQL",
    "Show the PostgreSQL execution plan of a query. With analyze=true the query is executed to measure real times (only allowed for plain SELECT).",
    { project: projectArg, sql: z.string().min(1), analyze: z.boolean().optional().describe("Execute and measure (SELECT only). Default false") },
    READ, async ({ project: ref, sql, analyze }) => {
      if (analyze) {
        const writes = /\b(insert|update|delete|merge|create|drop|alter|truncate|grant|revoke|call|do|copy|refresh|vacuum|reindex|cluster|lock|set)\b/i
        if (!/^\s*(select|values|table)\b/i.test(sql) || writes.test(sql)) return fail("analyze=true only runs plain SELECT statements. Use analyze=false for anything else.")
      }
      const p = await project(ref)
      const r = await client.query(p.id, `EXPLAIN (FORMAT TEXT${analyze ? ", ANALYZE, BUFFERS" : ""}) ${sql.trim().replace(/;+\s*$/, "")}`, 1000)
      return ok((r.rows ?? []).map((x: any) => x["QUERY PLAN"]).join("\n"))
    })

  tool("list_slow_queries", "List slow queries",
    "Top queries by total execution time from pg_stat_statements (calls, mean and total ms). If the extension is missing, install it with install_extension name=pg_stat_statements.",
    { project: projectArg, limit: z.number().int().min(1).max(50).optional() }, READ,
    async ({ project: ref, limit }) => {
      const p = await project(ref)
      try {
        return ok(await rows(p.id, `SELECT left(query, 500) AS query, calls, round(total_exec_time::numeric, 1) AS total_ms,
          round(mean_exec_time::numeric, 2) AS mean_ms, rows FROM pg_stat_statements
          WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
          ORDER BY total_exec_time DESC LIMIT ${limit ?? 10}`))
      } catch (e: any) {
        return fail(`${e.message}\n\npg_stat_statements is not available on this project. Install it with install_extension (name: pg_stat_statements) and run the workload again.`)
      }
    })

  // ───────────────────────── Schema ─────────────────────────
  tool("list_tables", "List tables",
    "List tables of a schema (default public) with estimated row count, total size and whether Row Level Security is on.",
    { project: projectArg, schema: z.string().regex(IDENT).optional() }, READ, async ({ project: ref, schema }) => {
      const p = await project(ref)
      return ok(await rows(p.id, `SELECT c.relname AS table, c.reltuples::bigint AS estimated_rows,
        pg_size_pretty(pg_total_relation_size(c.oid)) AS size, c.relrowsecurity AS rls
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${lit(schema ?? "public")} AND c.relkind IN ('r','p') ORDER BY 1`))
    })

  tool("describe_table", "Describe table",
    "Full definition of one table: columns (type, null, default), primary/foreign keys and constraints, indexes, RLS status and policies, size.",
    { project: projectArg, table: z.string().regex(IDENT), schema: z.string().regex(IDENT).optional() }, READ,
    async ({ project: ref, table, schema }) => {
      const p = await project(ref)
      const s = lit(schema ?? "public"), t = lit(table)
      const rel = `(SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${s} AND c.relname = ${t})`
      const [columns, constraints, indexes, info, policies] = await Promise.all([
        rows(p.id, `SELECT column_name AS name, CASE WHEN data_type = 'USER-DEFINED' OR data_type = 'ARRAY' THEN udt_name ELSE data_type END AS type,
          is_nullable = 'YES' AS nullable, column_default AS default FROM information_schema.columns
          WHERE table_schema = ${s} AND table_name = ${t} ORDER BY ordinal_position`),
        rows(p.id, `SELECT conname AS name, contype AS kind, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = ${rel} ORDER BY contype, conname`),
        rows(p.id, `SELECT indexname AS name, indexdef AS definition FROM pg_indexes WHERE schemaname = ${s} AND tablename = ${t} ORDER BY 1`),
        rows(p.id, `SELECT relrowsecurity AS rls, relforcerowsecurity AS rls_forced, reltuples::bigint AS estimated_rows,
          pg_size_pretty(pg_total_relation_size(oid)) AS size FROM pg_class WHERE oid = ${rel}`),
        rows(p.id, `SELECT policyname AS name, cmd, roles, qual AS using, with_check FROM pg_policies WHERE schemaname = ${s} AND tablename = ${t}`),
      ])
      if (!columns.length) return fail(`Table ${schema ?? "public"}.${table} not found. Call list_tables.`)
      const kinds: Record<string, string> = { p: "primary key", f: "foreign key", u: "unique", c: "check", x: "exclusion" }
      return ok({ table: `${schema ?? "public"}.${table}`, ...(info[0] ?? {}), columns,
        constraints: constraints.map((c: any) => ({ ...c, kind: kinds[c.kind] ?? c.kind })), indexes, policies })
    })

  tool("get_database_schema", "Get database schema",
    "Compact schema of a whole schema (default public): every table with its columns and types, plus primary and foreign keys. Use it before writing queries or migrations.",
    { project: projectArg, schema: z.string().regex(IDENT).optional() }, READ, async ({ project: ref, schema }) => {
      const p = await project(ref)
      const s = lit(schema ?? "public")
      const [cols, keys] = await Promise.all([
        rows(p.id, `SELECT table_name, string_agg(column_name || ' ' || udt_name || CASE WHEN is_nullable = 'NO' THEN ' not null' ELSE '' END, ', ' ORDER BY ordinal_position) AS columns
          FROM information_schema.columns WHERE table_schema = ${s} GROUP BY table_name ORDER BY table_name`),
        rows(p.id, `SELECT conrelid::regclass::text AS table_name, pg_get_constraintdef(oid) AS key FROM pg_constraint
          WHERE contype IN ('p','f') AND connamespace = ${s}::regnamespace ORDER BY 1`),
      ])
      const byTable: Record<string, string[]> = {}
      for (const k of keys as any[]) (byTable[k.table_name.replace(/^.*\./, "")] ??= []).push(k.key)
      return ok((cols as any[]).map((c) => `${c.table_name}(${c.columns})${byTable[c.table_name] ? "  " + byTable[c.table_name].join("; ") : ""}`).join("\n") || "(no tables)")
    })

  tool("generate_typescript_types", "Generate TypeScript types",
    "Generate TypeScript types (Row and Insert per table/view, plus enums) from the live schema of a DIVZ project. Paste the result into your app (e.g. src/db/types.ts).",
    { project: projectArg, schema: z.string().regex(IDENT).optional() }, READ, async ({ project: ref, schema }) => {
      const p = await project(ref)
      const s = lit(schema ?? "public")
      const [cols, enums] = await Promise.all([
        rows(p.id, `SELECT table_name, column_name, udt_name, is_nullable = 'YES' AS nullable, column_default IS NOT NULL OR is_identity = 'YES' AS has_default
          FROM information_schema.columns WHERE table_schema = ${s} ORDER BY table_name, ordinal_position`),
        rows(p.id, `SELECT t.typname AS name, array_agg(e.enumlabel ORDER BY e.enumsortorder) AS labels FROM pg_type t
          JOIN pg_enum e ON e.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = ${s} GROUP BY t.typname ORDER BY 1`),
      ])
      return ok(toTypeScript(cols as any[], enums as any[]))
    })

  // ───────────────────────── Saúde ─────────────────────────
  tool("get_advisors", "Get advisors",
    "Security and performance checks of a DIVZ project, each with a suggested fix: tables without RLS or without policies, SECURITY DEFINER functions without search_path, open IP access, foreign keys without index, tables without primary key, unused indexes, low cache hit ratio, dead tuples.",
    { project: projectArg, type: z.enum(["security", "performance", "all"]).optional() }, READ,
    async ({ project: ref, type }) => {
      const p = await project(ref)
      return ok(await advisors(client, p.id, type ?? "all"))
    })

  // ───────────────────────── Branches ─────────────────────────
  tool("list_branches", "List branches",
    "List the branches of a DIVZ project with parent, LSN and size. No credentials.",
    { project: projectArg }, READ, async ({ project: ref }) => {
      const p = await project(ref)
      const r = await client.get(`/api/v1/projects/${p.id}/branches`)
      return ok(r.branches ?? [])
    })

  tool("create_branch", "Create branch",
    "Create an instant copy-on-write branch of a DIVZ project (full copy of data and schema, no extra storage until it diverges). Use it to test migrations or give a preview environment its own database.",
    { project: projectArg, name: z.string().min(1).max(60).describe("New branch name") }, WRITE,
    async ({ project: ref, name }) => {
      const p = await project(ref)
      return ok(await client.post(`/api/v1/projects/${p.id}/branches`, { name }))
    })

  // ───────────────────────── Extensões ─────────────────────────
  tool("list_extensions", "List extensions",
    "PostgreSQL extensions installed and available on a DIVZ project (pgvector, PostGIS, pg_trgm, pg_stat_statements and others).",
    { project: projectArg }, READ, async ({ project: ref }) => {
      const p = await project(ref)
      return ok(await client.get(`/api/v1/projects/${p.id}/extensions`))
    })

  tool("install_extension", "Install extension",
    "Install a PostgreSQL extension from the DIVZ allowlist on a project. Call list_extensions to see what is available.",
    { project: projectArg, name: z.string().regex(/^[a-z0-9_\-]+$/).describe("e.g. vector, postgis, pg_trgm") }, WRITE,
    async ({ project: ref, name }) => {
      const p = await project(ref)
      return ok(await client.post(`/api/v1/projects/${p.id}/extensions`, { name }))
    })

  // ───────────────────────── Acesso e credenciais ─────────────────────────
  tool("get_connection_string", "Get connection string",
    "Return a PostgreSQL connection string for a DIVZ project. SECRET: it contains a password, do not paste it in public places; put it in an environment variable (DATABASE_URL). role=app (default) is the least-privilege role with RLS enforced, recommended for applications; role=owner has full rights, for migrations.",
    { project: projectArg, role: z.enum(["app", "owner"]).optional() }, READ, async ({ project: ref, role }) => {
      const p = await project(ref)
      const r = await client.get(`/api/v1/projects/${p.id}/roles`)
      const want = role ?? "app"
      if (want === "app" && !r.appRole) {
        return ok({ role: "owner", connectionString: r.owner?.connectionString, note: "This project has no app role yet. Create one with create_app_role (least privilege, RLS enforced) and use it in the application." })
      }
      const sel = want === "app" ? r.appRole : r.owner
      return ok({ role: want, name: sel?.name, connectionString: sel?.connectionString, ready: sel?.ready,
        note: sel?.ready === false ? "Password change still propagating; retry in a few seconds." : undefined })
    })

  tool("list_roles", "List roles",
    "List the database roles of a DIVZ project (owner, app role, extra roles) WITH their connection strings. SECRET: the answer contains passwords.",
    { project: projectArg }, READ, async ({ project: ref }) => {
      const p = await project(ref)
      return ok(await client.get(`/api/v1/projects/${p.id}/roles`))
    })

  tool("create_app_role", "Create app role",
    "Create the application role of a DIVZ project (least privilege, Row Level Security enforced, not owner). Returns its connection string (secret).",
    { project: projectArg }, WRITE, async ({ project: ref }) => {
      const p = await project(ref)
      return ok(await client.post(`/api/v1/projects/${p.id}/roles/app`))
    })

  tool("rotate_app_role", "Rotate app role password",
    "Rotate the app role password. The old connection string keeps working until ready=true (check with list_roles); then update the application.",
    { project: projectArg }, WRITE, async ({ project: ref }) => {
      const p = await project(ref)
      return ok(await client.post(`/api/v1/projects/${p.id}/roles/app/rotate`))
    })

  tool("rotate_credentials", "Rotate owner password",
    "Rotate the OWNER role password. Apps using the old owner connection string BREAK as soon as it propagates. Ask the user for confirmation before calling.",
    { project: projectArg }, RISKY, async ({ project: ref }) => {
      const p = await project(ref)
      return ok(await client.post(`/api/v1/projects/${p.id}/credentials/rotate`))
    })

  tool("get_ip_allow", "Get IP allowlist",
    "Show the IPs/CIDRs allowed to connect to a DIVZ project's database (empty = open to any IP, still protected by password and TLS).",
    { project: projectArg }, READ, async ({ project: ref }) => {
      const p = await project(ref)
      return ok(await client.get(`/api/v1/projects/${p.id}/ip-allow`))
    })

  tool("set_ip_allow", "Set IP allowlist",
    "REPLACE the IP allowlist of a DIVZ project with the given list (not an append: anything left out loses access). Read get_ip_allow first and keep the IPs that must stay. Empty list opens to all.",
    { project: projectArg, ips: z.array(z.string()).describe("COMPLETE list of IPs/CIDRs, e.g. [\"203.0.113.10\", \"10.0.0.0/8\"]") }, RISKY,
    async ({ project: ref, ips }) => {
      const p = await project(ref)
      const before = await client.get(`/api/v1/projects/${p.id}/ip-allow`)
      const after = await client.put(`/api/v1/projects/${p.id}/ip-allow`, { ips })
      return ok({ before: before.allowedIps, after: after.allowedIps })
    })

  // ───────────────────────── Documentação ─────────────────────────
  tool("search_docs", "Search DIVZ docs",
    "Search the DIVZ documentation and guides (connection, pooling, branches, PITR, backup, pgvector, migration, security, pricing, API, MCP) and return the most relevant pages as text.",
    { query: z.string().min(2).describe("What to look for, in English or Portuguese") },
    { ...READ, openWorldHint: true }, async ({ query }) => ok(await searchDocs(docsUrl, query)))
}

// ───────────────────────── Advisors ─────────────────────────
interface Finding { level: "warn" | "info"; category: "security" | "performance"; check: string; detail: string; fix: string }

async function advisors(client: DivzClient, projectId: string, type: "security" | "performance" | "all"): Promise<Finding[] | string> {
  const q = async (sql: string) => { try { return (await client.query(projectId, sql, 1000)).rows ?? [] } catch { return [] } }
  const out: Finding[] = []

  if (type !== "performance") {
    const noRls = await q(`SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity ORDER BY 1`)
    if (noRls.length) out.push({ level: "info", category: "security", check: "rls_disabled",
      detail: `Tables without Row Level Security: ${noRls.map((r: any) => r.t).join(", ")}.`,
      fix: "If end users reach these tables through the app role or the Data API, run ALTER TABLE <t> ENABLE ROW LEVEL SECURITY and add policies." })

    const noPolicy = await q(`SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity
      AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname) ORDER BY 1`)
    if (noPolicy.length) out.push({ level: "warn", category: "security", check: "rls_without_policy",
      detail: `RLS is on but there is no policy, so non-owner roles see nothing: ${noPolicy.map((r: any) => r.t).join(", ")}.`,
      fix: "CREATE POLICY ... ON <t> FOR SELECT USING (...) for each access pattern." })

    const definer = await q(`SELECT p.proname AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prosecdef
      AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}'::text[])) c WHERE c LIKE 'search_path=%')`)
    if (definer.length) out.push({ level: "warn", category: "security", check: "security_definer_search_path",
      detail: `SECURITY DEFINER functions without a fixed search_path: ${definer.map((r: any) => r.f).join(", ")}.`,
      fix: "ALTER FUNCTION <f> SET search_path = pg_catalog, public;" })

    const pubCreate = await q(`SELECT has_schema_privilege('public', 'public', 'CREATE') AS v`)
    if (pubCreate[0]?.v === true) out.push({ level: "warn", category: "security", check: "public_schema_create",
      detail: "Any role can create objects in schema public.", fix: "REVOKE CREATE ON SCHEMA public FROM PUBLIC;" })

    try {
      const ip = await client.get(`/api/v1/projects/${projectId}/ip-allow`)
      if (!(ip?.allowedIps ?? []).length) out.push({ level: "info", category: "security", check: "ip_allowlist_open",
        detail: "The database accepts connections from any IP (still protected by password and TLS).",
        fix: "If your app runs on fixed IPs, restrict access with set_ip_allow." })
    } catch { /* sem permissão: ignora */ }
  }

  if (type !== "security") {
    const fkNoIdx = await q(`SELECT c.conrelid::regclass::text AS t, c.conname AS fk FROM pg_constraint c
      WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
      AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1]) ORDER BY 1`)
    if (fkNoIdx.length) out.push({ level: "warn", category: "performance", check: "unindexed_foreign_keys",
      detail: `Foreign keys without an index on the referencing column: ${fkNoIdx.map((r: any) => `${r.t}.${r.fk}`).join(", ")}.`,
      fix: "CREATE INDEX ON <table> (<fk column>); speeds up joins and deletes on the parent table." })

    const noPk = await q(`SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
      AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'p') ORDER BY 1`)
    if (noPk.length) out.push({ level: "warn", category: "performance", check: "no_primary_key",
      detail: `Tables without primary key: ${noPk.map((r: any) => r.t).join(", ")}.`,
      fix: "Add a primary key (e.g. id bigint generated always as identity primary key)." })

    const unused = await q(`SELECT s.relname AS t, s.indexrelname AS i, pg_size_pretty(pg_relation_size(s.indexrelid)) AS size
      FROM pg_stat_user_indexes s JOIN pg_index x ON x.indexrelid = s.indexrelid
      WHERE s.idx_scan = 0 AND NOT x.indisunique AND NOT x.indisprimary AND pg_relation_size(s.indexrelid) > 1048576 ORDER BY pg_relation_size(s.indexrelid) DESC`)
    if (unused.length) out.push({ level: "info", category: "performance", check: "unused_indexes",
      detail: `Indexes never used since the last stats reset: ${unused.map((r: any) => `${r.i} on ${r.t} (${r.size})`).join(", ")}.`,
      fix: "Confirm over a full business cycle, then DROP INDEX to save space and speed up writes." })

    const cache = await q(`SELECT sum(heap_blks_hit)::float / nullif(sum(heap_blks_hit) + sum(heap_blks_read), 0) AS ratio,
      sum(heap_blks_read) AS reads FROM pg_statio_user_tables`)
    const ratio = Number(cache[0]?.ratio), reads = Number(cache[0]?.reads)
    if (Number.isFinite(ratio) && reads > 1000 && ratio < 0.99) out.push({ level: "warn", category: "performance", check: "low_cache_hit",
      detail: `Cache hit ratio is ${(ratio * 100).toFixed(1)}% (healthy is above 99%).`,
      fix: "Check list_slow_queries for full scans, add indexes, or move to a plan with more memory." })

    const dead = await q(`SELECT relname AS t, n_dead_tup AS dead, n_live_tup AS live FROM pg_stat_user_tables
      WHERE n_dead_tup > 10000 AND n_dead_tup > 0.2 * greatest(n_live_tup, 1) ORDER BY n_dead_tup DESC LIMIT 10`)
    if (dead.length) out.push({ level: "info", category: "performance", check: "dead_tuples",
      detail: `Tables with many dead rows: ${dead.map((r: any) => `${r.t} (${r.dead} dead / ${r.live} live)`).join(", ")}.`,
      fix: "Autovacuum should catch up; for a one-off, run VACUUM (ANALYZE) <table>." })
  }

  return out.length ? out : "No issues found by the DIVZ advisors."
}

// ───────────────────────── TypeScript ─────────────────────────
function pascal(s: string) { return s.replace(/(^|[_\-\s]+)([a-zA-Z0-9])/g, (_, __, c) => c.toUpperCase()) }

function tsType(udt: string, enums: Set<string>): string {
  if (udt.startsWith("_")) { const inner = tsType(udt.slice(1), enums); return /[| ]/.test(inner) ? `(${inner})[]` : `${inner}[]` }
  if (enums.has(udt)) return pascal(udt)
  switch (udt) {
    case "int2": case "int4": case "float4": case "float8": case "oid": return "number"
    case "int8": case "numeric": case "money": return "string" // o driver pg devolve texto para não perder precisão
    case "bool": return "boolean"
    case "json": case "jsonb": return "Json"
    default: return "string" // text, varchar, uuid, datas, bytea (hex), vector, inet…
  }
}

function toTypeScript(cols: { table_name: string; column_name: string; udt_name: string; nullable: boolean; has_default: boolean }[], enums: { name: string; labels: string[] | string }[]): string {
  const enumNames = new Set(enums.map((e) => e.name))
  const out: string[] = ["// Generated by DIVZ MCP (generate_typescript_types). Do not edit by hand.", "",
    "export type Json = string | number | boolean | null | { [key: string]: Json } | Json[]", ""]
  for (const e of enums) {
    const labels = Array.isArray(e.labels) ? e.labels : String(e.labels).replace(/^\{|\}$/g, "").split(",")
    out.push(`export type ${pascal(e.name)} = ${labels.map((l) => JSON.stringify(l.replace(/^"|"$/g, ""))).join(" | ")}`)
  }
  if (enums.length) out.push("")
  const tables = new Map<string, typeof cols>()
  for (const c of cols) { if (!tables.has(c.table_name)) tables.set(c.table_name, []); tables.get(c.table_name)!.push(c) }
  for (const [t, cs] of tables) {
    const name = pascal(t)
    out.push(`export interface ${name} {`)
    for (const c of cs) out.push(`  ${JSON.stringify(c.column_name)}: ${tsType(c.udt_name, enumNames)}${c.nullable ? " | null" : ""}`)
    out.push("}", `export interface ${name}Insert {`)
    for (const c of cs) out.push(`  ${JSON.stringify(c.column_name)}${c.nullable || c.has_default ? "?" : ""}: ${tsType(c.udt_name, enumNames)}${c.nullable ? " | null" : ""}`)
    out.push("}", "")
  }
  out.push("export interface Database {")
  for (const t of tables.keys()) out.push(`  ${JSON.stringify(t)}: { Row: ${pascal(t)}; Insert: ${pascal(t)}Insert }`)
  out.push("}")
  return out.join("\n")
}

// ───────────────────────── Docs ─────────────────────────
function htmlToText(html: string): string {
  const main = html.match(/<main[\s\S]*?<\/main>/i)?.[0] ?? html
  return main.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/(p|h[1-6]|li|tr|pre|div)>/gi, "\n").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim()
}

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")

async function searchDocs(base: string, query: string): Promise<string> {
  const index = await (await fetch(`${base}/llms.txt`)).text()
  const entries = [...index.matchAll(/^- \[([^\]]+)\]\(([^)]+)\):?\s*(.*)$/gm)].map((m) => ({ title: m[1], url: m[2], summary: m[3] }))
  const terms = norm(query).split(/[^a-z0-9]+/).filter((t) => t.length > 2)
  const scored = entries.map((e) => {
    const hay = norm(`${e.title} ${e.url} ${e.summary}`)
    return { ...e, score: terms.reduce((n, t) => n + (hay.includes(t) ? (norm(e.title).includes(t) ? 3 : 1) : 0), 0) }
  }).filter((e) => e.score > 0).sort((a, b) => b.score - a.score).slice(0, 3)
  if (!scored.length) return `No page matched "${query}". Index of the documentation:\n\n${index}`
  const pages = await Promise.all(scored.map(async (e) => {
    try { return `# ${e.title}\n${e.url}\n\n${htmlToText(await (await fetch(e.url)).text()).slice(0, 6000)}` }
    catch { return `# ${e.title}\n${e.url}\n\n${e.summary}` }
  }))
  return pages.join("\n\n---\n\n")
}
