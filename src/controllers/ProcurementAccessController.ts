import { Response } from "express";
import { prisma } from "../config/prisma";
import { AuthRequest } from "../middlewares/auth";
import { UserRole } from "../types/enums";
import { AccessKind, canManagePageAccess, DELETE_GRANTABLE_ROLES, GRANTABLE_ROLES, PAGE_OF, pageAccessLevel } from "../utils/procurementAccess";

type SaveAccessDto = { grants?: { userId?: unknown; level?: unknown; canDelete?: unknown }[] };

/** Delete access only exists for purchase orders, so finance (who can always edit) are only listed there. */
const listedRoles = (kind: AccessKind) => (kind === "purchaseOrder" ? DELETE_GRANTABLE_ROLES : GRANTABLE_ROLES);

async function buildPayload(kind: AccessKind, req: AuthRequest) {
  const canManage = canManagePageAccess(req);
  const level = await pageAccessLevel(kind, req);
  if (!canManage) return { canManage, level, grants: [], members: [] };

  const organizationId = req.organization!.id;
  const grants = await prisma.procurementPageAccess.findMany({
    where: { organizationId, page: PAGE_OF[kind] },
    select: { userId: true, level: true, canDelete: true },
  });
  // Everyone here can view; these are the people a super admin can give edit (admins) or delete (admins and finance,
  // purchase orders only) access to. Super admins always have everything.
  const memberships = await prisma.organizationMembership.findMany({
    where: { organizationId, role: { in: listedRoles(kind) } },
    select: { role: true, user: { select: { id: true, fullName: true, email: true } } },
    orderBy: { user: { fullName: "asc" } },
  });
  return {
    canManage,
    level,
    grants: grants.map((g) => ({
      userId: g.userId,
      level: g.level === "edit" ? ("edit" as const) : ("view" as const),
      canDelete: g.canDelete,
    })),
    members: memberships.map((m) => ({ id: m.user.id, fullName: m.user.fullName, email: m.user.email, role: m.role })),
  };
}

/** Page-level sharing for the Purchase Orders and Proforma Invoices pages — see utils/procurementAccess.ts for the rules. */
export class ProcurementAccessController {
  /** GET /procurement-access/purchase-orders and /procurement-access/proforma-invoices */
  static get = (kind: AccessKind) => async (req: AuthRequest, res: Response) => {
    try {
      if (!canManagePageAccess(req)) return res.status(403).json({ message: "Only a super admin can manage access." });
      return res.status(200).json(await buildPayload(kind, req));
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** PUT — full-replace of the page's grant list. Super admin only. */
  static save = (kind: AccessKind) => async (req: AuthRequest, res: Response) => {
    const { grants }: SaveAccessDto = req.body ?? {};
    try {
      if (!canManagePageAccess(req)) return res.status(403).json({ message: "Only a super admin can manage access." });
      if (!Array.isArray(grants)) return res.status(400).json({ message: "grants must be an array" });

      const wanted = new Map<number, { level: "view" | "edit"; canDelete: boolean }>();
      for (const g of grants) {
        const userId = Number(g?.userId);
        if (!Number.isInteger(userId)) return res.status(400).json({ message: "Every grant needs a userId" });
        if (g.level !== "view" && g.level !== "edit") return res.status(400).json({ message: 'level must be "view" or "edit"' });
        if (g.canDelete !== undefined && typeof g.canDelete !== "boolean") {
          return res.status(400).json({ message: "canDelete must be true or false" });
        }
        const canDelete = g.canDelete === true;
        if (canDelete && kind !== "purchaseOrder") {
          return res.status(400).json({ message: "Delete access can only be given for purchase orders." });
        }
        // Viewing is the default for everyone, so only edit and/or delete grants are stored.
        if (g.level === "edit" || canDelete) wanted.set(userId, { level: g.level, canDelete });
      }

      const organizationId = req.organization!.id;
      const members = await prisma.organizationMembership.findMany({
        where: { organizationId, userId: { in: [...wanted.keys()] }, role: { in: listedRoles(kind) } },
        select: { userId: true, role: true },
      });
      const roleOf = new Map(members.map((m) => [m.userId, m.role as string] as const));
      for (const [userId, grant] of wanted) {
        const role = roleOf.get(userId);
        if (!role || (grant.level === "edit" && !GRANTABLE_ROLES.includes(role))) return res.status(400).json({ message: kind === "purchaseOrder" ? "Edit access can only be given to admins, and delete access to admins and finance members, of this organization." : "Edit access can only be given to admins of this organization." });
      }

      const page = PAGE_OF[kind];
      await prisma.$transaction([
        prisma.procurementPageAccess.deleteMany({ where: { organizationId, page } }),
        prisma.procurementPageAccess.createMany({
          data: [...wanted].map(([userId, grant]) => ({ organizationId, page, userId, ...grant, grantedById: req.user!.id })),
        }),
      ]);
      return res.status(200).json({ message: "Access updated", ...(await buildPayload(kind, req)) });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };
}
