import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ConnectorUser, EmsApi } from "./emsApi";

/**
 * The tools Claude can use through the connector. All are read-only: they only call GET routes,
 * as the key's user (see emsApi.ts), so they can't change anything and can't see anything the
 * user couldn't see in the app.
 */

type Row = Record<string, any>;

const day = (v: unknown) => (typeof v === "string" && v ? v.slice(0, 10) : null);
const num = (v: unknown) => (v == null || v === "" ? null : Number(v));
const today = () => new Date().toISOString().slice(0, 10);
const daysFromToday = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const text = (s: unknown, max = 300) => (typeof s === "string" && s.length > max ? s.slice(0, max) + "…" : s ?? null);
const arrayIn = (body: unknown, key?: string): Row[] =>
  Array.isArray(body) ? body : key && Array.isArray((body as Row)?.[key]) ? (body as Row)[key] : [];

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const orgParam = z
  .string()
  .optional()
  .describe("Only this organization: its id or part of its name. Leave out to cover all of the user's organizations.");
const limitParam = z.number().int().min(1).max(200).optional().describe("Most rows to return (default 50).");

/** Tool result: JSON for Claude, plus notes about organizations that couldn't be read. */
function result(data: unknown, errors: string[] = []) {
  const payload = errors.length ? { data, unavailable: errors } : data;
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 1) }] };
}

function failure(err: unknown) {
  return { isError: true, content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }] };
}

const isDone = (status: unknown) => status === "completed" || status === "done";

