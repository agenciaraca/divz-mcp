/**
 * Cliente HTTP mínimo da API do DIVZ. Usado pelo servidor stdio (bin) e pelo
 * servidor remoto (HTTP), por isso não lê variável de ambiente: recebe tudo.
 */
export interface DivzClientOptions {
  apiKey: string
  apiUrl?: string
  userAgent?: string
}

export class DivzApiError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export class DivzClient {
  readonly apiUrl: string
  private headers: Record<string, string>

  constructor(opts: DivzClientOptions) {
    this.apiUrl = (opts.apiUrl ?? "https://api.divz.com.br").replace(/\/+$/, "")
    this.headers = {
      Authorization: `Bearer ${opts.apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": opts.userAgent ?? "divz-mcp",
    }
  }

  async request(path: string, init?: RequestInit): Promise<any> {
    const r = await fetch(`${this.apiUrl}${path}`, { ...init, headers: { ...this.headers, ...(init?.headers ?? {}) } })
    const text = await r.text()
    let body: any
    try { body = JSON.parse(text) } catch { body = text }
    if (!r.ok) {
      const msg = typeof body === "object" && body?.error ? body.error : typeof body === "string" ? body : JSON.stringify(body)
      throw new DivzApiError(r.status, `DIVZ API ${r.status}: ${msg}`)
    }
    return body
  }

  get(path: string) { return this.request(path) }
  post(path: string, body: unknown = {}) { return this.request(path, { method: "POST", body: JSON.stringify(body) }) }
  put(path: string, body: unknown) { return this.request(path, { method: "PUT", body: JSON.stringify(body) }) }

  async listProjects(): Promise<any[]> { return this.get("/api/v1/projects") }

  /** Aceita id, slug ou nome. */
  async resolveProject(ref: string): Promise<any> {
    const projects = await this.listProjects()
    const p = projects.find((x) => x.id === ref || x.slug === ref || x.name === ref)
    if (!p) throw new Error(`Project not found: "${ref}". Call list_projects to see the available projects.`)
    return p
  }

  async query(projectId: string, sql: string, maxRows = 200): Promise<{ columns: string[]; rows: any[]; rowCount: number; truncated?: boolean; tookMs?: number }> {
    return this.post(`/api/v1/projects/${projectId}/query`, { sql, maxRows })
  }
}
