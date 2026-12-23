import crypto from "crypto";
import { prisma } from "../config/prisma";

/**
 * Personal access keys for the Claude connector (see router.ts). A key looks like
 * "ems_mcp_<43 random base64url chars>"; only its SHA-256 hash is stored, so a leaked database
 * row can't be turned back into a working key.
 */

const KEY_PREFIX = "ems_mcp_";

export const hashKey = (raw: string) => crypto.createHash("sha256").update(raw).digest("hex");

export function generateKey(): { raw: string; hash: string; prefix: string } {
  const raw = KEY_PREFIX + crypto.randomBytes(32).toString("base64url");
  return { raw, hash: hashKey(raw), prefix: raw.slice(0, KEY_PREFIX.length + 4) };
}

export const looksLikeKey = (value: string | undefined | null): value is string =>
  !!value && value.startsWith(KEY_PREFIX) && value.length > KEY_PREFIX.length + 20;

/** Only touch lastUsedAt this often per key, so a busy connector doesn't write on every call. */
const LAST_USED_EVERY_MS = 5 * 60 * 1000;

/** The user a key belongs to, or null if the key is unknown or revoked. */
export async function resolveKey(raw: string): Promise<{ keyId: number; userId: number; tokenVersion: number } | null> {
  const key = await prisma.mcpAccessKey.findUnique({
    where: { keyHash: hashKey(raw) },
    include: { user: { select: { id: true, tokenVersion: true } } },
  });
  if (!key || key.revokedAt) return null;
  if (!key.lastUsedAt || Date.now() - key.lastUsedAt.getTime() > LAST_USED_EVERY_MS) {
    prisma.mcpAccessKey
      .update({ where: { id: key.id }, data: { lastUsedAt: new Date() } })
      .catch((err) => console.error("Failed to record MCP key use:", err));
  }
  return { keyId: key.id, userId: key.user.id, tokenVersion: key.user.tokenVersion };
}
