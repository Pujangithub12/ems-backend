import { Response } from "express";
import { prisma } from "../config/prisma";
import { AuthRequest } from "../middlewares/auth";
import { accessLevelFor, canDeleteRecords, canViewPurchaseOrders, withMyAccess } from "../utils/procurementAccess";
import { getTodayNrbCurrencies } from "../utils/exchangeRates";
import { purchaseOrderGrandTotal } from "./PortalController";

/** Body of the save / create endpoints. Every field is optional; null (or "") clears it. */
type SaveTrackingDto = {
  amountProcessed?: unknown;
  amountProcessedDate?: unknown;
  vendorReceivedDate?: unknown;
  transitDate?: unknown;
  customsArrivalDate?: unknown;
  customsClearedDate?: unknown;
  goodsReceivedBy?: unknown;
  currency?: unknown;
  advancePaymentNpr?: unknown;
  commercialInvoiceNo?: unknown;
  commercialInvoiceAmount?: unknown;
  scope?: unknown;
  processingType?: unknown;
  remainingAmount?: unknown;
  piAmount?: unknown;
  // Manual entries only.
  piNumber?: unknown;
  projectName?: unknown;
  vendorName?: unknown;
  poNumber?: unknown;
};

const DATE_FIELDS = ["amountProcessedDate", "vendorReceivedDate", "transitDate", "customsArrivalDate", "customsClearedDate"] as const;
const TEXT_FIELDS = { goodsReceivedBy: "Goods received by", commercialInvoiceNo: "Commercial invoice", piNumber: "PI", projectName: "Project name", vendorName: "Vendor", poNumber: "PO No." } as const;
const ENTRY_FIELDS = ["piNumber", "projectName", "vendorName", "poNumber"] as const;
const CHOICE_FIELDS = { scope: ["local", "international"], processingType: ["LC", "TT", "RTGS"] } as const;
const AMOUNT_FIELDS = { amountProcessed: "Amount processed", advancePaymentNpr: "Advance payment", commercialInvoiceAmount: "Commercial invoice amount", remainingAmount: "Remaining amount", piAmount: "PI amount" } as const;

/** "YYYY-MM-DD" -> Date, null/"" -> null, anything else -> undefined (invalid). */
function parseDay(value: unknown): Date | null | undefined {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value ? undefined : d;
}

const day = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);

/**
 * Validates the fields present in the body. `withEntryFields` also accepts the PI / project / vendor / PO No. of a
 * manual entry (a row tied to a purchase order takes those from the PO).
 */
function parseBody(body: SaveTrackingDto, withEntryFields: boolean): { data: Record<string, unknown> } | { error: string } {
  const data: Record<string, unknown> = {};
  for (const field of DATE_FIELDS) {
    if (body[field] === undefined) continue;
    const parsed = parseDay(body[field]);
    if (parsed === undefined) return { error: `${field} must be a date (YYYY-MM-DD)` };
    data[field] = parsed;
  }
  for (const [field, label] of Object.entries(AMOUNT_FIELDS) as [keyof typeof AMOUNT_FIELDS, string][]) {
    if (body[field] === undefined) continue;
    if (body[field] === null || body[field] === "") data[field] = null;
    else {
      const amount = Number(body[field]);
      if (!Number.isFinite(amount) || amount < 0) return { error: `${label} must be a number of 0 or more` };
      data[field] = amount;
    }
  }
  if (body.currency !== undefined) {
    if (body.currency === null || body.currency === "") data.currency = null;
    else if (typeof body.currency === "string" && /^[A-Za-z]{3}$/.test(body.currency.trim())) data.currency = body.currency.trim().toUpperCase();
    else return { error: "Currency must be a 3-letter code (e.g. USD)" };
  }
  for (const [field, allowed] of Object.entries(CHOICE_FIELDS) as [keyof typeof CHOICE_FIELDS, readonly string[]][]) {
    if (body[field] === undefined) continue;
    if (body[field] === null || body[field] === "") data[field] = null;
    else if (typeof body[field] === "string" && allowed.includes(body[field] as string)) data[field] = body[field];
    else return { error: `${field} must be one of: ${allowed.join(", ")}` };
  }
  for (const [field, label] of Object.entries(TEXT_FIELDS) as [keyof typeof TEXT_FIELDS, string][]) {
    if (body[field] === undefined || (!withEntryFields && (ENTRY_FIELDS as readonly string[]).includes(field))) continue;
    if (body[field] !== null && typeof body[field] !== "string") return { error: `${label} must be text` };
    data[field] = ((body[field] as string | null) ?? "").trim().slice(0, 200) || null;
  }
  return { data };
}

