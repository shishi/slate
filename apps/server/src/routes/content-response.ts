import type { Context } from "hono";
import type { OpenedContent } from "../vault/vault-reader";

export async function contentResponse(
  context: Context,
  content: OpenedContent,
  status: 200 | 206,
  headers: Record<string, string>,
  range?: [number, number],
): Promise<Response> {
  if (context.req.method === "HEAD") {
    await content.close();
    return new Response(null, { status, headers });
  }
  return new Response(content.stream(range), { status, headers });
}
