import { Response } from "express";
import { prisma } from "../config/prisma";
import { AuthRequest } from "../middlewares/auth";
import { generateKey } from "../mcp/keys";

/**
 * Settings → Claude connector: the signed-in user's own access keys for the /mcp endpoint (see src/mcp/).
 * Keys are personal and not tied to an organization — a key acts as its user everywhere they're a member.
 */

const MAX_ACTIVE_KEYS = 5;

const shape = (k: { id: number; name: string; keyPrefix: string; createdAt: Date; lastUsedAt: Date | null; revokedAt: Date | null }) => ({
  id: k.id,
  name: k.name,
  keyPrefix: k.keyPrefix,
  createdAt: k.createdAt,
  lastUsedAt: k.lastUsedAt,
  revokedAt: k.revokedAt,
});

export class McpKeyController {
  static list = async (req: AuthRequest, res: Response) => {
    try {
      const keys = await prisma.mcpAccessKey.findMany({ where: { userId: req.user!.id }, orderBy: { createdAt: "desc" } });
      return res.status(200).json({ keys: keys.map(shape) });
    } catch (error) {
      console.error("List MCP keys error:", error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  static create = async (req: AuthRequest, res: Response) => {
    const name = typeof req.body?.name === "string" && req.body.name.trim() ? req.body.name.trim().slice(0, 60) : "Claude";
    try {
      const active = await prisma.mcpAccessKey.count({ where: { userId: req.user!.id, revokedAt: null } });
      if (active >= MAX_ACTIVE_KEYS) {
        return res.status(400).json({ message: `You already have ${MAX_ACTIVE_KEYS} active keys. Revoke one first.` });
      }
      const { raw, hash, prefix } = generateKey();
      const key = await prisma.mcpAccessKey.create({ data: { userId: req.user!.id, name, keyHash: hash, keyPrefix: prefix } });
      // The only time the full key is ever returned.
      return res.status(201).json({ key: shape(key), secret: raw });
    } catch (error) {
      console.error("Create MCP key error:", error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  static revoke = async (req: AuthRequest, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ message: "Invalid key id" });
    try {
      const key = await prisma.mcpAccessKey.findFirst({ where: { id, userId: req.user!.id } });
      if (!key) return res.status(404).json({ message: "Key not found" });
      const updated = key.revokedAt ? key : await prisma.mcpAccessKey.update({ where: { id }, data: { revokedAt: new Date() } });
      return res.status(200).json({ key: shape(updated) });
    } catch (error) {
      console.error("Revoke MCP key error:", error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };
}
