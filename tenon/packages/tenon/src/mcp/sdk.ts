import { ListToolsResultSchema, ToolSchema } from "@modelcontextprotocol/sdk/types.js"

export { Client } from "@modelcontextprotocol/sdk/client/index.js"
export { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
export { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"
export { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
export { UnauthorizedError, auth as authorize } from "@modelcontextprotocol/sdk/client/auth.js"
export {
  CallToolResultSchema,
  ListRootsRequestSchema,
  LoggingMessageNotificationSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js"

export const TolerantListToolsResultSchema = ListToolsResultSchema.extend({
  tools: ToolSchema.omit({ outputSchema: true }).array(),
})