export function buildServer(user: ConnectorUser): McpServer {
  const server = new McpServer({ name: "EMS (JDN Energy)", version: "1.0.0" });
  const api = new EmsApi(user);

  const assignedToMe = (t: Row) =>
    t.createdById === user.userId ||
    (Array.isArray(t.assignedUsers) && t.assignedUsers.some((a: Row) => (a?.user?.id ?? a?.userId ?? a?.id) === user.userId));

  const shapeTask = (t: Row, orgName: string) => ({
    organization: orgName,
    id: t.id,
    title: t.title,
    project: t.project?.name ?? t.projectName ?? null,
    status: t.status,
    priority: t.priority,
    progress: t.progress,
    dueDate: day(t.dueDate),
    overdue: !isDone(t.status) && !!day(t.dueDate) && day(t.dueDate)! < today(),
    assignees: Array.isArray(t.assignedUsers) ? t.assignedUsers.map((a: Row) => a?.user?.fullName ?? a?.fullName).filter(Boolean) : [],
    createdBy: t.createdBy?.fullName ?? null,
  });

  server.registerTool(
    "list_organizations",
    {
      title: "List organizations",
      description: "The user's organizations in EMS and their role in each (super_admin, admin, finance or user). The other tools can be narrowed to one of these.",
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const orgs = await api.organizations();
        return result(orgs.map((o) => ({ id: o.id, name: o.name, role: o.role, combinedWorkspace: o.isPortal })));
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "get_tasks",
    {
      title: "Tasks",
      description:
        "Project tasks from EMS (title, project, status, priority, progress, due date, assignees), plus the user's personal to-dos. " +
        "By default only open tasks assigned to or created by the user. Sorted by due date, overdue first.",
      inputSchema: {
        organization: orgParam,
        scope: z.enum(["mine", "all_visible"]).optional().describe('"mine" (default): assigned to or created by the user. "all_visible": every task the user can see.'),
        include_completed: z.boolean().optional().describe("Include completed tasks (default false)."),
        due_within_days: z.number().int().min(0).max(365).optional().describe("Only tasks due within this many days from today (overdue ones are always included)."),
        limit: limitParam,
      },
      annotations: READ_ONLY,
    },
    async ({ organization, scope, include_completed, due_within_days, limit }) => {
      try {
        const orgs = await api.pickOrganizations(organization, false);
        const tasks = await api.eachOrganization(orgs, async (org) => {
          const rows = arrayIn(await api.get("/tasks", org.id));
          return rows.filter((t) => (scope === "all_visible" ? true : assignedToMe(t))).map((t) => shapeTask(t, org.name));
        });
        const todos = await api.eachOrganization(orgs, async (org) =>
          arrayIn(await api.get("/mytasks", org.id)).map((t) => ({
            organization: org.name,
            id: t.id,
            title: t.title,
            description: text(t.description),
            status: t.status,
            dueDate: day(t.dueDate),
          })),
        );
        const horizon = due_within_days != null ? daysFromToday(due_within_days) : null;
        const keep = (t: { status: unknown; dueDate: string | null }) =>
          (include_completed || !isDone(t.status)) && (!horizon || (t.dueDate != null && t.dueDate <= horizon));
        const sorted = tasks.rows.filter(keep).sort((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999"));
        const max = limit ?? 50;
        return result(
          {
            today: today(),
            tasks: sorted.slice(0, max),
            totalTasks: sorted.length,
            personalTodos: todos.rows.filter(keep).slice(0, max),
          },
          [...tasks.errors, ...todos.errors],
        );
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "get_leave_requests",
    {
      title: "Leave requests",
      description:
        "Leave requests: for admins, everyone's in that organization (e.g. pending ones waiting for approval); for other users, their own.",
      inputSchema: {
        organization: orgParam,
        status: z.enum(["pending", "approved", "rejected", "all"]).optional().describe('Default "pending".'),
        limit: limitParam,
      },
      annotations: READ_ONLY,
    },
    async ({ organization, status, limit }) => {
      try {
        const orgs = await api.pickOrganizations(organization, false);
        const wanted = status ?? "pending";
        const { rows, errors } = await api.eachOrganization(orgs, async (org) =>
          arrayIn(await api.get("/leaverequest", org.id))
            .filter((l) => wanted === "all" || l.status === wanted)
            .map((l) => ({
              organization: org.name,
              id: l.id,
              employee: l.user?.fullName ?? null,
              title: l.title,
              reason: text(l.reason),
              from: day(l.startDate),
              to: day(l.endDate),
              status: l.status,
              requestedOn: day(l.createdAt),
            })),
        );
        rows.sort((a, b) => (a.from ?? "").localeCompare(b.from ?? ""));
        return result(rows.slice(0, limit ?? 50), errors);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "get_announcements",
    {
      title: "Announcements",
      description: "Recent announcements (EMS keeps the last 7 days), newest first.",
      inputSchema: { organization: orgParam, limit: limitParam },
      annotations: READ_ONLY,
    },
    async ({ organization, limit }) => {
      try {
        const orgs = await api.pickOrganizations(organization, false);
        const { rows, errors } = await api.eachOrganization(orgs, async (org) =>
          arrayIn(await api.get("/announcements", org.id), "announcements").map((a) => ({
            organization: org.name,
            subject: a.subject,
            message: text(a.message, 800),
            postedAt: a.createdAt ?? null,
          })),
        );
        rows.sort((a, b) => String(b.postedAt ?? "").localeCompare(String(a.postedAt ?? "")));
        return result(rows.slice(0, limit ?? 50), errors);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "list_purchase_orders",
    {
      title: "Purchase orders",
      description:
        "Purchase orders across the user's organizations (procurement access needed): PO number, date, status, local/international, vendor, project, currency, line items and value.",
      inputSchema: {
        organization: orgParam,
        status: z.string().optional().describe('Only this status, e.g. "created", "completed", "cancelled".'),
        search: z.string().optional().describe("Match PO number, vendor, project or item name."),
        limit: limitParam,
      },
      annotations: READ_ONLY,
    },
    async ({ organization, status, search, limit }) => {
      try {
        const orgs = await api.pickOrganizations(organization, true);
        const q = search?.trim().toLowerCase();
        const { rows, errors } = await api.eachOrganization(orgs, async (org) =>
          arrayIn(await api.get("/workspace/purchase-orders", org.id), "purchaseOrders")
            .filter((po) => !status || po.status === status)
            .map((po) => {
              const items: Row[] = Array.isArray(po.items) ? po.items : [];
              const subTotal = items.reduce((s, i) => s + (num(i.quantity) ?? 0) * (num(i.unitPrice) ?? num(i.rate) ?? 0), 0);
              return {
                organization: org.name,
                id: po.id,
                poNumber: po.poNumber,
                date: day(po.poDate) ?? day(po.createdAt),
                status: po.status,
                type: po.purchaseType,
                vendor: po.vendor?.name ?? null,
                project: po.project?.name ?? null,
                currency: po.currency ?? null,
                subTotalBeforeTax: Math.round(subTotal * 100) / 100,
                taxPercent: num(po.taxPercent),
                items: items.slice(0, 10).map((i) => ({ name: i.itemName, qty: num(i.quantity), unit: i.unit ?? null, unitPrice: num(i.unitPrice) ?? num(i.rate) })),
                itemCount: items.length,
                createdBy: po.createdBy?.fullName ?? null,
              };
            })
            .filter(
              (po) =>
                !q ||
                [po.poNumber, po.vendor, po.project, ...po.items.map((i) => i.name)].some((v) => String(v ?? "").toLowerCase().includes(q)),
            ),
        );
        rows.sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")));
        return result({ purchaseOrders: rows.slice(0, limit ?? 50), total: rows.length }, errors);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "get_po_tracking",
    {
      title: "Track PO",
      description:
        "Progress of open orders from the Track PO page: PO/PI numbers, vendor, project, totals, payments, and the tracking dates (amount processed, vendor received, transit, customs arrival/cleared, goods received).",
      inputSchema: {
        organization: orgParam,
        include_closed: z.boolean().optional().describe("Include completed/cancelled orders (default false)."),
        limit: limitParam,
      },
      annotations: READ_ONLY,
    },
    async ({ organization, include_closed, limit }) => {
      try {
        const orgs = await api.pickOrganizations(organization, true);
        const { rows, errors } = await api.eachOrganization(orgs, async (org) =>
          arrayIn(await api.get("/workspace/po-tracking", org.id), "rows")
            .filter((r) => !r.removed && (include_closed || (r.status !== "completed" && r.status !== "cancelled")))
            .map((r) => {
              const tracking: Row = r.tracking ?? {};
              const dates = Object.fromEntries(Object.entries(tracking).filter(([k, v]) => /Date$/.test(k) && v).map(([k, v]) => [k, day(v)]));
              return {
                organization: org.name,
                poNumber: r.poNumber ?? null,
                manualEntry: r.purchaseOrderId == null,
                piNumbers: r.piNumbers ?? [],
                status: r.status,
                scope: r.scope,
                vendor: r.vendorName ?? null,
                project: r.projectName ?? null,
                currency: r.effectiveCurrency ?? r.currency ?? null,
                poTotal: num(r.poTotal),
                piTotal: num(r.piTotal),
                paid: num(r.paymentsTotal),
                lastPaymentDate: day(r.lastPaymentDate),
                goodsReceivedBy: r.goodsReceiptBy ?? tracking.goodsReceivedBy ?? null,
                amountProcessed: num(tracking.amountProcessed),
                commercialInvoiceNo: tracking.commercialInvoiceNo ?? null,
                ...dates,
              };
            }),
        );
        return result({ orders: rows.slice(0, limit ?? 50), total: rows.length }, errors);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "get_finance_payables",
    {
      title: "Finance: what we owe",
      description:
        "Finance ledger (purchase orders and manual records): value, amount paid, last paid date and outstanding balance per order, with totals per currency. By default only orders with money still outstanding.",
      inputSchema: {
        organization: orgParam,
        include_settled: z.boolean().optional().describe("Include fully paid orders (default false)."),
        limit: limitParam,
      },
      annotations: READ_ONLY,
    },
    async ({ organization, include_settled, limit }) => {
      try {
        const orgs = await api.pickOrganizations(organization, true);
        const { rows, errors } = await api.eachOrganization(orgs, async (org) =>
          arrayIn(await api.get("/workspace/finance/purchase-orders", org.id), "rows")
            .filter((r) => include_settled || (num(r.outstandingBalance) ?? 0) > 0)
            .map((r) => ({
              organization: org.name,
              source: r.source,
              poNumber: r.poNumber ?? null,
              vendor: r.vendor?.name ?? r.vendorName ?? null,
              project: r.project?.name ?? null,
              lcNumber: r.lcNumber ?? null,
              items: Array.isArray(r.itemNames) ? r.itemNames.slice(0, 5) : [],
              currency: r.currency ?? "NPR",
              value: num(r.itemValue),
              paid: num(r.amountPaid),
              lastPaidDate: day(r.paidDate),
              outstanding: num(r.outstandingBalance),
              paymentTerms: r.paymentTerms ?? null,
            })),
        );
        rows.sort((a, b) => (b.outstanding ?? 0) - (a.outstanding ?? 0));
        const totals: Record<string, number> = {};
        for (const r of rows) totals[r.currency] = (totals[r.currency] ?? 0) + (r.outstanding ?? 0);
        return result({ outstandingByCurrency: totals, rows: rows.slice(0, limit ?? 50), total: rows.length }, errors);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "get_debtors",
    {
      title: "Debtors: what we're owed",
      description: "Receivables from the Debtors page: who owes what, amount due, received so far, outstanding balance, with totals per currency.",
      inputSchema: {
        organization: orgParam,
        include_settled: z.boolean().optional().describe("Include fully received records (default false)."),
        limit: limitParam,
      },
      annotations: READ_ONLY,
    },
    async ({ organization, include_settled, limit }) => {
      try {
        const orgs = await api.pickOrganizations(organization, true);
        const { rows, errors } = await api.eachOrganization(orgs, async (org) =>
          arrayIn(await api.get("/workspace/debtors", org.id), "rows")
            .filter((r) => include_settled || (num(r.outstandingBalance) ?? 0) > 0)
            .map((r) => ({
              organization: org.name,
              debtor: r.debtorName,
              item: r.itemName,
              project: r.project?.name ?? null,
              referenceNumber: r.referenceNumber ?? null,
              lcNumber: r.lcNumber ?? null,
              currency: r.currency ?? "NPR",
              amountDue: num(r.amountDue),
              received: num(r.amountReceived),
              lastReceivedDate: day(r.receivedDate),
              outstanding: num(r.outstandingBalance),
              paymentTerms: r.paymentTerms ?? null,
            })),
        );
        rows.sort((a, b) => (b.outstanding ?? 0) - (a.outstanding ?? 0));
        const totals: Record<string, number> = {};
        for (const r of rows) totals[r.currency] = (totals[r.currency] ?? 0) + (r.outstanding ?? 0);
        return result({ outstandingByCurrency: totals, rows: rows.slice(0, limit ?? 50), total: rows.length }, errors);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "list_requisitions",
    {
      title: "Purchase requisitions",
      description: "Purchase requisitions: number, date, requested by, priority, item count, status (in_process, approved, declined).",
      inputSchema: {
        organization: orgParam,
        status: z.enum(["in_process", "approved", "declined", "all"]).optional().describe('Default "all".'),
        limit: limitParam,
      },
      annotations: READ_ONLY,
    },
    async ({ organization, status, limit }) => {
      try {
        const orgs = await api.pickOrganizations(organization, true);
        const { rows, errors } = await api.eachOrganization(orgs, async (org) =>
          arrayIn(await api.get("/workspace/requisitions", org.id), "rows")
            .filter((r) => !status || status === "all" || r.status === status)
            .map((r) => ({
              organization: org.name,
              requisitionNo: r.requisitionNo,
              date: day(r.requisitionDate),
              requestedBy: r.requestedBy,
              priority: r.priority,
              items: Array.isArray(r.data?.items)
                ? r.data.items.slice(0, 10).map((i: Row) => i?.description ?? i?.itemName ?? i?.name ?? null).filter(Boolean)
                : [],
              itemCount: r.itemCount,
              status: r.status,
              createdBy: r.createdByName ?? null,
            })),
        );
        rows.sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")));
        return result(rows.slice(0, limit ?? 50), errors);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "list_proforma_invoices",
    {
      title: "Proforma invoices",
      description: "Proforma invoices: PI number, date, linked PO, customer, currency, status (waiting, approved, rejected), validity date.",
      inputSchema: { organization: orgParam, limit: limitParam },
      annotations: READ_ONLY,
    },
    async ({ organization, limit }) => {
      try {
        const orgs = await api.pickOrganizations(organization, true);
        const { rows, errors } = await api.eachOrganization(orgs, async (org) =>
          arrayIn(await api.get("/workspace/proforma-invoices", org.id), "proformaInvoices").map((pi) => ({
            organization: org.name,
            piNumber: pi.piNumber,
            date: day(pi.piDate),
            purchaseOrder: pi.purchaseOrder?.poNumber ?? null,
            customer: pi.customerName ?? null,
            currency: pi.currency,
            status: pi.status,
            validUntil: day(pi.validityDate),
            itemCount: Array.isArray(pi.items) ? pi.items.length : null,
          })),
        );
        rows.sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")));
        return result(rows.slice(0, limit ?? 50), errors);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "list_quotations",
    {
      title: "Quotations",
      description: "Quotations sent to customers: number, date, title, customer, currency, total before tax.",
      inputSchema: { organization: orgParam, limit: limitParam },
      annotations: READ_ONLY,
    },
    async ({ organization, limit }) => {
      try {
        const orgs = await api.pickOrganizations(organization, true);
        const { rows, errors } = await api.eachOrganization(orgs, async (org) =>
          arrayIn(await api.get("/workspace/quotations", org.id), "quotations").map((q) => {
            const items: Row[] = Array.isArray(q.items) ? q.items : [];
            return {
              organization: org.name,
              quotationNumber: q.quotationNumber,
              date: day(q.quotationDate),
              title: q.title ?? null,
              customer: q.customerName ?? null,
              currency: q.currency ?? "NPR",
              totalBeforeTax: items.reduce((s, i) => s + (num(i.quantity) ?? 0) * (num(i.rate) ?? 0), 0),
              taxPercent: num(q.taxPercent),
            };
          }),
        );
        rows.sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")));
        return result(rows.slice(0, limit ?? 50), errors);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "what_needs_attention",
    {
      title: "What needs attention",
      description:
        "A short daily summary across all the user's organizations: overdue tasks, tasks due in the next 7 days, leave requests waiting for approval, requisitions in process, and purchase orders with money outstanding. Good for a morning brief; use the other tools for details.",
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const all = await api.pickOrganizations(undefined, false);
        const proc = all.filter((o) => !o.isPortal && ["super_admin", "admin", "finance"].includes(o.role));
        const week = daysFromToday(7);
        const [tasks, leave, reqs, payables] = await Promise.all([
          api.eachOrganization(all, async (org) =>
            arrayIn(await api.get("/tasks", org.id))
              .filter((t) => assignedToMe(t) && !isDone(t.status))
              .map((t) => shapeTask(t, org.name)),
          ),
          api.eachOrganization(
            all.filter((o) => o.role === "admin" || o.role === "super_admin"),
            async (org) =>
              arrayIn(await api.get("/leaverequest", org.id))
                .filter((l) => l.status === "pending")
                .map((l) => ({ organization: org.name, employee: l.user?.fullName ?? null, from: day(l.startDate), to: day(l.endDate), title: l.title })),
          ),
          api.eachOrganization(proc, async (org) =>
            arrayIn(await api.get("/workspace/requisitions", org.id), "rows")
              .filter((r) => r.status === "in_process")
              .map((r) => ({ organization: org.name, requisitionNo: r.requisitionNo, requestedBy: r.requestedBy, priority: r.priority, date: day(r.requisitionDate) })),
          ),
          api.eachOrganization(proc, async (org) =>
            arrayIn(await api.get("/workspace/finance/purchase-orders", org.id), "rows")
              .filter((r) => (num(r.outstandingBalance) ?? 0) > 0)
              .map((r) => ({ organization: org.name, poNumber: r.poNumber ?? null, vendor: r.vendor?.name ?? r.vendorName ?? null, currency: r.currency ?? "NPR", outstanding: num(r.outstandingBalance) })),
          ),
        ]);
        const overdue = tasks.rows.filter((t) => t.overdue);
        const dueSoon = tasks.rows.filter((t) => !t.overdue && t.dueDate && t.dueDate <= week);
        const outstanding: Record<string, number> = {};
        for (const r of payables.rows) outstanding[r.currency] = (outstanding[r.currency] ?? 0) + (r.outstanding ?? 0);
        return result(
          {
            today: today(),
            overdueTasks: overdue.slice(0, 20),
            tasksDueNext7Days: dueSoon.sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate))).slice(0, 20),
            leaveAwaitingApproval: leave.rows.slice(0, 20),
            requisitionsInProcess: reqs.rows.slice(0, 20),
            payables: {
              ordersWithBalance: payables.rows.length,
              outstandingByCurrency: outstanding,
              largest: payables.rows.sort((a, b) => (b.outstanding ?? 0) - (a.outstanding ?? 0)).slice(0, 5),
            },
          },
          [...tasks.errors, ...leave.errors, ...reqs.errors, ...payables.errors],
        );
      } catch (err) {
        return failure(err);
      }
    },
  );

  return server;
}
