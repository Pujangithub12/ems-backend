import { Response } from "express";
import { prisma } from "../config/prisma";
import { AuthRequest } from "../middlewares/auth";
import { ProjectStatus, TaskStatus, UserRole } from "../types/enums";
import { getPermissionMatrix } from "../utils/permissionService";
import { PROCUREMENT_ROLES } from "../utils/procurementAccess";
import { ATTENDANCE_STATUSES } from "./AttendanceController";

/** Longest lists sent to the portal; totals are always counted in full. */
const LIST_LIMIT = 100;
const MAX_DAY_MS = 26 * 60 * 60 * 1000;
const RECENT_PO_LIMIT = 10;
/** A PO in one of these states is finished; "open" means anything else. */
const CLOSED_PO_STATUSES = ["completed", "cancelled"];

const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(new Date(`${v}T00:00:00.000Z`).getTime());

/** Same arithmetic as the PO form / PDF: VAT is the PO's tax % charged on its taxable lines only. */
export function purchaseOrderGrandTotal(po: { taxPercent: unknown; items: { quantity: number; unitPrice: unknown; taxable: boolean }[] }): number {
  let subTotal = 0;
  let taxable = 0;
  for (const item of po.items) {
    const amount = (Number(item.quantity) || 0) * (Number(item.unitPrice ?? 0) || 0);
    subTotal += amount;
    if (item.taxable) taxable += amount;
  }
  const pct = Number(po.taxPercent ?? 0) || 0;
  return subTotal + (pct > 0 ? taxable * (pct / 100) : 0);
}

type ApprovalType = "leave" | "sitevisit" | "expense" | "requisition";
type Approval = {
  id: number;
  type: ApprovalType;
  title: string;
  requester: string | null;
  date: Date | null;
  createdAt: Date;
  organizationId: number;
};

/** The caller's local day as sent by the browser (the server may run in another timezone), or the server's own. */
function dayRange(req: AuthRequest): { start: Date; end: Date } {
  const start = new Date(String(req.query.dayStart ?? ""));
  const end = new Date(String(req.query.dayEnd ?? ""));
  const span = end.getTime() - start.getTime();
  if (Number.isFinite(span) && span > 0 && span <= MAX_DAY_MS) return { start, end };
  const s = new Date();
  s.setHours(0, 0, 0, 0);
  const e = new Date(s);
  e.setDate(e.getDate() + 1);
  return { start: s, end: e };
}

/**
 * Who approves whom, for several organizations with one query each for nodes and roles. Same rule as
 * utils/hierarchyAuthority.ts `getApprover` (nearest admin / super admin above the requester).
 */
async function loadApproverLookup(organizationIds: number[]) {
  const [nodes, memberships] = organizationIds.length
    ? await Promise.all([
        prisma.hierarchyNode.findMany({ where: { organizationId: { in: organizationIds } } }),
        prisma.organizationMembership.findMany({
          where: { organizationId: { in: organizationIds } },
          select: { organizationId: true, userId: true, role: true },
        }),
      ])
    : [[], []];
  const nodeById = new Map(nodes.map((n) => [n.id, n] as const));
  const nodeByUser = new Map(nodes.map((n) => [`${n.organizationId}:${n.userId}`, n] as const));
  const roleOf = new Map(memberships.map((m) => [`${m.organizationId}:${m.userId}`, m.role as string] as const));

  return (organizationId: number, requesterId: number): number | null => {
    let current = nodeByUser.get(`${organizationId}:${requesterId}`);
    const seen = new Set<number>();
    while (current?.parentId != null && !seen.has(current.parentId)) {
      seen.add(current.parentId);
      const parent = nodeById.get(current.parentId);
      if (!parent || parent.organizationId !== organizationId) return null;
      const role = parent.userId != null ? roleOf.get(`${organizationId}:${parent.userId}`) : undefined;
      if (role === UserRole.ADMIN || role === UserRole.SUPER_ADMIN) return parent.userId;
      current = parent;
    }
    return null;
  };
}

/**
 * Portal — a read-only summary across every organization the caller belongs to, shown as the dashboard of the
 * portal organization (Organization.isPortal).
 *
 * This is the one place that deliberately reads more than `req.organization`. Every query is therefore limited to the
 * caller's own memberships, and applies the caller's role IN THAT organization with the same rules as the page the
 * data normally appears on. Nothing here may write.
 */