type TrackingRecord = {
  amountProcessed: unknown;
  amountProcessedDate: Date | null;
  vendorReceivedDate: Date | null;
  transitDate: Date | null;
  customsArrivalDate: Date | null;
  customsClearedDate: Date | null;
  goodsReceivedBy: string | null;
  currency: string | null;
  advancePaymentNpr: unknown;
  commercialInvoiceNo: string | null;
  commercialInvoiceAmount: unknown;
  scope: string | null;
  processingType: string | null;
  remainingAmount: unknown;
  piAmount: unknown;
};

const trackingOut = (t: TrackingRecord | null) => ({
  amountProcessed: t?.amountProcessed != null ? Number(t.amountProcessed) : null,
  amountProcessedDate: day(t?.amountProcessedDate),
  vendorReceivedDate: day(t?.vendorReceivedDate),
  transitDate: day(t?.transitDate),
  customsArrivalDate: day(t?.customsArrivalDate),
  customsClearedDate: day(t?.customsClearedDate),
  goodsReceivedBy: t?.goodsReceivedBy ?? null,
  currency: t?.currency ?? null,
  advancePaymentNpr: t?.advancePaymentNpr != null ? Number(t.advancePaymentNpr) : null,
  commercialInvoiceNo: t?.commercialInvoiceNo ?? null,
  commercialInvoiceAmount: t?.commercialInvoiceAmount != null ? Number(t.commercialInvoiceAmount) : null,
  scope: t?.scope ?? null,
  processingType: t?.processingType ?? null,
  remainingAmount: t?.remainingAmount != null ? Number(t.remainingAmount) : null,
  piAmount: t?.piAmount != null ? Number(t.piAmount) : null,
});

/** Which tab a row is on: the one picked, else local for NPR and international for any other currency. */
const scopeOf = (picked: string | null, currency: string | null) => picked ?? (currency == null || currency === "NPR" ? "local" : "international");

/** A usable currency code (upper-cased 3 letters; this app's older "RMB" is NRB's "CNY"), or null for free text like "US Dollar". */
const toCurrencyCode = (raw: string | null | undefined): string | null => {
  const code = (raw ?? "").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) return null;
  return code === "RMB" ? "CNY" : code;
};

/** The amount in NPR at today's NRB sell rate, or null when the amount / currency / rate isn't available. */
const toNpr = (amount: number | null, code: string | null, sellRates: Map<string, number>): number | null => {
  if (amount == null || code == null) return null;
  const rate = code === "NPR" ? 1 : sellRates.get(code);
  return rate == null ? null : Math.round(amount * rate * 100) / 100;
};

/** A manual entry of the caller's organization, or null. */
const findEntry = (req: AuthRequest) => {
  const id = parseInt(req.params.entryId as string);
  if (!Number.isInteger(id)) return Promise.resolve(null);
  return prisma.purchaseOrderTracking.findFirst({
    where: { id, organizationId: req.organization!.id, purchaseOrderId: null },
    select: { id: true, createdById: true, piNumber: true, projectName: true, vendorName: true, poNumber: true },
  });
};

/**
 * Track PO — one row per purchase order, following it from payment to goods received, plus rows typed in by hand
 * for orders that aren't in the app. A PO's PI, project, vendor and number come from the PO itself; "Amount
 * processed" (and its date) defaults to its logged payments and "Goods received by" to its latest goods receipt,
 * but both can be typed over. A manual entry has every column typed in.
 *
 * Who can change a row: for a PO, whoever can edit that PO; for a manual entry, its creator and anyone with edit
 * access to the Purchase Orders page (super admins, finance, admins granted edit).
 */
