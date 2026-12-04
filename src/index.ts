#!/usr/bin/env node
/**
 * DIVZ MCP server (stdio).
 *
 *   DIVZ_API_KEY    required. Create it at console.divz.com.br → Settings → API keys.
 *                   A READ key makes the server read-only on the DIVZ side.
 *   DIVZ_READ_ONLY  optional ("1"/"true"): hide every tool that writes.
 *   DIVZ_PROJECT    optional: lock the server to one project (id, slug or name).
 *   DIVZ_API_URL    optional, default https://api.divz.com.br
 *
 * Flags with the same meaning: --read-only, --project=<ref>.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { createDivzServer } from "./create.js"
import { VERSION } from "./version.js"

const args = process.argv.slice(2)
const flag = (name: string) => args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`))
const flagValue = (name: string) => flag(name)?.split("=").slice(1).join("=") || undefined
const truthy = (v?: string) => !!v && /^(1|true|yes|on)$/i.test(v)

if (flag("version")) { console.log(VERSION); process.exit(0) }

const apiKey = process.env.DIVZ_API_KEY
if (!apiKey) {
  console.error("DIVZ MCP: set DIVZ_API_KEY (create one at https://console.divz.com.br → Settings → API keys).")
  process.exit(1)
}

const readOnly = !!flag("read-only") || truthy(process.env.DIVZ_READ_ONLY)
const project = flagValue("project") ?? process.env.DIVZ_PROJECT

const server = createDivzServer({ apiKey, apiUrl: process.env.DIVZ_API_URL, readOnly, project })

await server.connect(new StdioServerTransport())
console.error(`DIVZ MCP ${VERSION} ready (stdio${readOnly ? ", read-only" : ""}${project ? `, project ${project}` : ""}).`)
