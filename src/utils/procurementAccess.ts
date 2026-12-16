import { prisma } from "../config/prisma";
import type { AuthRequest } from "../middlewares/auth";
import { UserRole } from "../types/enums";
import { roleHasPermission } from "./permissionService";

/**
 * Page-level access for the Purchase Orders and Proforma Invoices pages (and delete access for Quotations and
 * Requisitions, see DELETE_ONLY_KINDS).
 *
 * Rule: every admin and finance member can VIEW every PO / PI of the organization. Finance and super admins can
 * always EDIT them. An admin can edit only the records they created themselves, unless a super admin gave them
 * edit access to the whole page through the `procurement_page_access` table (one "edit" row per organization +
 * page + user). Only a super admin manages the grants.
 *
 * DELETING is a separate permission, given per page: only super admins have it by default, and a super admin can
 * give it to individual admins / finance members (`canDelete` on the same grant row). Neither edit access nor having
 * created the record implies it.
 */
export type AccessLevel = "view" | "edit";
export type AccessKind = "purchaseOrder" | "proformaInvoice" | "quotation" | "requisition" | "poTracking";

/** Pages whose grants only control deleting: who may edit a quotation / requisition doesn't depend on grants. */
export const DELETE_ONLY_KINDS: AccessKind[] = ["quotation", "requisition", "poTracking"];
type OwnedRecord = { id: number; createdById: number | null };

/** Roles whose edit access is governed by page grants. Finance and super admin always edit; other roles only read. */
export const GRANTABLE_ROLES: string[] = [UserRole.ADMIN];

/** Roles that can open the Procurement pages. */
export const PROCUREMENT_ROLES: string[] = [UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.FINANCE];

/** Whether the caller may read purchase orders: the Procurement roles, plus any role granted "projects.procurement"
 * (which already lets it change them). */
export async function canViewPurchaseOrders(req: AuthRequest): Promise<boolean> {
  return PROCUREMENT_ROLES.includes(req.user!.role) || (await roleHasPermission(req.user!.role, "projects.procurement"));
}

/** Roles a super admin can give delete access to. */
export const DELETE_GRANTABLE_ROLES: string[] = [UserRole.ADMIN, UserRole.FINANCE];

/** Value stored in procurement_page_access.page for each kind. */
export const PAGE_OF: Record<AccessKind, string> = {
  purchaseOrder: "purchase_orders",
  proformaInvoice: "proforma_invoices",
  quotation: "quotations",
  requisition: "requisitions",
  poTracking: "po_tracking",
};

/** The caller's page-wide access: "edit" for super admins and finance, "edit" for admins with an edit grant, otherwise "view". */
export async function pageAccessLevel(kind: AccessKind, req: AuthRequest): Promise<AccessLevel> {
  const { id: userId, role } = req.user!;
  if (role === UserRole.SUPER_ADMIN || role === UserRole.FINANCE) return "edit";
  if (!GRANTABLE_ROLES.includes(role)) return "view";
  const grant = await prisma.procurementPageAccess.findUnique({
    where: { organizationId_page_userId: { organizationId: req.organization!.id, page: PAGE_OF[kind], userId } },
    select: { level: true },
  });
  return grant?.level === "edit" ? "edit" : "view";
}

/** The caller's access to one record. Everyone can view; creators and page-level editors can edit. */
export async function accessLevelFor(kind: AccessKind, record: OwnedRecord, req: AuthRequest): Promise<AccessLevel> {
  if (req.user!.role === UserRole.SUPER_ADMIN || req.user!.role === UserRole.FINANCE || (record.createdById != null && record.createdById === req.user!.id)) return "edit";
  return pageAccessLevel(kind, req);
}

/** Whether the caller may delete the page's records: super admins, plus admins / finance given delete access to that page. */
export async function canDeleteRecords(kind: AccessKind, req: AuthRequest): Promise<boolean> {
  const { id: userId, role } = req.user!;
  if (role === UserRole.SUPER_ADMIN) return true;
  if (!DELETE_GRANTABLE_ROLES.includes(role)) return false;
  const grant = await prisma.procurementPageAccess.findUnique({
    where: { organizationId_page_userId: { organizationId: req.organization!.id, page: PAGE_OF[kind], userId } },
    select: { canDelete: true },
  });
  return grant?.canDelete === true;
}

/** Pages where a super admin decides who may CREATE records (everyone else creates by role). */
export const CREATE_GRANT_KINDS: AccessKind[] = ["purchaseOrder"];

/** Whether the caller may create the page's records: super admins and finance always, plus admins given create
 * access to that page. Pages outside CREATE_GRANT_KINDS aren't governed by this. */
export async function canCreateRecords(kind: AccessKind, req: AuthRequest): Promise<boolean> {
  const { id: userId, role } = req.user!;
  if (role === UserRole.SUPER_ADMIN || role === UserRole.FINANCE) return true;
  if (!GRANTABLE_ROLES.includes(role)) return false;
  const grant = await prisma.procurementPageAccess.findUnique({
    where: { organizationId_page_userId: { organizationId: req.organization!.id, page: PAGE_OF[kind], userId } },
    select: { canCreate: true },
  });
  return grant?.canCreate === true;
}

/** Super admins and finance members may change who has access to a page (finance can't change its own access). */
export function canManagePageAccess(req: AuthRequest): boolean {
  return req.user!.role === UserRole.SUPER_ADMIN || req.user!.role === UserRole.FINANCE;
}

/** Prisma `where` fragment for list queries — viewing is open to everyone in the organization, so nothing is filtered. */
export async function visibleToWhere(_kind: AccessKind, _req: AuthRequest) {
  return {};
}

/** Adds `myAccess` ("edit" | "view") to each list row so the UI can hide edit actions on view-only rows. */
export async function withMyAccess<T extends OwnedRecord>(kind: AccessKind, rows: T[], req: AuthRequest): Promise<(T & { myAccess: AccessLevel })[]> {
  const pageLevel = await pageAccessLevel(kind, req);
  const userId = req.user!.id;
  return rows.map((r) => ({ ...r, myAccess: pageLevel === "edit" || (r.createdById != null && r.createdById === userId) ? ("edit" as const) : ("view" as const) }));
}