export class PoTrackingController {
  /** GET /workspace/po-tracking */
  static list = async (req: AuthRequest, res: Response) => {
    try {
      if (!(await canViewPurchaseOrders(req))) return res.status(403).json({ message: "Forbidden" });
      const organizationId = req.organization!.id;
      const [orders, entries, nrbCurrencies] = await Promise.all([
        prisma.purchaseOrder.findMany({
          where: { organizationId },
          orderBy: { createdAt: "desc" },
          take: 500,
          select: {
            id: true,
            poNumber: true,
            status: true,
            currency: true,
            createdById: true,
            createdAt: true,
            project: { select: { name: true } },
            vendor: { select: { name: true } },
            proformaInvoices: {
              select: { piNumber: true, id: true, taxPercent: true, items: { select: { quantity: true, unitPrice: true, taxable: true } } },
              orderBy: { createdAt: "asc" },
            },
            payments: { select: { amount: true, paidDate: true } },
            goodsReceipts: { select: { receivedBy: { select: { fullName: true } } }, orderBy: { createdAt: "desc" }, take: 1 },
            tracking: true,
            taxPercent: true,
            items: { select: { quantity: true, unitPrice: true, taxable: true } },
          },
        }),
        prisma.purchaseOrderTracking.findMany({
          where: { organizationId, purchaseOrderId: null },
          orderBy: { createdAt: "desc" },
          take: 500,
        }),
        getTodayNrbCurrencies(),
      ]);
      const sellRates = new Map(nrbCurrencies.map((c) => [c.code, c.sell]));
      const canDelete = await canDeleteRecords("poTracking", req);

      const poRows = (await withMyAccess("purchaseOrder", orders, req)).map((o) => {
        const paid = o.payments.reduce((sum, p) => sum + Number(p.amount), 0);
        const lastPaid = o.payments.reduce<Date | null>((latest, p) => (!latest || p.paidDate > latest ? p.paidDate : latest), null);
        const tracking = trackingOut(o.tracking);
        const paymentsTotal = o.payments.length ? paid : null;
        // A currency picked on this page wins; otherwise the PO's own (NPR when it has none).
        const effectiveCurrency = toCurrencyCode(tracking.currency ?? (o.currency?.trim() || "NPR"));
        return {
          purchaseOrderId: o.id as number | null,
          entryId: null as number | null,
          poNumber: o.poNumber,
          status: o.status as string,
          currency: o.currency?.trim() || "NPR",
          createdAt: o.createdAt,
          piNumbers: o.proformaInvoices.map((pi) => pi.piNumber || `PI #${pi.id}`),
          projectName: o.project?.name ?? null,
          vendorName: o.vendor?.name ?? null,
          // What the PO's payments say, shown when nothing was typed here.
          paymentsTotal,
          // The PO's grand total (lines + VAT), in its currency — the remaining amount is worked out from it.
          // Total of the PO's proforma invoices (each with its own VAT %, 13 when unset, like the PI PDF).
          piTotal: o.proformaInvoices.some((pi) => pi.items.length)
            ? Math.round(o.proformaInvoices.reduce((sum, pi) => sum + purchaseOrderGrandTotal({ taxPercent: pi.taxPercent ?? 13, items: pi.items }), 0) * 100) / 100
            : null,
          poTotal: o.items.length ? Math.round(purchaseOrderGrandTotal(o) * 100) / 100 : null,
          lastPaymentDate: day(lastPaid),
          goodsReceiptBy: o.goodsReceipts[0]?.receivedBy?.fullName ?? null,
          tracking,
          effectiveCurrency,
          amountInNpr: toNpr(tracking.amountProcessed ?? paymentsTotal, effectiveCurrency, sellRates),
          canEdit: o.myAccess === "edit",
          // Deleted from Track PO (the PO itself stays) — listed only under the "Deleted rows" filter.
          removed: o.tracking?.removedAt != null,
          scope: scopeOf(tracking.scope, effectiveCurrency),
        };
      });
      const entryRows = (await withMyAccess("purchaseOrder", entries, req)).map((e) => {
        const tracking = trackingOut(e);
        // A manual entry with no currency picked is in NPR, as it always was.
        const effectiveCurrency = toCurrencyCode(tracking.currency ?? "NPR");
        return {
          purchaseOrderId: null as number | null,
          entryId: e.id as number | null,
          poNumber: e.poNumber,
          status: "manual",
          currency: "NPR",
          createdAt: e.createdAt,
          piNumbers: e.piNumber ? [e.piNumber] : [],
          projectName: e.projectName,
          vendorName: e.vendorName,
          paymentsTotal: null,
          poTotal: null,
          piTotal: null,
          lastPaymentDate: null,
          goodsReceiptBy: null,
          tracking,
          effectiveCurrency,
          amountInNpr: toNpr(tracking.amountProcessed, effectiveCurrency, sellRates),
          canEdit: e.myAccess === "edit",
          removed: false,
          scope: scopeOf(tracking.scope, effectiveCurrency),
        };
      });
      const rows = [...poRows, ...entryRows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      // Every currency NRB publishes today (plus NPR) — feeds the Currency dropdown on the page's form.
      const currencies = [{ code: "NPR", name: "Nepalese Rupee" }, ...nrbCurrencies.filter((c) => c.code !== "NPR").map(({ code, name }) => ({ code, name }))];
      return res.status(200).json({ rows, currencies, canDelete });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** PUT /purchase-orders/:id/tracking — same edit rights as the purchase order itself. */
  static save = async (req: AuthRequest, res: Response) => {
    try {
      const id = parseInt(req.params.id as string);
      const po = Number.isInteger(id)
        ? await prisma.purchaseOrder.findFirst({ where: { id, organizationId: req.organization!.id }, select: { id: true, createdById: true } })
        : null;
      if (!po || !(await canViewPurchaseOrders(req))) return res.status(404).json({ message: "Purchase order not found" });
      if ((await accessLevelFor("purchaseOrder", po, req)) !== "edit") {
        return res.status(403).json({ message: "You have view-only access to this purchase order." });
      }
      const parsed = parseBody((req.body ?? {}) as SaveTrackingDto, false);
      if ("error" in parsed) return res.status(400).json({ message: parsed.error });

      await prisma.purchaseOrderTracking.upsert({
        where: { purchaseOrderId: po.id },
        create: { purchaseOrderId: po.id, organizationId: req.organization!.id, ...parsed.data, createdById: req.user!.id, updatedById: req.user!.id },
        update: { ...parsed.data, updatedById: req.user!.id },
      });
      return res.status(200).json({ message: "Tracking updated" });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** POST /workspace/po-tracking — a manual entry, for an order that isn't in the app. */
  static create = async (req: AuthRequest, res: Response) => {
    try {
      if (!(await canViewPurchaseOrders(req))) return res.status(403).json({ message: "Forbidden" });
      const parsed = parseBody((req.body ?? {}) as SaveTrackingDto, true);
      if ("error" in parsed) return res.status(400).json({ message: parsed.error });
      if (!ENTRY_FIELDS.some((f) => parsed.data[f])) return res.status(400).json({ message: "Enter at least a PI, project, vendor or PO No." });

      const entry = await prisma.purchaseOrderTracking.create({
        data: { ...parsed.data, organizationId: req.organization!.id, createdById: req.user!.id, updatedById: req.user!.id },
        select: { id: true },
      });
      return res.status(201).json({ message: "Entry added", id: entry.id });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** PUT /workspace/po-tracking/:entryId — edit a manual entry. */
  static updateEntry = async (req: AuthRequest, res: Response) => {
    try {
      const entry = (await canViewPurchaseOrders(req)) ? await findEntry(req) : null;
      if (!entry) return res.status(404).json({ message: "Entry not found" });
      if ((await accessLevelFor("purchaseOrder", entry, req)) !== "edit") return res.status(403).json({ message: "You have view-only access to this entry." });
      const parsed = parseBody((req.body ?? {}) as SaveTrackingDto, true);
      if ("error" in parsed) return res.status(400).json({ message: parsed.error });
      // An entry must keep something to identify it by.
      if (!ENTRY_FIELDS.some((f) => (parsed.data[f] !== undefined ? parsed.data[f] : entry[f]))) {
        return res.status(400).json({ message: "Enter at least a PI, project, vendor or PO No." });
      }
      await prisma.purchaseOrderTracking.update({ where: { id: entry.id }, data: { ...parsed.data, updatedById: req.user!.id } });
      return res.status(200).json({ message: "Entry updated" });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** DELETE /workspace/po-tracking/:entryId — delete a manual entry. Super admins, and whoever they gave delete access to. */
  static removeEntry = async (req: AuthRequest, res: Response) => {
    try {
      const entry = (await canViewPurchaseOrders(req)) ? await findEntry(req) : null;
      if (!entry) return res.status(404).json({ message: "Entry not found" });
      if (!(await canDeleteRecords("poTracking", req))) return res.status(403).json({ message: "You don't have permission to delete rows on Track PO." });
      await prisma.purchaseOrderTracking.delete({ where: { id: entry.id } });
      return res.status(200).json({ message: "Entry deleted" });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /**
   * DELETE /purchase-orders/:id/tracking — deletes a purchase order's row from Track PO. The PO and the dates typed
   * here are kept, so POST .../restore brings the row back as it was. Same delete access as manual entries.
   */
  static removePoRow = (req: AuthRequest, res: Response) => PoTrackingController.setRemoved(req, res, true);

  /** POST /purchase-orders/:id/tracking/restore */
  static restorePoRow = (req: AuthRequest, res: Response) => PoTrackingController.setRemoved(req, res, false);

  private static setRemoved = async (req: AuthRequest, res: Response, removed: boolean) => {
    try {
      const id = parseInt(req.params.id as string);
      const po = Number.isInteger(id) ? await prisma.purchaseOrder.findFirst({ where: { id, organizationId: req.organization!.id }, select: { id: true } }) : null;
      if (!po || !(await canViewPurchaseOrders(req))) return res.status(404).json({ message: "Purchase order not found" });
      if (!(await canDeleteRecords("poTracking", req))) return res.status(403).json({ message: "You don't have permission to delete rows on Track PO." });
      const removedAt = removed ? new Date() : null;
      await prisma.purchaseOrderTracking.upsert({
        where: { purchaseOrderId: po.id },
        create: { purchaseOrderId: po.id, organizationId: req.organization!.id, removedAt, createdById: req.user!.id, updatedById: req.user!.id },
        update: { removedAt, updatedById: req.user!.id },
      });
      return res.status(200).json({ message: removed ? "Row deleted" : "Row restored" });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };
}
