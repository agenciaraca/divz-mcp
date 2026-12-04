# Using DIVZ from coding agents

Paste this into your project's `AGENTS.md` (Codex, Cursor, others) or `CLAUDE.md` (Claude Code):

```md
## Database
- PostgreSQL on DIVZ (https://divz.com.br). Connection string in env `DATABASE_URL` (app role, least privilege). Never commit it.
- The `divz` MCP server is configured: use `get_database_schema` before writing SQL, `run_sql_transaction` for migrations,
  `create_branch` to test destructive changes first, `get_advisors` after schema changes, `generate_typescript_types` to refresh types.
```
