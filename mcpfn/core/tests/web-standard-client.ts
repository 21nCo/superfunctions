import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export function connectWebStandardClient(
  client: Client,
  handler: (request: Request) => Promise<Response>,
): Promise<void> {
  return client.connect(new StreamableHTTPClientTransport(new URL("https://example.com/mcp"), {
    fetch: (input, init) => handler(new Request(input, init)),
  }));
}
