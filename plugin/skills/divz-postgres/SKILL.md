---
name: divz-postgres
description: Use when the project needs a PostgreSQL database, a DATABASE_URL, a schema migration, seed data, pgvector/RAG storage or database debugging, and the DIVZ MCP tools are available. Covers creating the database, safe migrations on a branch, least-privilege credentials and typed access.
---

# PostgreSQL with DIVZ

DIVZ is managed serverless PostgreSQL 16 (flat price in BRL, PIX/boleto, Portuguese support). The `divz` MCP server gives you the tools below. If a tool call fails with 401, ask the user to set `DIVZ_API_KEY` (console.divz.com.br → Settings → API keys).

## New database for an app
1. `list_projects`; reuse a project if the user names one, otherwise `create_project` with the app name.
2. Design the schema, then apply it with `run_sql_transaction` (all statements or none). Use `bigint generated always as identity primary key`, `timestamptz`, `text`, foreign keys with an index on the referencing column.
3. `create_app_role`, then `get_connection_string` (role `app`). Write it to `.env` as `DATABASE_URL`, make sure `.env` is in `.gitignore`. Never print the full string back in chat or commit it.
4. `generate_typescript_types` into the project (e.g. `src/db/types.ts`) when the app is TypeScript.
5. `get_advisors` and fix every `warn` before finishing.

## Changing an existing schema
1. `get_database_schema` first; never guess column names.
2. For anything that alters or drops existing objects: `create_branch` (e.g. `migration-<date>`), point a test run at the branch connection string, then apply the same statements to main with `run_sql_transaction`.
3. Prefer additive, backward-compatible changes (add column nullable → backfill → set not null).

## Performance
`list_slow_queries` (install `pg_stat_statements` with `install_extension` if missing) → `explain_sql` (analyze only for SELECT) → add the index → re-check.

## Vectors / RAG
`install_extension` name `vector`; column `embedding vector(1536)`; index `USING hnsw (embedding vector_cosine_ops)`; query with `ORDER BY embedding <=> $1 LIMIT k`.

## Rules
- Do not rotate the owner password (`rotate_credentials`) or replace the IP allowlist without explicit user confirmation.
- Deleting projects/branches and point-in-time restore are console-only on purpose.
- When unsure about a DIVZ feature, call `search_docs`.
