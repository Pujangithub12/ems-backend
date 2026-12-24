import { Response } from "express";
import { prisma } from "../config/prisma";
import { AuthRequest } from "../middlewares/auth";
import { UserRole } from "../types/enums";
import { roleHasPermission } from "../utils/permissionService";
import { accessLevelFor, canCreateRecords, canDeleteRecords, canViewPurchaseOrders, visibleToWhere, withMyAccess } from "../utils/procurementAccess";
import {
  CreatePurchaseOrderDto,
  UpdatePurchaseOrderDto,
  AddPurchaseOrderItemDto,
  EditPurchaseOrderItemDto,
} from "../dto/purchaseOrder.dto";
import { AddPurchaseOrderPaymentDto } from "../dto/purchaseOrderPayment.dto";
import { computeCostSheet } from "../utils/costSheet";
import { buildPurchaseOrderPdf, PurchaseOrderPdfData } from "../utils/purchaseOrderPdf";
import { pdfDataWithBase64Images } from "../utils/pdfDataJson";
import { currentNepaliFiscalYearLabel } from "../utils/nepaliFiscalYear";
import { downloadFileFromStorageCached } from "../config/supabaseStorage";
import { Prisma } from "../generated/prisma/client";

const SPEC_TABLES_INCLUDE = { orderBy: { orderIndex: "asc" as const }, include: { rows: { orderBy: { orderIndex: "asc" as const } } } };

const PDF_INCLUDE = { vendor: true, organization: true, items: { orderBy: { id: "asc" as const } }, specTables: SPEC_TABLES_INCLUDE } as const;

const LIST_INCLUDE = {
  vendor: true,
  project: true,
  items: { orderBy: { id: "asc" as const } },
  createdBy: { select: { id: true, fullName: true } },
  shipment: { select: { status: true } },
  // Shown in the delete confirmation, since deleting a PO removes these with it.
  _count: { select: { proformaInvoices: true, goodsReceipts: true, payments: true } },
} as const;

/** Purchase Order tab (procurement pipeline v2, step 3): created directly via createPurchaseOrder, then read/updated/tracked here through PI/Shipment/GRN. */
/** A line with both a unit weight and a rate is priced by weight: unless a unit price was typed in
 * explicitly (the form pre-fills unitWeight x rate but lets it be overridden), the unit price is
 * derived as unitWeight x rate, so quantity x unitPrice equals total weight x rate everywhere
 * (totals, VAT, cost sheet, Finance, PDF) without any of those needing to know about weights. */
function resolveWeightPricing(input: { unitWeight?: number | null | undefined; weightUnit?: string | null | undefined; rate?: number | null | undefined; unitPrice?: number | null | undefined }) {
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  const unitWeight = valid(input.unitWeight) ? input.unitWeight : null;
  const rate = valid(input.rate) ? input.rate : null;
  const derived = unitWeight != null && rate != null ? Math.round(unitWeight * rate * 1e6) / 1e6 : null;
  const unitPrice = input.unitPrice ?? derived;
  return { unitWeight, weightUnit: input.weightUnit?.trim() || null, rate, unitPrice };
}

/** Cleans the PO's custom line-item columns: a list of { key, label } with unique keys and non-blank labels (max 10). */
function sanitizeItemColumns(input: unknown): { key: string; label: string }[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: { key: string; label: string }[] = [];
  for (const c of input) {
    const key = typeof c?.key === "string" ? c.key.trim().slice(0, 40) : "";
    const label = typeof c?.label === "string" ? c.label.trim().slice(0, 60) : "";
    if (!key || !label || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, label });
    if (out.length >= 10) break;
  }
  return out;
}

/** Built-in line-item columns whose heading can be renamed (see PurchaseOrder.columnLabels). */
const LABELLED_COLUMNS = ["sn", "item", "hsn", "qty", "unit", "unitPrice", "vat", "total"] as const;

