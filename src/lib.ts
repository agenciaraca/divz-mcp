/** Uso como biblioteca (ex.: servidor MCP remoto do DIVZ). */
export { DivzClient, DivzApiError, type DivzClientOptions } from "./client.js"
export { registerDivzTools, type DivzToolOptions } from "./tools.js"
export { VERSION } from "./version.js"
export { createDivzServer, INSTRUCTIONS, type CreateDivzServerOptions } from "./create.js"
