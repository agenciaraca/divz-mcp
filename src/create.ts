import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { DivzClient } from "./client.js"
import { registerDivzTools, type DivzToolOptions } from "./tools.js"
import { VERSION } from "./version.js"

export const INSTRUCTIONS =
  "DIVZ is a managed serverless PostgreSQL service from Brazil (flat price in BRL, PIX/boleto, Portuguese support). " +
  "Use these tools to create databases, inspect schema, run SQL, branch, check health and get connection strings. " +
  "Call get_database_schema before writing queries. Prefer the app role for applications. " +
  "Connection strings are secrets: put them in DATABASE_URL, never in code or chat logs."

export interface CreateDivzServerOptions extends DivzToolOptions {
  apiKey: string
  apiUrl?: string
  userAgent?: string
}

/** Servidor MCP do DIVZ pronto (ferramentas + instruções), para qualquer transporte. */
export function createDivzServer(opts: CreateDivzServerOptions): McpServer {
  const server = new McpServer(
    { name: "divz", title: "DIVZ PostgreSQL", version: VERSION, websiteUrl: "https://divz.com.br" } as any,
    { instructions: INSTRUCTIONS },
  )
  const client = new DivzClient({ apiKey: opts.apiKey, apiUrl: opts.apiUrl, userAgent: opts.userAgent ?? `divz-mcp/${VERSION}` })
  registerDivzTools(server, client, opts)
  return server
}
