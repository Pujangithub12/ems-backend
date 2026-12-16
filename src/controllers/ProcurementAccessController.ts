import { Response } from "express";
import { prisma } from "../config/prisma";
import { AuthRequest } from "../middlewares/auth";
import { UserRole } from "../types/enums";
import { AccessKind, canManagePageAccess, CREATE_GRANT_KINDS, DELETE_GRANTABLE_ROLES, DELETE_ONLY_KINDS, GRANTABLE_ROLES, PAGE_OF, pageAccessLevel } from "../utils/procurementAccess";

type SaveAccessDto = { grants?: { userId?: unknown; level?: unknown; canDelete?: unknown; canCreate?: unknown }[] };

async function buildPayload(kind: AccessKind, req: AuthRequest) {
  const canManage = canManagePageAccess(req);
  const level = await pageAccessLevel(kind, req);
  if (!canManage) return { canManage, level, grants: [], members: [] };

  const organizationId = req.organization!.id;
  const grants = await prisma.procurementPageAccess.findMany({
    where: { organizationId, page: PAGE_OF[kind] },
    select: { userId: true, level: true, canDelete: true, canCreate: true },
  });
  // Everyone here can view; these are the people a super admin can give edit (admins) or delete (admins and finance)
  // access to. Super admins always have everything.
  const memberships = await prisma.organizationMembership.findMany({
    where: { organizationId, role: { in: DELETE_GRANTABLE_ROLES } },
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
      canCreate: g.canCreate,
    })),
    members: memberships.map((m) => ({ id: m.user.id, fullName: m.user.fullName, email: m.user.email, role: m.role })),
  };
}

/** Page-level sharing for the Purchase Orders, Proforma Invoices, Quotations and Requisitions pages — see utils/procurementAccess.ts for the rules. */
export class ProcurementAccessController {
  /** GET /procurement-access/<purchase-orders | proforma-invoices | quotations | requisitions> */
  static get = (kind: AccessKind) => async (req: AuthRequest, res: Response) => {
    try {
      if (!canManagePageAccess(req)) return res.status(403).json({ message: "Only a super admin or finance member can manage access." });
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
      if (!canManagePageAccess(req)) return res.status(403).json({ message: "Only a super admin or finance member can manage access." });
      if (!Array.isArray(grants)) return res.status(400).json({ message: "grants must be an array" });

      const wanted = new Map<number, { level: "view" | "edit"; canDelete: boolean; canCreate: boolean }>();
      for (const g of grants) {
        const userId = Number(g?.userId);
        if (!Number.isInteger(userId)) return res.status(400).json({ message: "Every grant needs a userId" });
        if (g.level !== "view" && g.level !== "edit") return res.status(400).json({ message: 'level must be "view" or "edit"' });
        if (g.canDelete !== undefined && typeof g.canDelete !== "boolean") {
          return res.status(400).json({ message: "canDelete must be true or false" });
        }
        if (g.canCreate !== undefined && typeof g.canCreate !== "boolean") {
          return res.status(400).json({ message: "canCreate must be true or false" });
        }
        if (g.canCreate === true && !CREATE_GRANT_KINDS.includes(kind)) {
          return res.status(400).json({ message: "Create access can't be given on this page." });
        }
        if (g.level === "edit" && DELETE_ONLY_KINDS.includes(kind)) {
          return res.status(400).json({ message: "Only delete access can be given on this page." });
        }
        const canDelete = g.canDelete === true;
        const canCreate = g.canCreate === true;
        // Viewing is the default for everyone, so only edit / delete / create grants are stored.
        if (g.level === "edit" || canDelete || canCreate) wanted.set(userId, { level: g.level, canDelete, canCreate });
      }

      const organizationId = req.organization!.id;
      const members = await prisma.organizationMembership.findMany({
        where: { organizationId, userId: { in: [...wanted.keys()] }, role: { in: DELETE_GRANTABLE_ROLES } },
        select: { userId: true, role: true },
      });
      const roleOf = new Map(members.map((m) => [m.userId, m.role as string] as const));
      for (const [userId, grant] of wanted) {
        const role = roleOf.get(userId);
        if (!role || (grant.level === "edit" && !GRANTABLE_ROLES.includes(role))) return res.status(400).json({ message: "Edit access can only be given to admins, and create / delete access to admins and finance members, of this organization." });
      }

      const page = PAGE_OF[kind];
      // A finance member manages everyone else's access, but not their own (no giving themselves delete access).
      if (req.user!.role === UserRole.FINANCE) {
        const me = req.user!.id;
        const before = await prisma.procurementPageAccess.findUnique({
          where: { organizationId_page_userId: { organizationId, page, userId: me } },
          select: { level: true, canDelete: true },
        });
        const after = wanted.get(me);
        // (create isn't compared: finance can always create)
        const same = (before?.level ?? "view") === (after?.level ?? "view") && !!before?.canDelete === !!after?.canDelete;
        if (!same) return res.status(403).json({ message: "You can't change your own access. Ask a super admin." });
      }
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
