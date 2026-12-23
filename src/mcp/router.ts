import { Router, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { buildServer } from "./tools";
import { looksLikeKey, resolveKey } from "./keys";

/**
 * The Claude connector endpoint (remote MCP server, Streamable HTTP, stateless).
 *
 * Mounted at /mcp, outside /api, so nothing about the app's own routes changes. Authenticated with a personal
 * access key (Settings → Claude connector), sent either as `Authorization: Bearer <key>` or as the last part of
 * the URL (/mcp/<key>) for clients that only take a URL. The key's user is who every tool acts as.
 */
const router = Router();

// Generous for one person's assistant, but stops a leaked key from hammering the server.
router.use(
  rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { jsonrpc: "2.0", error: { code: -32000, message: "Too many requests, slow down." }, id: null },
  }),
);

const rpcError = (res: Response, status: number, message: string) =>
  res.status(status).json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });

function keyFrom(req: Request): string | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ") && looksLikeKey(auth.slice(7).trim())) return auth.slice(7).trim();
  const fromPath = req.params.key;
  if (typeof fromPath === "string" && looksLikeKey(fromPath)) return fromPath;
  return null;
}

async function handle(req: Request, res: Response) {
  if (req.method !== "POST") {
    // Stateless server: no server-initiated stream (GET) and no sessions to end (DELETE).
    res.setHeader("Allow", "POST");
    return rpcError(res, 405, "Method not allowed.");
  }
  const raw = keyFrom(req);
  if (!raw) return rpcError(res, 401, "Missing access key. Create one in EMS: Settings → Claude connector.");
  const owner = await resolveKey(raw);
  if (!owner) return rpcError(res, 401, "This access key is invalid or has been revoked.");

  try {
    const server = buildServer({ userId: owner.userId, tokenVersion: owner.tokenVersion });
    // No sessionIdGenerator = stateless: every request stands alone, nothing kept in memory between calls.
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP request failed:", err);
    if (!res.headersSent) rpcError(res, 500, "Internal server error.");
  }
}

router.all("/", handle);
router.all("/:key", handle);

export default router;
