import { PurchaseOrderStatus, PurchaseType } from "../types/domain";

/** One line item on a new Purchase Order, submitted directly (no Purchase Request involved). */
export interface CreatePurchaseOrderItemDto {
  itemName: string;
  itemId?: number | null;
  quantity: number;
  unit?: string | null;
  unitPrice?: number | null;
  /** Optional label shown next to the unit price on the PDF, e.g. "/ kg". */
  perUnit?: string | null;
  /** Weight of one unit, its unit label (e.g. "kg") and the rate per that weight unit - see PurchaseOrderItem.unitWeight. */
  unitWeight?: number | null;
  weightUnit?: string | null;
  rate?: number | null;
  description?: string | null;
}

/** Body shape for POST /projects/:projectId/purchase-orders and POST /purchase-orders. Items
 * are no longer required up front — they're added one at a time afterward from the Overview tab
 * (see AddPurchaseOrderItemDto). `projectId` is only read on the project-less /purchase-orders
 * route (the project-scoped route takes it from the URL instead) — a PO can be created without
 * a project at all. */
export interface CreatePurchaseOrderDto {
  vendorId?: number | null;
  projectId?: number | null;
  items?: CreatePurchaseOrderItemDto[];
}

/** Body shape for POST /purchase-orders/:id/items — adding one line item to an existing PO. */
export interface AddPurchaseOrderItemDto {
  itemName: string;
  itemId?: number | null;
  hsnCode?: string | null;
  /** Whether VAT applies to this line (default true). */
  taxable?: boolean;
  /** Values for the PO's custom columns, keyed by the column's `key` (see PurchaseOrder.itemColumns). */
  customValues?: Record<string, string> | null;
  quantity: number;
  unit?: string | null;
  unitPrice?: number | null;
  /** Optional label shown next to the unit price on the PDF, e.g. "/ kg". */
  perUnit?: string | null;
  /** Weight of one unit, its unit label (e.g. "kg") and the rate per that weight unit - see PurchaseOrderItem.unitWeight. */
  unitWeight?: number | null;
  weightUnit?: string | null;
  rate?: number | null;
  description?: string | null;
}

/** Body shape for PUT /purchase-orders/:id/items/:itemId — full edit of one existing line item
 * (distinct from UpdatePurchaseOrderItemDto below, which only patches hsnCode inline with the
 * header form). */
export interface EditPurchaseOrderItemDto {
  itemName: string;
  itemId?: number | null;
  hsnCode?: string | null;
  /** Whether VAT applies to this line (default true). */
  taxable?: boolean;
  /** Values for the PO's custom columns, keyed by the column's `key` (see PurchaseOrder.itemColumns). */
  customValues?: Record<string, string> | null;
  quantity: number;
  unit?: string | null;
  unitPrice?: number | null;
  /** Optional label shown next to the unit price on the PDF, e.g. "/ kg". */
  perUnit?: string | null;
  /** Weight of one unit, its unit label (e.g. "kg") and the rate per that weight unit - see PurchaseOrderItem.unitWeight. */
  unitWeight?: number | null;
  weightUnit?: string | null;
  rate?: number | null;
  description?: string | null;
}

/** Per-item patch accepted alongside the header fields below — the only editable field on an existing PurchaseOrderItem (everything else is a snapshot fixed at creation time). */
export interface UpdatePurchaseOrderItemDto {
  id: number;
  hsnCode?: string | null;
}

/** One free-form row of a PurchaseOrderSpecTableDto — `cells` is positional, same order/length as
 * the parent table's `columns`. */
export interface PurchaseOrderSpecTableRowDto {
  cells: string[];
}

/** One free-form spec table on the PDF, right above Payment Terms (e.g. "Technical
 * Specification", "Electricity Requirement", "Electrical Motor data...") — title, column headers
 * and rows are all admin-defined, so it can match any spec sheet shape. */
export interface PurchaseOrderSpecTableDto {
  title: string;
  columns: string[];
  /** Optional line shown as a merged full-width row at the bottom of the table. */
  footerNote?: string | null;
  rows: PurchaseOrderSpecTableRowDto[];
}

/** Body shape for PUT /purchase-orders/:id. */
export interface UpdatePurchaseOrderDto {
  /** Auto-assigned at creation time (see PurchaseOrderController.createPurchaseOrder) but user-editable afterward — see the uniqueness check in PurchaseOrderController.updatePurchaseOrder. */
  poNumber?: string;
  /** Assigns the PO to a project of the same organization, or null to detach it (a PO can be created without a project and linked later). */
  projectId?: number | null;
  /** Changes the PO's vendor to another vendor of the same organization, or null to clear it. */
  vendorId?: number | null;
  /** ISO date string ("YYYY-MM-DD") — pass null to clear back to unset (Overview tab then falls back to displaying today's date). */
  poDate?: string | null;
  paymentTerms?: string | null;
  incoterms?: string | null;
  taxPercent?: number | null;
  terms?: string | null;
  deliveryPeriod?: string | null;
  finalDestination?: string | null;
  customerContactPerson?: string | null;
  customerPanVatNumber?: string | null;
  /** Overrides Organization.email in the PDF's CUSTOMER box for just this PO — falls back to
   * Organization.email (shown in the letterhead line) when unset. */
  customerEmail?: string | null;
  /** Overrides Organization.contact in the PDF's CUSTOMER box for just this PO — falls back to
   * Organization.contact (shown in the letterhead line) when unset. */
  customerPhone?: string | null;
  currency?: string;
  /** "Amount in Words" text for the PDF — null/empty = generate it from the grand total. */
  amountInWords?: string | null;
  purchaseType?: PurchaseType;
  status?: PurchaseOrderStatus;
  items?: UpdatePurchaseOrderItemDto[];
  /** User-defined extra columns of the line-items table — full replace when present. */
  itemColumns?: { key: string; label: string }[];
  /** Renamed headings of the built-in line-item columns — full replace when present (see PurchaseOrder.columnLabels). */
  columnLabels?: Record<string, string> | null;
  /** Full replace when present — omit to leave existing tables untouched, pass an empty array to
   * clear all of them. Any table missing a title or ending up with no non-blank rows is dropped
   * before saving, see PurchaseOrderController.updatePurchaseOrder. */
  specTables?: PurchaseOrderSpecTableDto[];
}