export class PortalController {
  /**
   * GET /portal/operations?date=YYYY-MM-DD — purchase orders and today's attendance per organization.
   * Purchase orders: organizations where the caller is admin, finance or super admin. Amounts are per currency.
   * Attendance: organizations whose Attendance page the caller may view. Organizations sharing one attendance list
   * (AttendanceShare) are returned as a single entry, so nobody is counted twice.
   */
  static getOperations = async (req: AuthRequest, res: Response) => {
    try {
      if (!req.organization!.isPortal) return res.status(403).json({ message: "The portal is only available in the default organization." });
      const userId = req.user!.id;
      const now = new Date();
      const date = isDay(req.query.date) ? req.query.date : now.toISOString().slice(0, 10);
      const day = new Date(`${date}T00:00:00.000Z`);
      const month = date.slice(0, 7);

      const [memberships, editorOf] = await Promise.all([
        prisma.organizationMembership.findMany({ where: { userId }, select: { role: true, organizationId: true, organization: { select: { name: true } } } }),
        prisma.attendanceEditor.findMany({ where: { userId }, select: { organizationId: true } }),
      ]);
      const nameOf = new Map(memberships.map((m) => [m.organizationId, m.organization.name] as const));
      const procurementIds = memberships.filter((m) => PROCUREMENT_ROLES.includes(m.role)).map((m) => m.organizationId);
      const editorIds = new Set(editorOf.map((e) => e.organizationId));
      // Same rule as utils/attendanceAccess.ts `canView`.
      const attendanceIds = memberships
        .filter((m) => m.role === UserRole.SUPER_ADMIN || m.role === UserRole.ADMIN || editorIds.has(m.organizationId))
        .map((m) => m.organizationId);

      const [orders, shares] = await Promise.all([
        prisma.purchaseOrder.findMany({
          where: { organizationId: { in: procurementIds } },
          select: {
            id: true,
            poNumber: true,
            poDate: true,
            createdAt: true,
            status: true,
            currency: true,
            taxPercent: true,
            organizationId: true,
            vendor: { select: { name: true } },
            project: { select: { name: true } },
            items: { select: { quantity: true, unitPrice: true, taxable: true } },
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        }),
        prisma.attendanceShare.findMany({ where: { memberOrganizationId: { in: attendanceIds } }, select: { memberOrganizationId: true, ownerOrganizationId: true } }),
      ]);

      // --- purchase orders ---
      type Totals = Record<string, number>;
      const poByOrg = new Map<number, { total: number; open: number; thisMonth: number; openValue: Totals; monthValue: Totals }>();
      const recent: unknown[] = [];
      for (const po of orders) {
        const orgId = po.organizationId!;
        const entry = poByOrg.get(orgId) ?? { total: 0, open: 0, thisMonth: 0, openValue: {}, monthValue: {} };
        poByOrg.set(orgId, entry);
        const currency = po.currency?.trim().toUpperCase() || "NPR";
        const grandTotal = purchaseOrderGrandTotal(po);
        const isOpen = !CLOSED_PO_STATUSES.includes(po.status);
        entry.total += 1;
        if (isOpen) {
          entry.open += 1;
          entry.openValue[currency] = (entry.openValue[currency] ?? 0) + grandTotal;
        }
        if (po.status !== "cancelled" && (po.poDate ?? po.createdAt).toISOString().slice(0, 7) === month) {
          entry.thisMonth += 1;
          entry.monthValue[currency] = (entry.monthValue[currency] ?? 0) + grandTotal;
        }
        if (recent.length < RECENT_PO_LIMIT) {
          recent.push({
            id: po.id,
            poNumber: po.poNumber,
            status: po.status,
            vendorName: po.vendor?.name ?? null,
            projectName: po.project?.name ?? null,
            createdAt: po.createdAt,
            currency,
            grandTotal,
            organizationId: orgId,
          });
        }
      }

      // --- attendance: one group per list actually used ---
      const ownerOf = new Map(shares.map((s) => [s.memberOrganizationId, s.ownerOrganizationId] as const));
      const groups = new Map<number, number[]>();
      for (const id of attendanceIds) {
        const owner = ownerOf.get(id) ?? id;
        groups.set(owner, [...(groups.get(owner) ?? []), id]);
      }
      const ownerIds = [...groups.keys()];
      const [employees, marks] = await Promise.all([
        prisma.attendanceEmployee.groupBy({ by: ["organizationId"], where: { organizationId: { in: ownerIds } }, _count: { _all: true } }),
        prisma.attendance.groupBy({ by: ["organizationId", "status"], where: { organizationId: { in: ownerIds }, date: day }, _count: { _all: true } }),
      ]);
      const employeeCount = new Map(employees.map((e) => [e.organizationId, e._count._all] as const));
      const attendance = ownerIds
        .filter((id) => (employeeCount.get(id) ?? 0) > 0)
        .map((id) => {
          const counts = Object.fromEntries(
            ATTENDANCE_STATUSES.map((s) => [s, marks.find((m) => m.organizationId === id && m.status === s)?._count._all ?? 0]),
          ) as Record<(typeof ATTENDANCE_STATUSES)[number], number>;
          const total = employeeCount.get(id) ?? 0;
          const marked = Object.values(counts).reduce((a, b) => a + b, 0);
          return {
            organizationIds: groups.get(id)!,
            name: groups.get(id)!.map((o) => nameOf.get(o)).join(", "),
            total,
            unmarked: Math.max(0, total - marked),
            ...counts,
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      return res.status(200).json({
        date,
        purchaseOrders: {
          organizations: [...poByOrg].map(([id, v]) => ({ id, name: nameOf.get(id) ?? "", ...v })).sort((a, b) => a.name.localeCompare(b.name)),
          recent,
        },
        attendance,
      });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** GET /portal/summary?dayStart=<iso>&dayEnd=<iso> */
  static getSummary = async (req: AuthRequest, res: Response) => {
    try {
      if (!req.organization!.isPortal) return res.status(403).json({ message: "The portal is only available in the default organization." });

      const userId = req.user!.id;
      const day = dayRange(req);

      const memberships = await prisma.organizationMembership.findMany({
        where: { userId },
        select: { role: true, organizationId: true, organization: { select: { id: true, name: true, isPortal: true, logoImagePath: true } } },
      });
      const allIds = memberships.map((m) => m.organizationId);
      const withRole = (...roles: string[]) => memberships.filter((m) => roles.includes(m.role)).map((m) => m.organizationId);
      const superIds = withRole(UserRole.SUPER_ADMIN);
      const adminIds = withRole(UserRole.ADMIN, UserRole.SUPER_ADMIN);
      const procurementIds = withRole(UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE);
      const roleByOrg = new Map(memberships.map((m) => [m.organizationId, m.role as string] as const));

      const matrix = await getPermissionMatrix();
      const withPermission = (key: string) => memberships.filter((m) => matrix[m.role]?.[key] === true).map((m) => m.organizationId);

      const mine = { organizationId: { in: allIds }, assignedUsers: { some: { userId } }, status: { not: TaskStatus.COMPLETED } };
      // Super admins see every task of their organization; everyone else the ones they created or are assigned to.
      const visibleOpen = {
        status: { not: TaskStatus.COMPLETED },
        parentTaskId: null,
        OR: [
          { organizationId: { in: superIds } },
          { organizationId: { in: allIds }, OR: [{ assignedUsers: { some: { userId } } }, { createdById: userId }] },
        ],
      };

      const pending = "pending" as const;
      const requester = { user: { select: { id: true, fullName: true } } };
      const leaveIds = withPermission("leave.manage").filter((id) => adminIds.includes(id));
      const siteVisitIds = withPermission("sitevisit.manage");
      const expenseIds = withPermission("expense.manage");

      const [
        myTasks,
        myOpen,
        myDueToday,
        myOverdue,
        openByOrg,
        overdueByOrg,
        myOpenByOrg,
        projectsByOrg,
        events,
        leaves,
        siteVisits,
        expenses,
        requisitions,
        approverOf,
      ] = await Promise.all([
        prisma.task.findMany({
          where: mine,
          select: {
            id: true,
            title: true,
            status: true,
            priority: true,
            dueDate: true,
            organizationId: true,
            projectName: true,
            project: { select: { name: true } },
          },
          orderBy: [{ dueDate: "asc" }, { id: "asc" }],
          take: LIST_LIMIT,
        }),
        prisma.task.count({ where: mine }),
        prisma.task.count({ where: { ...mine, dueDate: { gte: day.start, lt: day.end } } }),
        prisma.task.count({ where: { ...mine, dueDate: { lt: day.start } } }),
        prisma.task.groupBy({ by: ["organizationId"], where: visibleOpen, _count: { _all: true } }),
        prisma.task.groupBy({ by: ["organizationId"], where: { ...visibleOpen, dueDate: { lt: day.start } }, _count: { _all: true } }),
        prisma.task.groupBy({ by: ["organizationId"], where: mine, _count: { _all: true } }),
        // Admins see every project of their organization; everyone else the ones they're assigned to.
        prisma.project.groupBy({
          by: ["organizationId"],
          where: {
            status: { not: ProjectStatus.COMPLETED },
            OR: [{ organizationId: { in: adminIds } }, { organizationId: { in: allIds }, assignees: { some: { userId } } }],
          },
          _count: { _all: true },
        }),
        prisma.calendarEvent.findMany({
          where: { organizationId: { in: allIds }, date: { gte: day.start, lt: day.end } },
          select: { id: true, title: true, type: true, date: true, organizationId: true },
          orderBy: [{ date: "asc" }, { id: "asc" }],
        }),
        prisma.leaveRequest.findMany({ where: { organizationId: { in: leaveIds }, status: pending }, include: requester }),
        prisma.siteVisitRequest.findMany({ where: { organizationId: { in: siteVisitIds }, status: pending }, include: requester }),
        prisma.expenseRequest.findMany({ where: { organizationId: { in: expenseIds }, status: pending }, include: requester }),
        prisma.requisition.findMany({
          where: { organizationId: { in: procurementIds }, status: "in_process" },
          select: { id: true, requisitionNo: true, requestedBy: true, requisitionDate: true, createdAt: true, organizationId: true },
        }),
        loadApproverLookup(allIds),
      ]);

      // Only what the caller could actually approve (see each controller's updateStatus).
      const canApprove = (organizationId: number | null, requesterId: number | null) =>
        organizationId != null &&
        (roleByOrg.get(organizationId) === UserRole.SUPER_ADMIN ||
          (requesterId != null && approverOf(organizationId, requesterId) === userId));

      const approvals: Approval[] = [
        ...leaves
          .filter((r) => canApprove(r.organizationId, r.userId))
          .map((r) => ({ id: r.id, type: "leave" as const, title: r.title, requester: r.user?.fullName ?? null, date: r.startDate, createdAt: r.createdAt, organizationId: r.organizationId! })),
        ...siteVisits
          .filter((r) => canApprove(r.organizationId, r.userId))
          .map((r) => ({ id: r.id, type: "sitevisit" as const, title: r.title, requester: r.user?.fullName ?? null, date: r.visitDate, createdAt: r.createdAt, organizationId: r.organizationId! })),
        ...expenses
          .filter((r) => (r.organizationId != null && roleByOrg.get(r.organizationId) === UserRole.FINANCE) || canApprove(r.organizationId, r.userId))
          .map((r) => ({ id: r.id, type: "expense" as const, title: r.title, requester: r.user?.fullName ?? null, date: r.expenseDate, createdAt: r.createdAt, organizationId: r.organizationId! })),
        ...requisitions.map((r) => ({
          id: r.id,
          type: "requisition" as const,
          title: `Requisition ${r.requisitionNo || `#${r.id}`}`,
          requester: r.requestedBy,
          date: r.requisitionDate,
          createdAt: r.createdAt,
          organizationId: r.organizationId!,
        })),
      ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

      const countMap = (rows: { organizationId: number | null; _count: { _all: number } }[]) =>
        new Map(rows.map((r) => [r.organizationId, r._count._all] as const));
      const open = countMap(openByOrg);
      const overdue = countMap(overdueByOrg);
      const myOpenMap = countMap(myOpenByOrg);
      const projects = countMap(projectsByOrg);

      return res.status(200).json({
        organizations: memberships
          .map((m) => ({
            id: m.organization.id,
            name: m.organization.name,
            isPortal: m.organization.isPortal,
            role: m.role,
            activeProjects: projects.get(m.organizationId) ?? 0,
            openTasks: open.get(m.organizationId) ?? 0,
            overdueTasks: overdue.get(m.organizationId) ?? 0,
            myOpenTasks: myOpenMap.get(m.organizationId) ?? 0,
            pendingApprovals: approvals.filter((a) => a.organizationId === m.organizationId).length,
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        myTasks: {
          open: myOpen,
          dueToday: myDueToday,
          overdue: myOverdue,
          items: myTasks.map(({ project, projectName, ...t }) => ({ ...t, projectName: project?.name || projectName || null })),
        },
        approvals: { total: approvals.length, items: approvals.slice(0, LIST_LIMIT) },
        events,
      });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };
}