/** Cleans renamed headings into { column: text } (unknown columns and blanks dropped), or DbNull when there are none. */
function sanitizeColumnLabels(input: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull {
  if (!input || typeof input !== "object" || Array.isArray(input)) return Prisma.DbNull;
  const out: Record<string, string> = {};
  for (const key of LABELLED_COLUMNS) {
    const value = (input as Record<string, unknown>)[key];
    const label = typeof value === "string" ? value.trim().slice(0, 60) : "";
    if (label) out[key] = label;
  }
  return Object.keys(out).length ? out : Prisma.DbNull;
}

/** Cleans one item's custom column values into { key: text } (blank values dropped), or DbNull when there are none. */
function sanitizeCustomValues(input: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull {
  if (!input || typeof input !== "object" || Array.isArray(input)) return Prisma.DbNull;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    const text = typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
    if (text) out[k] = text.slice(0, 500);
  }
  return Object.keys(out).length ? out : Prisma.DbNull;
}

export class PurchaseOrderController {
  /** Loads one PO in the exact shape DETAIL_INCLUDE used to produce — but as several parallel
   * queries instead of one giant nested `include`. A single query combining this many sibling
   * one-to-many relations (items, specTables, statusHistory, proformaInvoices, goodsReceipts)
   * makes Prisma/Postgres fan out a join across all of them at once, multiplying row counts
   * together before Prisma can reassemble them — measured at ~6-8s for a PO with only a
   * handful of rows in each relation, vs ~300-400ms done this way (each relation requires only
   * one WHERE purchaseOrderId = ? query, no fan-out since they're no longer joined together in
   * the same statement). Every write below that previously re-fetched via DETAIL_INCLUDE to
   * return the updated PO was paying this same cost on its own response. */
  private static async loadPurchaseOrderDetail(id: number) {
    const [base, items, specTables, statusHistory, proformaInvoices, goodsReceipts] = await Promise.all([
      prisma.purchaseOrder.findUnique({
        where: { id },
        include: {
          vendor: true,
          project: true,
          createdBy: { select: { id: true, fullName: true } },
          updatedBy: { select: { id: true, fullName: true } },
          shipment: { include: { insurance: true, customs: { include: { documents: true } }, letterOfCredit: true } },
        },
      }),
      prisma.purchaseOrderItem.findMany({ where: { purchaseOrderId: id }, include: { item: true }, orderBy: { id: "asc" } }),
      prisma.purchaseOrderSpecTable.findMany({
        where: { purchaseOrderId: id },
        orderBy: { orderIndex: "asc" },
        include: { rows: { orderBy: { orderIndex: "asc" } } },
      }),
      prisma.purchaseOrderStatusHistory.findMany({
        where: { purchaseOrderId: id },
        include: { changedBy: { select: { id: true, fullName: true } } },
        orderBy: { createdAt: "desc" },
      }),
      prisma.proformaInvoice.findMany({ where: { purchaseOrderId: id }, include: { items: true }, orderBy: { createdAt: "desc" } }),
      prisma.goodsReceipt.findMany({
        where: { purchaseOrderId: id },
        include: { items: true, photos: true, warehouse: true, receivedBy: { select: { id: true, fullName: true } } },
        orderBy: { createdAt: "desc" },
      }),
    ]);
    if (!base) return null;
    return { ...base, items, specTables, statusHistory, proformaInvoices, goodsReceipts };
  }

  /** GET /workspace/purchase-orders — aggregated across every project in the organization.
   * Every admin / finance / super admin sees all of them (see canViewPurchaseOrders); other members see none. */
  static getOrganizationPurchaseOrders = async (req: AuthRequest, res: Response) => {
    try {
      if (!(await canViewPurchaseOrders(req))) return res.status(403).json({ message: "You don't have access to purchase orders." });
      const purchaseOrders = await prisma.purchaseOrder.findMany({
        where: {
          organizationId: req.organization!.id,
          ...(await visibleToWhere("purchaseOrder", req)),
        },
        include: LIST_INCLUDE,
        orderBy: { createdAt: "desc" },
        // Safety cap, not real pagination — this endpoint has no page/pageSize UI, so this just
        // stops unbounded growth from degrading the page further as PO history accumulates.
        take: 500,
      });
      const canDelete = await canDeleteRecords("purchaseOrder", req);
      const rows = await withMyAccess("purchaseOrder", purchaseOrders, req);
      return res.status(200).json({ purchaseOrders: rows.map((po) => ({ ...po, canDelete })) });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** GET /projects/:projectId/purchase-orders — flat list for one project (its Overview tab adds them up). Besides
   * the people who can view POs, the project's own assignees may read it. */
  static getPurchaseOrders = async (req: AuthRequest, res: Response) => {
    const { projectId } = req.params;
    try {
      const project = await prisma.project.findFirst({
        where: { id: parseInt(projectId as string), organizationId: req.organization!.id },
      });
      if (!project) return res.status(404).json({ message: "Project not found" });
      if (!(await canViewPurchaseOrders(req))) {
        const assigned = await prisma.projectAssignee.findFirst({ where: { projectId: project.id, userId: req.user!.id } });
        if (!assigned) return res.status(403).json({ message: "You don't have access to this project's purchase orders." });
      }

      const purchaseOrders = await prisma.purchaseOrder.findMany({
        where: {
          projectId: project.id,
          ...(await visibleToWhere("purchaseOrder", req)),
        },
        include: LIST_INCLUDE,
        orderBy: { createdAt: "desc" },
      });
      return res.status(200).json({ purchaseOrders: await withMyAccess("purchaseOrder", purchaseOrders, req) });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** Next incremental number for the current Nepali fiscal year, scoped to the organization —
   * looks at existing `{number}-{fiscalYear}` PO numbers for that fiscal year and takes the
   * highest + 1 (starting at 1). A manually-edited poNumber that doesn't match the pattern is
   * ignored rather than breaking the count. */
  private static async nextPoNumber(organizationId: number): Promise<string> {
    const fiscalYear = currentNepaliFiscalYearLabel();
    const suffix = `-${fiscalYear}`;
    const candidates = await prisma.purchaseOrder.findMany({
      where: { organizationId, poNumber: { endsWith: suffix } },
      select: { poNumber: true },
    });
    const pattern = new RegExp(`^(\\d+)${suffix.replace(/\//g, "\\/")}$`);
    let maxNumber = 0;
    for (const { poNumber } of candidates) {
      const match = poNumber?.match(pattern);
      if (match) maxNumber = Math.max(maxNumber, parseInt(match[1]!, 10));
    }
    return `${maxNumber + 1}-${fiscalYear}`;
  }

  /** POST /projects/:projectId/purchase-orders (project-scoped) or POST /purchase-orders
   * (org-wide — project is optional, e.g. for a PO not yet tied to a specific project) —
   * creates a PO directly (vendor picked up front, no Purchase Request involved). Items are
   * optional at creation time — they're added one at a time afterward from the Overview tab's
   * Line Items section (see addPurchaseOrderItem). poNumber is auto-generated as "{number}-{nepali
   * fiscal year}" (e.g. "1-83/84"), incrementing per organization per fiscal year — still
   * editable afterward via updatePurchaseOrder, which enforces uniqueness on manual edits. */
  static createPurchaseOrder = async (req: AuthRequest, res: Response) => {
    const { vendorId, items, projectId: bodyProjectId }: CreatePurchaseOrderDto = req.body;
    const projectIdRaw =
      (req.params.projectId as string | undefined) ?? (bodyProjectId != null ? String(bodyProjectId) : undefined);

    if (items !== undefined) {
      if (!Array.isArray(items)) {
        return res.status(400).json({ message: "Items must be an array" });
      }
      for (const item of items) {
        if (!item || typeof item.itemName !== "string" || !item.itemName.trim()) {
          return res.status(400).json({ message: "Every item needs a name" });
        }
      }
    }

    try {
      if (!(await canCreateRecords("purchaseOrder", req))) {
        return res.status(403).json({ message: "You don't have permission to create purchase orders." });
      }
      const organizationId = req.organization!.id;
      let project: { id: number } | null = null;
      if (projectIdRaw) {
        project = await prisma.project.findFirst({
          where: { id: parseInt(projectIdRaw), organizationId },
        });
        if (!project) return res.status(404).json({ message: "Project not found" });
      }

      const poNumber = await PurchaseOrderController.nextPoNumber(organizationId);

      const createdPo = await prisma.purchaseOrder.create({
        data: {
          organizationId,
          projectId: project?.id ?? null,
          vendorId: vendorId ?? null,
          createdById: req.user!.id,
          poNumber,
          status: "created",
          items: {
            create: (items ?? []).map((item) => ({
              itemName: item.itemName.trim(),
              itemId: item.itemId ?? null,
              quantity: item.quantity ?? 1,
              unit: item.unit ?? null,
              ...resolveWeightPricing(item),
              perUnit: item.perUnit?.trim() || null,
              description: item.description ?? null,
            })),
          },
        },
      });

      const changedBy = await prisma.user.findUnique({ where: { id: req.user!.id } });
      await prisma.purchaseOrderStatusHistory.create({
        data: {
          toStatus: "created",
          purchaseOrderId: createdPo.id,
          ...(changedBy ? { changedById: changedBy.id } : {}),
        },
      });

      const purchaseOrder = await prisma.purchaseOrder.findUnique({
        where: { id: createdPo.id },
        include: { vendor: true, project: true, items: { orderBy: { id: "asc" as const } } },
      });

      return res.status(201).json({ message: "Purchase order created", purchaseOrder });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  private static async loadOwnedPurchaseOrder(id: string, organizationId: number) {
    const purchaseOrder = await prisma.purchaseOrder.findFirst({
      where: { id: parseInt(id) },
    });
    if (!purchaseOrder || purchaseOrder.organizationId !== organizationId) return null;
    return purchaseOrder;
  }

  /** Whether the caller may see POs at all (see utils/procurementAccess.ts). Used everywhere loadOwnedPurchaseOrder gates access to a specific PO. */
  private static async isVisibleTo(purchaseOrder: { id: number; createdById: number | null }, req: AuthRequest) {
    void purchaseOrder;
    // Every admin / finance member can view every PO — editing is gated separately (see canEdit).
    return canViewPurchaseOrders(req);
  }

  /** Writes need "edit" access: the creator, finance/super_admin, or an admin the PO was shared with at the "edit" level. */
  private static async canEdit(purchaseOrder: { id: number; createdById: number | null }, req: AuthRequest) {
    return (await accessLevelFor("purchaseOrder", purchaseOrder, req)) === "edit";
  }

  /** GET /purchase-orders/:id/detail — everything the PO detail screen needs across the whole downstream pipeline. */
  static getPurchaseOrderDetail = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    try {
      const owned = await PurchaseOrderController.loadOwnedPurchaseOrder(id as string, req.organization!.id);
      if (!owned || !(await PurchaseOrderController.isVisibleTo(owned, req))) {
        return res.status(404).json({ message: "Purchase order not found" });
      }

      const purchaseOrder = await PurchaseOrderController.loadPurchaseOrderDetail(owned.id);
      if (!purchaseOrder) return res.status(404).json({ message: "Purchase order not found" });

      // What the caller may do with this PO, so the UI can lock editing for view-only page access.
      const access = { canEdit: await PurchaseOrderController.canEdit(owned, req) };
      return res.status(200).json({ purchaseOrder: { ...purchaseOrder, access } });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** PUT /purchase-orders/:id — update terms/delivery/status fields. Any status change is
   * allowed here (no strict transition machine). Reachable by anyone holding the
   * "projects.procurement" permission (admin/super_admin by default) plus finance/super_admin
   * unconditionally. */
  static updatePurchaseOrder = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const {
      poNumber,
      projectId,
      vendorId,
      poDate,
      paymentTerms,
      incoterms,
      taxPercent,
      terms,
      deliveryPeriod,
      finalDestination,
      customerContactPerson,
      customerPanVatNumber,
      customerEmail,
      customerPhone,
      currency,
      amountInWords,
      purchaseType,
      status,
      items,
      itemColumns,
      columnLabels,
      specTables,
    }: UpdatePurchaseOrderDto = req.body;

    try {
      const canEdit =
        (await roleHasPermission(req.user!.role, "projects.procurement")) ||
        req.user!.role === UserRole.FINANCE ||
        req.user!.role === UserRole.SUPER_ADMIN;
      if (!canEdit) return res.status(403).json({ message: "Forbidden" });

      const existing = await PurchaseOrderController.loadOwnedPurchaseOrder(id as string, req.organization!.id);
      if (!existing || !(await PurchaseOrderController.isVisibleTo(existing, req))) {
        return res.status(404).json({ message: "Purchase order not found" });
      }
      if (!(await PurchaseOrderController.canEdit(existing, req))) {
        return res.status(403).json({ message: "You have view-only access to this purchase order." });
      }

      const previousStatus = existing.status;
      const data: any = { updatedById: req.user!.id };

      if (poNumber !== undefined) {
        const trimmed = poNumber.trim();
        if (!trimmed) {
          return res.status(400).json({ message: "PO number cannot be empty" });
        }
        const duplicate = await prisma.purchaseOrder.findFirst({
          where: { poNumber: trimmed, organizationId: req.organization!.id, NOT: { id: existing.id } },
        });
        if (duplicate) {
          return res.status(400).json({ message: `PO number "${trimmed}" is already in use by another purchase order` });
        }
        data.poNumber = trimmed;
      }
      if (projectId !== undefined) {
        if (projectId === null) {
          data.projectId = null;
        } else {
          const project = await prisma.project.findFirst({ where: { id: Number(projectId), organizationId: req.organization!.id }, select: { id: true } });
          if (!project) return res.status(404).json({ message: "Project not found" });
          data.projectId = project.id;
        }
      }
      if (vendorId !== undefined) {
        if (vendorId === null) {
          data.vendorId = null;
        } else {
          const vendor = await prisma.vendor.findFirst({ where: { id: Number(vendorId), organizationId: req.organization!.id }, select: { id: true } });
          if (!vendor) return res.status(404).json({ message: "Vendor not found" });
          data.vendorId = vendor.id;
        }
      }
      if (poDate !== undefined) data.poDate = poDate ? new Date(poDate) : null;
      if (paymentTerms !== undefined) data.paymentTerms = paymentTerms;
      if (incoterms !== undefined) data.incoterms = incoterms;
      if (taxPercent !== undefined) data.taxPercent = taxPercent;
      if (terms !== undefined) data.terms = terms;
      if (deliveryPeriod !== undefined) data.deliveryPeriod = deliveryPeriod;
      if (finalDestination !== undefined) data.finalDestination = finalDestination;
      if (customerContactPerson !== undefined) data.customerContactPerson = customerContactPerson;
      if (customerPanVatNumber !== undefined) data.customerPanVatNumber = customerPanVatNumber;
      if (customerEmail !== undefined) data.customerEmail = customerEmail;
      if (customerPhone !== undefined) data.customerPhone = customerPhone;
      if (currency !== undefined) data.currency = currency.trim().toUpperCase();
      if (amountInWords !== undefined) data.amountInWords = amountInWords?.trim() || null;
      if (purchaseType !== undefined) data.purchaseType = purchaseType;
      if (status !== undefined) data.status = status;
      if (itemColumns !== undefined) {
        const cols = sanitizeItemColumns(itemColumns);
        data.itemColumns = cols.length ? cols : Prisma.DbNull;
      }
      if (columnLabels !== undefined) data.columnLabels = sanitizeColumnLabels(columnLabels);
      if (specTables !== undefined) {
        const resolvedTables = (Array.isArray(specTables) ? specTables : [])
          .map((table, tableIndex) => {
            const title = (table?.title || "").trim();
            const columns = (Array.isArray(table?.columns) ? table.columns : []).map((c) => (c || "").trim());
            const footerNote = (table?.footerNote || "").trim();
            const rows = (Array.isArray(table?.rows) ? table.rows : [])
              .map((row) => ({ cells: (Array.isArray(row?.cells) ? row.cells : []).map((c) => (c ?? "").toString().trim()) }))
              .filter((row) => row.cells.some((c) => c));
            return { title, columns, footerNote, rows, orderIndex: tableIndex };
          })
          .filter((table) => table.title && table.columns.length > 0 && table.rows.length > 0);

        data.specTables = {
          deleteMany: {},
          ...(resolvedTables.length > 0
            ? {
                create: resolvedTables.map((table) => ({
                  title: table.title,
                  columns: table.columns,
                  footerNote: table.footerNote || null,
                  orderIndex: table.orderIndex,
                  rows: { create: table.rows.map((row, rowIndex) => ({ cells: row.cells, orderIndex: rowIndex })) },
                })),
              }
            : {}),
        };
      }

      await prisma.purchaseOrder.update({ where: { id: existing.id }, data });

      if (Array.isArray(items)) {
        for (const item of items) {
          if (!item || typeof item.id !== "number") continue;
          await prisma.purchaseOrderItem.updateMany({
            where: { id: item.id, purchaseOrderId: existing.id },
            data: { hsnCode: item.hsnCode ?? null },
          });
        }
      }

      if (status !== undefined && status !== previousStatus) {
        const changedBy = await prisma.user.findUnique({ where: { id: req.user!.id } });
        await prisma.purchaseOrderStatusHistory.create({
          data: {
            fromStatus: previousStatus,
            toStatus: status,
            purchaseOrderId: existing.id,
            ...(changedBy ? { changedById: changedBy.id } : {}),
          },
        });
      }

      const purchaseOrder = await prisma.purchaseOrder.findUnique({
        where: { id: existing.id },
        include: { vendor: true, project: true },
      });

      return res.status(200).json({ message: "Purchase order updated", purchaseOrder });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** POST /purchase-orders/:id/items — adds a single line item to an existing PO (used by the
   * "Add Item" form on the Overview tab, now that items are no longer collected at creation
   * time). Same edit permission as updatePurchaseOrder. */
  static addPurchaseOrderItem = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { itemName, itemId, hsnCode, taxable, customValues, quantity, unit, unitPrice, perUnit, unitWeight, weightUnit, rate, description }: AddPurchaseOrderItemDto = req.body;

    if (typeof itemName !== "string" || !itemName.trim()) {
      return res.status(400).json({ message: "Item name is required" });
    }
    if (typeof quantity !== "number" || !Number.isFinite(quantity) || quantity <= 0) {
      return res.status(400).json({ message: "A valid quantity is required" });
    }

    try {
      const canEdit =
        (await roleHasPermission(req.user!.role, "projects.procurement")) ||
        req.user!.role === UserRole.FINANCE ||
        req.user!.role === UserRole.SUPER_ADMIN;
      if (!canEdit) return res.status(403).json({ message: "Forbidden" });

      const existing = await PurchaseOrderController.loadOwnedPurchaseOrder(id as string, req.organization!.id);
      if (!existing || !(await PurchaseOrderController.isVisibleTo(existing, req))) {
        return res.status(404).json({ message: "Purchase order not found" });
      }
      if (!(await PurchaseOrderController.canEdit(existing, req))) {
        return res.status(403).json({ message: "You have view-only access to this purchase order." });
      }

      await prisma.purchaseOrderItem.create({
        data: {
          purchaseOrderId: existing.id,
          itemName: itemName.trim(),
          itemId: itemId ?? null,
          hsnCode: hsnCode?.trim() || null,
          taxable: taxable ?? true,
          customValues: sanitizeCustomValues(customValues),
          quantity,
          unit: unit ?? null,
          ...resolveWeightPricing({ unitPrice, unitWeight, weightUnit, rate }),
          perUnit: perUnit?.trim() || null,
          description: description?.trim() || null,
        },
      });

      await prisma.purchaseOrder.update({ where: { id: existing.id }, data: { updatedById: req.user!.id } });

      const purchaseOrder = await PurchaseOrderController.loadPurchaseOrderDetail(existing.id);

      return res.status(201).json({ message: "Item added", purchaseOrder });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** Loads a PurchaseOrderItem scoped to both the given PO and organization — used by
   * editPurchaseOrderItem/deletePurchaseOrderItem so an itemId can't be aimed at another PO. */
  private static async loadOwnedPurchaseOrderItem(poId: string, itemId: string, organizationId: number) {
    const po = await PurchaseOrderController.loadOwnedPurchaseOrder(poId, organizationId);
    if (!po) return null;
    const item = await prisma.purchaseOrderItem.findFirst({
      where: { id: parseInt(itemId), purchaseOrderId: po.id },
    });
    if (!item) return null;
    return { po, item };
  }

  /** PUT /purchase-orders/:id/items/:itemId — full edit of one line item (Overview tab's Line
   * Items table). Same edit permission as addPurchaseOrderItem. */
  static editPurchaseOrderItem = async (req: AuthRequest, res: Response) => {
    const { id, itemId } = req.params;
    const { itemName, itemId: catalogItemId, hsnCode, taxable, customValues, quantity, unit, unitPrice, perUnit, unitWeight, weightUnit, rate, description }: EditPurchaseOrderItemDto =
      req.body;

    if (typeof itemName !== "string" || !itemName.trim()) {
      return res.status(400).json({ message: "Item name is required" });
    }
    if (typeof quantity !== "number" || !Number.isFinite(quantity) || quantity <= 0) {
      return res.status(400).json({ message: "A valid quantity is required" });
    }

    try {
      const canEdit =
        (await roleHasPermission(req.user!.role, "projects.procurement")) ||
        req.user!.role === UserRole.FINANCE ||
        req.user!.role === UserRole.SUPER_ADMIN;
      if (!canEdit) return res.status(403).json({ message: "Forbidden" });

      const loaded = await PurchaseOrderController.loadOwnedPurchaseOrderItem(
        id as string,
        itemId as string,
        req.organization!.id,
      );
      if (!loaded || !(await PurchaseOrderController.isVisibleTo(loaded.po, req))) {
        return res.status(404).json({ message: "Purchase order item not found" });
      }
      if (!(await PurchaseOrderController.canEdit(loaded.po, req))) {
        return res.status(403).json({ message: "You have view-only access to this purchase order." });
      }

      await prisma.purchaseOrderItem.update({
        where: { id: loaded.item.id },
        data: {
          itemName: itemName.trim(),
          itemId: catalogItemId ?? null,
          // Only touched when the caller sends it, so older clients leave the stored HSN alone.
          ...(hsnCode !== undefined ? { hsnCode: hsnCode?.trim() || null } : {}),
          ...(taxable !== undefined ? { taxable } : {}),
          ...(customValues !== undefined ? { customValues: sanitizeCustomValues(customValues) } : {}),
          quantity,
          unit: unit ?? null,
          ...resolveWeightPricing({ unitPrice, unitWeight, weightUnit, rate }),
          perUnit: perUnit?.trim() || null,
          description: description?.trim() || null,
        },
      });

      await prisma.purchaseOrder.update({ where: { id: loaded.po.id }, data: { updatedById: req.user!.id } });

      const purchaseOrder = await PurchaseOrderController.loadPurchaseOrderDetail(loaded.po.id);

      return res.status(200).json({ message: "Item updated", purchaseOrder });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** GET /workspace/purchase-orders/permissions — what the caller may do on the Purchase Orders page as a whole
   * (per-record edit access comes with each row as `myAccess`). */
  static getPurchaseOrderPermissions = async (req: AuthRequest, res: Response) => {
    try {
      const [canCreate, canDelete] = await Promise.all([canCreateRecords("purchaseOrder", req), canDeleteRecords("purchaseOrder", req)]);
      return res.status(200).json({ canCreate, canDelete });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** DELETE /purchase-orders/:id — removes the PO and everything recorded under it (items, proforma invoices,
   * shipment, goods receipts, payments — all cascade). Super admins, or people given delete access on the
   * Purchase Orders page. Stock already added to Inventory by an accepted goods receipt is not reversed. */
  static deletePurchaseOrder = async (req: AuthRequest, res: Response) => {
    try {
      if (!(await canDeleteRecords("purchaseOrder", req))) {
        return res.status(403).json({ message: "You don't have permission to delete purchase orders." });
      }
      const owned = await PurchaseOrderController.loadOwnedPurchaseOrder(req.params.id as string, req.organization!.id);
      if (!owned) return res.status(404).json({ message: "Purchase order not found" });
      await prisma.purchaseOrder.delete({ where: { id: owned.id } });
      return res.status(200).json({ message: "Purchase order deleted" });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** DELETE /purchase-orders/:id/items/:itemId — removes one line item. Same edit permission as
   * addPurchaseOrderItem. Any goods receipt line items already recorded against this row keep
   * their own history but lose the link (onDelete: SetNull on GoodsReceiptItem.purchaseOrderItem). */
  static deletePurchaseOrderItem = async (req: AuthRequest, res: Response) => {
    const { id, itemId } = req.params;

    try {
      const canEdit =
        (await roleHasPermission(req.user!.role, "projects.procurement")) ||
        req.user!.role === UserRole.FINANCE ||
        req.user!.role === UserRole.SUPER_ADMIN;
      if (!canEdit) return res.status(403).json({ message: "Forbidden" });

      const loaded = await PurchaseOrderController.loadOwnedPurchaseOrderItem(
        id as string,
        itemId as string,
        req.organization!.id,
      );
      if (!loaded || !(await PurchaseOrderController.isVisibleTo(loaded.po, req))) {
        return res.status(404).json({ message: "Purchase order item not found" });
      }
      if (!(await PurchaseOrderController.canEdit(loaded.po, req))) {
        return res.status(403).json({ message: "You have view-only access to this purchase order." });
      }

      await prisma.purchaseOrderItem.delete({ where: { id: loaded.item.id } });

      await prisma.purchaseOrder.update({ where: { id: loaded.po.id }, data: { updatedById: req.user!.id } });

      const purchaseOrder = await PurchaseOrderController.loadPurchaseOrderDetail(loaded.po.id);

      return res.status(200).json({ message: "Item deleted", purchaseOrder });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  private static async loadOwnedPurchaseOrderPayment(poId: string, paymentId: string, organizationId: number) {
    const po = await PurchaseOrderController.loadOwnedPurchaseOrder(poId, organizationId);
    if (!po) return null;
    const payment = await prisma.purchaseOrderPayment.findFirst({
      where: { id: parseInt(paymentId), purchaseOrderId: po.id },
    });
    if (!payment) return null;
    return { po, payment };
  }

  /** POST /purchase-orders/:id/payments — logs one installment paid against a PO (Finance
   * page). A PO can be paid in several installments, so this is additive, not a single-field
   * update. Same edit permission as addPurchaseOrderItem — finance must be able to log
   * payments even though finance doesn't hold "projects.procurement" by default. */
  static addPurchaseOrderPayment = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { amount, paidDate, exchangeRate, reference, notes }: AddPurchaseOrderPaymentDto = req.body;

    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ message: "A valid amount is required" });
    }
    const parsedDate = paidDate ? new Date(paidDate) : null;
    if (!parsedDate || Number.isNaN(parsedDate.getTime())) {
      return res.status(400).json({ message: "A valid paid date is required" });
    }
    if (exchangeRate != null && (typeof exchangeRate !== "number" || !Number.isFinite(exchangeRate) || exchangeRate <= 0)) {
      return res.status(400).json({ message: "A valid exchange rate is required" });
    }

    try {
      const canEdit =
        (await roleHasPermission(req.user!.role, "projects.procurement")) ||
        req.user!.role === UserRole.FINANCE ||
        req.user!.role === UserRole.SUPER_ADMIN;
      if (!canEdit) return res.status(403).json({ message: "Forbidden" });

      const existing = await PurchaseOrderController.loadOwnedPurchaseOrder(id as string, req.organization!.id);
      if (!existing || !(await PurchaseOrderController.isVisibleTo(existing, req))) {
        return res.status(404).json({ message: "Purchase order not found" });
      }
      if (!(await PurchaseOrderController.canEdit(existing, req))) {
        return res.status(403).json({ message: "You have view-only access to this purchase order." });
      }

      await prisma.purchaseOrderPayment.create({
        data: {
          purchaseOrderId: existing.id,
          amount,
          paidDate: parsedDate,
          exchangeRate: exchangeRate ?? null,
          reference: reference?.trim() || null,
          notes: notes?.trim() || null,
          createdById: req.user!.id,
        },
      });

      const purchaseOrder = await PurchaseOrderController.loadPurchaseOrderDetail(existing.id);

      return res.status(201).json({ message: "Payment logged", purchaseOrder });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** DELETE /purchase-orders/:id/payments/:paymentId — removes one logged payment. Same edit
   * permission as addPurchaseOrderPayment. */
  static deletePurchaseOrderPayment = async (req: AuthRequest, res: Response) => {
    const { id, paymentId } = req.params;

    try {
      const canEdit =
        (await roleHasPermission(req.user!.role, "projects.procurement")) ||
        req.user!.role === UserRole.FINANCE ||
        req.user!.role === UserRole.SUPER_ADMIN;
      if (!canEdit) return res.status(403).json({ message: "Forbidden" });

      const loaded = await PurchaseOrderController.loadOwnedPurchaseOrderPayment(
        id as string,
        paymentId as string,
        req.organization!.id,
      );
      if (!loaded || !(await PurchaseOrderController.isVisibleTo(loaded.po, req))) {
        return res.status(404).json({ message: "Payment not found" });
      }
      if (!(await PurchaseOrderController.canEdit(loaded.po, req))) {
        return res.status(403).json({ message: "You have view-only access to this purchase order." });
      }

      await prisma.purchaseOrderPayment.delete({ where: { id: loaded.payment.id } });

      const purchaseOrder = await PurchaseOrderController.loadPurchaseOrderDetail(loaded.po.id);

      return res.status(200).json({ message: "Payment deleted", purchaseOrder });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /**
   * Shared by downloadPdf and sendPdfEmail — loads the PO (org/visibility-checked) and its
   * letterhead images, and assembles the PurchaseOrderPdfData the renderer needs. Returns null
   * when the PO doesn't exist, isn't in the caller's organization, or isn't visible to them, so
   * both callers can respond 404 the same way.
   */
  private static async loadPdfData(
    id: string,
    req: AuthRequest,
  ): Promise<{ pdfData: PurchaseOrderPdfData; downloadName: string } | null> {
    const purchaseOrder = await prisma.purchaseOrder.findFirst({ where: { id: parseInt(id, 10) }, include: PDF_INCLUDE });
    if (
      !purchaseOrder ||
      purchaseOrder.organizationId !== req.organization!.id ||
      !(await PurchaseOrderController.isVisibleTo(purchaseOrder, req))
    ) {
      return null;
    }

    // A missing/unreadable letterhead image shouldn't block PDF generation — the template
    // just falls back to a blank signature line.
    const loadOrgImage = async (key: string | null | undefined) => {
      if (!key) return null;
      try {
        return await downloadFileFromStorageCached(key);
      } catch (error) {
        console.error(`Failed to load organization letterhead image "${key}":`, error);
        return null;
      }
    };
    const [signatureImage, stampImage] = await Promise.all([
      loadOrgImage(purchaseOrder.organization?.signatureImagePath),
      loadOrgImage(purchaseOrder.organization?.stampImagePath),
    ]);

    const pdfData: PurchaseOrderPdfData = {
      poNumber: purchaseOrder.poNumber,
      createdAt: purchaseOrder.createdAt,
      poDate: purchaseOrder.poDate,
      paymentTerms: purchaseOrder.paymentTerms,
      incoterms: purchaseOrder.incoterms,
      taxPercent: purchaseOrder.taxPercent,
      terms: purchaseOrder.terms,
      deliveryPeriod: purchaseOrder.deliveryPeriod,
      finalDestination: purchaseOrder.finalDestination,
      customerContactPerson: purchaseOrder.customerContactPerson,
      customerPanVatNumber: purchaseOrder.customerPanVatNumber,
      customerEmail: purchaseOrder.customerEmail,
      customerPhone: purchaseOrder.customerPhone,
      purchaseType: purchaseOrder.purchaseType,
      currency: purchaseOrder.currency,
      amountInWords: purchaseOrder.amountInWords,
      organizationName: purchaseOrder.organization?.name ?? null,
      organizationAddress: purchaseOrder.organization?.address ?? null,
      organizationContact: purchaseOrder.organization?.contact ?? null,
      organizationEmail: purchaseOrder.organization?.email ?? null,
      organizationWebsite: purchaseOrder.organization?.website ?? null,
      signatureImage,
      stampImage,
      vendor: purchaseOrder.vendor,
      items: purchaseOrder.items,
      itemColumns: purchaseOrder.itemColumns,
      columnLabels: purchaseOrder.columnLabels,
      specTables: purchaseOrder.specTables,
    };

    // poNumber can contain "/" (e.g. "1-83/84" — incremental number + Nepali fiscal year),
    // which isn't safe inside a Content-Disposition/attachment filename, so swap it for "-" there only.
    const downloadName = (purchaseOrder.poNumber || `PO-${purchaseOrder.id}`).replace(/\//g, "-");
    return { pdfData, downloadName };
  }

  /**
   * GET /purchase-orders/:id/pdf — renders the PO on demand and streams it back as an
   * attachment (forces a download rather than an inline view). Always regenerated live from
   * current data rather than any stored snapshot, so edits made afterward (HSN codes, shipping
   * terms, etc.) show up the next time someone downloads it.
   */
  static downloadPdf = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    try {
      const loaded = await PurchaseOrderController.loadPdfData(id as string, req);
      if (!loaded) {
        return res.status(404).json({ message: "Purchase order not found" });
      }
      const { pdfData, downloadName } = loaded;

      const doc = buildPurchaseOrderPdf(pdfData);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${downloadName}.pdf"`);
      doc.pipe(res);
      doc.end();
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };


  /**
   * GET /purchase-orders/:id/pdf-data - the same data downloadPdf feeds the renderer, as JSON
   * (letterhead images base64-encoded), so the browser can draw the PDF itself.
   */
  static getPdfData = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    try {
      const loaded = await PurchaseOrderController.loadPdfData(id as string, req);
      if (!loaded) return res.status(404).json({ message: "Purchase order not found" });
      return res.status(200).json({ pdfData: pdfDataWithBase64Images(loaded.pdfData), downloadName: loaded.downloadName });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** GET /purchase-orders/:id/cost-sheet — spec section 9's landed-cost breakdown, always computed on the fly. */
  static getCostSheet = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    try {
      const existing = await PurchaseOrderController.loadOwnedPurchaseOrder(id as string, req.organization!.id);
      if (!existing || !(await PurchaseOrderController.isVisibleTo(existing, req))) {
        return res.status(404).json({ message: "Purchase order not found" });
      }

      const costSheet = await computeCostSheet(existing.id);
      return res.status(200).json({ costSheet });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

}