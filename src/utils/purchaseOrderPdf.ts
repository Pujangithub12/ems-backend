import PDFDocument from "pdfkit";
import { amountToWords } from "./numberToWords";

/** Postgres `numeric` columns come back as Prisma's Decimal wrapper or null — coerce for arithmetic (same convention as costSheet.ts). */
const num = (value: { toNumber(): number } | number | string | null | undefined): number => {
  if (value == null) return 0;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") return Number(value) || 0;
  const n = value.toNumber();
  return Number.isFinite(n) ? n : 0;
};

export interface PurchaseOrderPdfItem {
  itemName: string;
  quantity: number;
  unit?: string | null;
  unitPrice?: { toNumber(): number } | number | string | null;
  /** Weight of one unit, its unit label and the rate per weight unit (see PurchaseOrderItem.unitWeight). */
  unitWeight?: { toNumber(): number } | number | string | null;
  weightUnit?: string | null;
  rate?: { toNumber(): number } | number | string | null;
  /** Optional label shown under the unit price, typed as e.g. "/ kg" or "per gm". */
  perUnit?: string | null;
  hsnCode?: string | null;
  /** Whether VAT applies to this line (default true) — the PO's Tax % is only charged on taxable lines. */
  taxable?: boolean;
  /** Values of the PO's user-defined columns, { [column key]: text } (JSON from Prisma, hence unknown). */
  customValues?: unknown;
  /** Entered on the Overview tab's "Add Item" form — shown under the item name in the Product Description cell. */
  description?: string | null;
}

export interface PurchaseOrderPdfVendor {
  name: string;
  contactPerson?: string | null;
  address?: string | null;
  location?: string | null;
  contact?: string | null;
  email?: string | null;
  panVatNumber?: string | null;
}

export interface PurchaseOrderPdfData {
  poNumber?: string | null;
  createdAt: Date;
  /** User-editable "Date" shown in the PDF's P.O. NUMBER/DATE box (Overview tab) — falls back to createdAt when unset. */
  poDate?: Date | null;
  paymentTerms?: string | null;
  /** Also displayed in the PDF's "SHIPPING TERMS" box (see triValues below) — there's no separate shippingTerms field. */
  incoterms?: string | null;
  taxPercent?: { toNumber(): number } | number | string | null;
  terms?: string | null;
  deliveryPeriod?: string | null;
  finalDestination?: string | null;
  /** Contact person name for the PDF's CUSTOMER box — the buying organization's own contact, distinct from the vendor's contactPerson. */
  customerContactPerson?: string | null;
  /** PAN/VAT registration number for the PDF's CUSTOMER box — the buying organization's own PAN/VAT, distinct from the vendor's panVatNumber. */
  customerPanVatNumber?: string | null;
  /** Overrides organizationEmail in the CUSTOMER box's "EMAIL ADDRESS" field for just this PO — organizationEmail itself now only appears in the letterhead line next to the address/phone. */
  customerEmail?: string | null;
  /** Overrides organizationContact in the CUSTOMER box's "PHONE" field for just this PO — organizationContact itself still also appears in the letterhead line next to the address/email. */
  customerPhone?: string | null;
  /** Currency label for the "Amount in Words" line (e.g. "Indian Rupees", "US Dollar") — falls back to "NPR" when unset. */
  currency?: string | null;
  /** Edited "Amount in Words" text from the PO form — when empty, it's generated from the grand total. */
  amountInWords?: string | null;
  /** "local" | "international" — when international, the VENDOR box's PAN/VAT field is labeled "GSTIN NO." instead, matching the Overview tab's field-label toggle. */
  purchaseType?: string | null;
  organizationName?: string | null;
  /** The buying organization's own letterhead details ("CUSTOMER" box + header subtitle) — from Organization.address/contact/email/website. */
  organizationAddress?: string | null;
  organizationContact?: string | null;
  organizationEmail?: string | null;
  organizationWebsite?: string | null;
  /** The organization's uploaded letterhead signature/stamp images (Settings > Organization
   * tab), drawn into the signature block — null/undefined falls back to a blank signature
   * line labeled "Authorized Signatory". */
  signatureImage?: Buffer | null;
  stampImage?: Buffer | null;
  vendor?: PurchaseOrderPdfVendor | null;
  items: PurchaseOrderPdfItem[];
  /** User-defined extra columns of the items table, [{ key, label }] (JSON from Prisma, hence unknown) — drawn between Quantity and Unit Price. */
  itemColumns?: unknown;
  /** Renamed headings of the built-in columns, { sn, item, hsn, qty, unitPrice, total } (JSON from Prisma, hence unknown). */
  columnLabels?: unknown;
  /** Any number of free-form tables shown right above Payment Terms (e.g. "Technical
   * Specification", "Electricity Requirement", "Electrical Motor data...") — each with its own
   * title, column headers and rows. `columns`/`cells` come back from Prisma as JsonValue, hence
   * `unknown` here; buildPurchaseOrderPdf coerces them to string[] defensively. Omitted from the
   * PDF entirely when there are none. */
  specTables?:
    | {
        title: string;
        columns: unknown;
        footerNote?: string | null;
        rows: { cells: unknown }[];
      }[]
    | null;
}

// ---- Colors, lifted directly from the reference template's docx (three distinct navy
// tones are intentional — the badge, the "Product Details" label, and everything else
// each use their own slightly different shade in the source document). ----
const NAVY = "#1B3E6B";
const BADGE_NAVY = "#234061";
const PRODUCT_LABEL_NAVY = "#1F487C";
const LIGHT_BG = "#DCE6F0";
const BLACK = "#000000";
const SIGNATURE_GRAY = "#545454";

// US Letter, matching the reference template's page setup exactly (not A4).
const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const MARGIN_TOP = 40;
const MARGIN_RIGHT = 54;
const MARGIN_BOTTOM = 14;
const MARGIN_LEFT = 54;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_LEFT - MARGIN_RIGHT;

// Fonts: Caladea (metric-compatible Cambria substitute) for the company name only, matching
// the docx's majorHAnsi theme heading font; Carlito (metric-compatible Calibri substitute)
// for everything else, matching the docx's minorHAnsi default body font. Both are OFL-licensed
// npm packages (@fontsource/caladea, @fontsource/carlito) rather than the real Cambria/Calibri,
// which aren't redistributable.
const FONT_COMPANY = "Company";
const FONT_BODY = "Body";
const FONT_BODY_BOLD = "Body-Bold";
const FONT_BODY_BOLD_ITALIC = "Body-BoldItalic";
// .woff (not .woff2) specifically — fontkit's TTF subsetter throws "Offset is outside the
// bounds of the DataView" on these packages' .woff2 builds; the .woff builds embed cleanly.
const FONT_COMPANY_PATH = require.resolve("@fontsource/caladea/files/caladea-latin-700-normal.woff");
const FONT_BODY_PATH = require.resolve("@fontsource/carlito/files/carlito-latin-400-normal.woff");
const FONT_BODY_BOLD_PATH = require.resolve("@fontsource/carlito/files/carlito-latin-700-normal.woff");
const FONT_BODY_BOLD_ITALIC_PATH = require.resolve("@fontsource/carlito/files/carlito-latin-700-italic.woff");

const fmtDate = (d?: Date | null) => (d ? d.toLocaleDateString("en-US") : "--");
const fmtAmount = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Fills a navy bar with white bold label text — used for every full-width section header. */
function sectionBar(doc: PDFKit.PDFDocument, x: number, y: number, width: number, height: number, label: string, fontSize = 11) {
  doc.rect(x, y, width, height).fill(NAVY);
  doc
    .fillColor("#ffffff")
    .font(FONT_COMPANY)
    .fontSize(fontSize)
    .text(label, x + 6, y + (height - fontSize) / 2, { width: width - 12 });
}

/** A bold black caption line with a plain black value line beneath it — the template's
 * "NAME OF CONTACT PERSON / COMPANY NAME / ADDRESS / PHONE / EMAIL ADDRESS" field style. */
function labeledField(doc: PDFKit.PDFDocument, x: number, y: number, width: number, caption: string, value: string) {
  doc.fillColor(BLACK).font(FONT_COMPANY).fontSize(9).text(caption, x, y, { width });
  const captionHeight = doc.heightOfString(caption, { width });
  doc
    .fillColor(BLACK)
    .font(FONT_BODY)
    .fontSize(9.5)
    .text(value || "--", x, y + captionHeight + 2, { width });
  return doc.y;
}

/**
 * Renders a Purchase Order as a PDF matching the company's reference Word template exactly:
 * same page size (US Letter), same three navy tones, same Cambria-style company name font
 * with Calibri-style body font, same column proportions for the Vendor/Customer and item
 * tables, and the same signature/stamp images. Returns the document *before* `.end()` is
 * called — callers either `.pipe(res)` it for a live download or collect it into a Buffer to
 * save alongside the PO (see purchaseOrderPdfBuffer).
 */
export function buildPurchaseOrderPdf(po: PurchaseOrderPdfData): PDFKit.PDFDocument {
  const doc = new PDFDocument({ size: [PAGE_WIDTH, PAGE_HEIGHT], margins: { top: MARGIN_TOP, right: MARGIN_RIGHT, bottom: MARGIN_BOTTOM, left: MARGIN_LEFT } });
  doc.registerFont(FONT_COMPANY, FONT_COMPANY_PATH);
  doc.registerFont(FONT_BODY, FONT_BODY_PATH);
  doc.registerFont(FONT_BODY_BOLD, FONT_BODY_BOLD_PATH);
  doc.registerFont(FONT_BODY_BOLD_ITALIC, FONT_BODY_BOLD_ITALIC_PATH);
  let y = MARGIN_TOP;

  // Everything below is positioned by hand with a running `y`, so every block must reserve its
  // height *before* drawing: if it doesn't fit, start a new page first. Left to itself, PDFKit
  // breaks the page in the middle of a text call and desyncs from `y` - that is what made long
  // item lists come out scrambled (one cell per page).
  const ensureSpace = (height: number) => {
    if (y + height > doc.page.height - MARGIN_BOTTOM) {
      doc.addPage();
      y = MARGIN_TOP;
    }
  };

  // ---- Letterhead: company name (Caladea/Cambria) + PURCHASE ORDER badge, adjacent
  // (one 2-column table in the source, ratio 6797:2815) ----
  const companyName = po.organizationName || "Purchase Order";
  const nameBlockW = (CONTENT_WIDTH * 6797) / 9612;
  const badgeW = CONTENT_WIDTH - nameBlockW;
  const badgeX = MARGIN_LEFT + nameBlockW;
  const badgeH = 38;

  doc
    .fillColor(NAVY)
    .font(FONT_COMPANY)
    .fontSize(24)
    .text(companyName, MARGIN_LEFT, y + 6, { width: nameBlockW - 8 });
  const nameBottom = doc.y;

  doc.rect(badgeX, y, badgeW, badgeH).fillAndStroke("#ffffff", BADGE_NAVY);
  doc
    .fillColor(NAVY)
    .font(FONT_BODY_BOLD)
    .fontSize(16)
    .text("PURCHASE ORDER", badgeX, y + (badgeH - 16) / 2, { width: badgeW, align: "center" });
  const badgeBottom = y + badgeH;

  // The company name (left column) and the badge (right column) don't share a height — a
  // short org name shouldn't push the address line down to match the badge's fixed height.
  // Track each column's own cursor and only reconverge once both are done.
  let leftY = nameBottom + 8;
  let rightY = badgeBottom + 8;

  const letterheadLine = [po.organizationAddress, po.organizationContact, po.organizationEmail]
    .filter((v): v is string => !!v && v.trim().length > 0)
    .join(" | ");
  if (letterheadLine) {
    doc.fillColor(NAVY).font(FONT_BODY_BOLD).fontSize(9).text(letterheadLine, MARGIN_LEFT, leftY, { width: CONTENT_WIDTH * 0.7 });
    leftY = doc.y;
  }
  leftY += 8;

  // ---- P.O. Number / Date box, aligned under the PURCHASE ORDER badge ----
  const metaW = badgeW;
  const metaX = badgeX;
  doc.rect(metaX, rightY, metaW / 2, 16).fillAndStroke("#ffffff", NAVY);
  doc.rect(metaX + metaW / 2, rightY, metaW / 2, 16).fillAndStroke("#ffffff", NAVY);
  doc
    .fillColor(NAVY)
    .font(FONT_COMPANY)
    .fontSize(7.5)
    .text("P.O. NUMBER", metaX + 6, rightY + (16 - 7.5) / 2, { width: metaW / 2 - 12 })
    .text("DATE", metaX + metaW / 2 + 6, rightY + (16 - 7.5) / 2, { width: metaW / 2 - 12 });
  doc
    .rect(metaX, rightY + 16, metaW / 2, 18)
    .stroke(NAVY)
    .rect(metaX + metaW / 2, rightY + 16, metaW / 2, 18)
    .stroke(NAVY);
  doc
    .fillColor(BLACK)
    .font(FONT_BODY_BOLD)
    .fontSize(9.5)
    .text(po.poNumber || "--", metaX + 6, rightY + 21, { width: metaW / 2 - 12 })
    .text(fmtDate(po.poDate || po.createdAt), metaX + metaW / 2 + 6, rightY + 21, { width: metaW / 2 - 12 });
  rightY += 16 + 18 + 14;

  y = Math.max(leftY, rightY);

  // ---- Vendor / Customer, one table (ratio 5625:4019, adjacent — no gap) ----
  const vendorW = (CONTENT_WIDTH * 5625) / 9644;
  const customerW = CONTENT_WIDTH - vendorW;
  const vendorX = MARGIN_LEFT;
  const customerX = MARGIN_LEFT + vendorW;

  sectionBar(doc, vendorX, y, vendorW, 16, "VENDOR");
  sectionBar(doc, customerX, y, customerW, 16, "CUSTOMER");
  const fieldsTop = y + 16;
  const fieldY = fieldsTop + 8;

  const vendor = po.vendor;
  const vendorPanVatLabel = po.purchaseType === "international" ? "GSTIN NO." : "PAN/VAT NO.";
  const vendorFields: [string, string][] = [
    ["NAME OF CONTACT PERSON", vendor?.contactPerson || "--"],
    ["COMPANY NAME", vendor?.name || "--"],
    ["ADDRESS", vendor?.address || vendor?.location || "--"],
    [vendorPanVatLabel, vendor?.panVatNumber || "--"],
    ["PHONE", vendor?.contact || "--"],
    ["EMAIL ADDRESS", vendor?.email || "--"],
  ];
  const customerFields: [string, string][] = [
    ["NAME OF CONTACT PERSON", po.customerContactPerson || "--"],
    ["COMPANY NAME", companyName],
    ["ADDRESS", po.organizationAddress || "--"],
    ["PAN/VAT NO.", po.customerPanVatNumber || "--"],
    ["PHONE", po.customerPhone || po.organizationContact || "--"],
    ["EMAIL ADDRESS", po.customerEmail || po.organizationEmail || "--"],
  ];

  // Measure both columns first so the shared light-blue-gray background can be drawn as one
  // rectangle before the text is drawn on top of it (matches the template's shaded field block).
  const measure = (fields: [string, string][], w: number) => {
    let my = fieldY;
    for (const [label, value] of fields) {
      const capH = doc.font(FONT_COMPANY).fontSize(9).heightOfString(label, { width: w });
      const valH = doc.font(FONT_BODY).fontSize(9.5).heightOfString(value || "--", { width: w });
      my += capH + 2 + valH + 8;
    }
    return my;
  };
  const fieldsBottom = Math.max(measure(vendorFields, vendorW), measure(customerFields, customerW));

  doc.rect(vendorX, fieldsTop, CONTENT_WIDTH, fieldsBottom - fieldsTop).fill(LIGHT_BG);
  doc
    .moveTo(customerX, fieldsTop)
    .lineTo(customerX, fieldsBottom)
    .strokeColor(NAVY)
    .lineWidth(1)
    .stroke();

  let vendorY = fieldY;
  let customerY = fieldY;
  for (let i = 0; i < vendorFields.length; i++) {
    const [vLabel, vValue] = vendorFields[i]!;
    const [cLabel, cValue] = customerFields[i]!;
    vendorY = labeledField(doc, vendorX + 6, vendorY, vendorW - 12, vLabel, vValue) + 8;
    customerY = labeledField(doc, customerX + 6, customerY, customerW - 12, cLabel, cValue) + 8;
  }
  y = Math.max(vendorY, customerY) + 4;

  // ---- Shipping Terms / Delivery Period / Final Destination ----
  const colGap = 10;
  const triW = (CONTENT_WIDTH - colGap * 2) / 3;
  const triLabels = ["SHIPPING TERMS", "DELIVERY PERIOD", "FINAL DESTINATION"];
  const triValues = [po.incoterms || "--", po.deliveryPeriod || "--", po.finalDestination || "--"];
  for (let i = 0; i < 3; i++) {
    const x = MARGIN_LEFT + i * (triW + colGap);
    sectionBar(doc, x, y, triW, 16, triLabels[i]!);
  }
  const triValueTop = y + 16;
  const triTextY = triValueTop + 6;
  let maxTriHeight = 0;
  for (let i = 0; i < 3; i++) {
    const value = triValues[i]!;
    maxTriHeight = Math.max(maxTriHeight, doc.font(FONT_BODY).fontSize(9).heightOfString(value, { width: triW }));
  }
  const triValueH = maxTriHeight + 12;
  for (let i = 0; i < 3; i++) {
    const x = MARGIN_LEFT + i * (triW + colGap);
    doc.rect(x, triValueTop, triW, triValueH).fill(LIGHT_BG);
  }
  for (let i = 0; i < 3; i++) {
    const x = MARGIN_LEFT + i * (triW + colGap);
    doc.fillColor(BLACK).font(FONT_BODY).fontSize(9).text(triValues[i]!, x + 6, triTextY, { width: triW - 12 });
  }
  y = triValueTop + triValueH + 6;

  // ---- "Product Details" — a compact auto-width label (not a full-width bar), matching
  // the reference: it's a run-level highlight on the heading text, not a table cell. ----
  const productLabel = "Product Details";
  ensureSpace(22 + 5 + 38 + 30);
  doc.font(FONT_COMPANY).fontSize(11);
  const productLabelW = doc.widthOfString(productLabel) + 20;
  doc.rect(MARGIN_LEFT, y, productLabelW, 22).fill(PRODUCT_LABEL_NAVY);
  doc.fillColor("#ffffff").text(productLabel, MARGIN_LEFT + 10, y + 5.5, { width: productLabelW - 20 });
  y += 22 + 5;

  // ---- Items table. Plain layout: HSN | Description | Quantity | Unit Price | Amount (ratio
  // 1090:4580:1158:1522:1294). When any item carries a unit weight, Unit Wt / Total Wt / Rate
  // columns are added right after Quantity. ----
  const weightMode = po.items.some((i) => num(i.unitWeight) > 0);
  // User-defined columns (keys prefixed "x:"): shown only when at least one item has a value in them.
  const customValueOf = (item: PurchaseOrderPdfItem, key: string): string => {
    const raw = item.customValues && typeof item.customValues === "object" ? (item.customValues as Record<string, unknown>)[key] : "";
    return raw == null ? "" : String(raw);
  };
  const customCols = (Array.isArray(po.itemColumns) ? po.itemColumns : [])
    .map((c: { key?: unknown; label?: unknown }) => ({ key: String(c?.key ?? ""), label: String(c?.label ?? "").trim() }))
    .filter((c: { key: string; label: string }) => c.key && c.label && po.items.some((i) => customValueOf(i, c.key).trim()));
  type ColKey = string;
  const colUnits: Record<ColKey, number> = weightMode
    ? { sn: 450, hsn: 900, desc: 3000, qty: 1000, unitWt: 1050, totalWt: 1150, rate: 1250, unitPrice: 1250, amount: 1350 }
    : { sn: 520, hsn: 1090, desc: 4580, qty: 1158, unitWt: 0, totalWt: 0, rate: 0, unitPrice: 1522, amount: 1294 };
  const colOrder: ColKey[] = weightMode
    ? ["sn", "desc", "hsn", "qty", "unitWt", "totalWt", "rate", "unitPrice", "amount"]
    : ["sn", "desc", "hsn", "qty", "unitPrice", "amount"];
  // The HSN Code column only appears when at least one item has a code.
  if (!po.items.some((i) => (i.hsnCode || "").trim())) colOrder.splice(colOrder.indexOf("hsn"), 1);
  for (const c of customCols) {
    colUnits[`x:${c.key}`] = 1100;
    colOrder.splice(colOrder.indexOf("qty") + 1, 0, `x:${c.key}`);
  }
  const colUnitSum = colOrder.reduce((sum, k) => sum + (colUnits[k] ?? 0), 0);

  // Units go in the headers (matching the template) when every item shares one; otherwise each cell carries its own.
  // One shared unit (compared ignoring case, so "kg" and "Kg" count as the same) goes in the header;
  // only genuinely different units are written in each cell.
  const commonUnitOf = (values: (string | null | undefined)[]): string | null => {
    const seen = new Map<string, string>();
    for (const v of values) {
      const t = (v || "").trim();
      if (t && !seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
    }
    return seen.size === 1 ? [...seen.values()][0]! : null;
  };
  const commonUnit = commonUnitOf(po.items.map((i) => i.unit));
  const commonWeightUnit = commonUnitOf(po.items.map((i) => i.weightUnit));
  const rateCurrency = po.currency?.trim() || "NPR";
  const colLabels: Record<ColKey, string> = {
    sn: "S.N.",
    hsn: "HSN Code",
    desc: "Product Description",
    qty: commonUnit ? `Quantity (${commonUnit})` : "Quantity",
    unitWt: commonWeightUnit ? `Unit Wt (${commonWeightUnit})` : "Unit Wt",
    totalWt: commonWeightUnit ? `Total Wt (${commonWeightUnit})` : "Total Wt",
    rate: `Rate (${rateCurrency}/${commonWeightUnit || "unit"})`,
    unitPrice: "Unit Price",
    amount: "Amount",
  };
  // Headings renamed on the form replace the defaults; Quantity keeps its shared-unit suffix.
  const renamed = po.columnLabels && typeof po.columnLabels === "object" ? (po.columnLabels as Record<string, unknown>) : {};
  const renamedOf = (formKey: string) => (typeof renamed[formKey] === "string" ? (renamed[formKey] as string).trim() : "");
  for (const [pdfKey, formKey] of [["sn", "sn"], ["desc", "item"], ["hsn", "hsn"], ["unitPrice", "unitPrice"], ["amount", "total"]] as const) {
    if (renamedOf(formKey)) colLabels[pdfKey] = renamedOf(formKey);
  }
  if (renamedOf("qty")) colLabels.qty = commonUnit ? `${renamedOf("qty")} (${commonUnit})` : renamedOf("qty");
  for (const c of customCols) colLabels[`x:${c.key}`] = c.label;
  const cols = colOrder.map((key) => ({
    key,
    label: colLabels[key] ?? "",
    width: (CONTENT_WIDTH * (colUnits[key] ?? 0)) / colUnitSum,
    align: key === "sn" || key === "hsn" || key === "desc" || key.startsWith("x:") ? undefined : ("right" as const),
  }));
  const colIdx = (key: ColKey) => cols.findIndex((c) => c.key === key);

  const fmtWeight = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 3 });
  // The stored unit price wins (it can be overridden by hand); a weight-priced line with no stored
  // price is worth unitWeight x rate per unit.
  const effectiveUnitPrice = (item: PurchaseOrderPdfItem) =>
    item.unitPrice != null ? num(item.unitPrice) : num(item.unitWeight) > 0 && item.rate != null ? num(item.unitWeight) * num(item.rate) : 0;
  // Unit price text, with the optional "per" label ("/ kg", "per gm") on the same line.
  const unitPriceText = (item: PurchaseOrderPdfItem) => {
    const perUnit = (item.perUnit || "").trim();
    const price = fmtAmount(effectiveUnitPrice(item));
    return perUnit ? `${price} ${perUnit}` : price;
  };
  // The text shown in every column of one item's row (shared by the width fitting below and the drawing loop).
  const cellTextsFor = (item: PurchaseOrderPdfItem, index: number): Record<ColKey, string> => {
    const rowUnit = (item.unit || "").trim();
    const rowQuantity = commonUnit ? String(item.quantity) : rowUnit ? `${item.quantity} ${rowUnit}` : String(item.quantity);
    const rowWeightUnit = (item.weightUnit || "").trim();
    const withWeightUnit = (text: string) => (commonWeightUnit || !rowWeightUnit ? text : `${text} ${rowWeightUnit}`);
    const unitWeight = num(item.unitWeight);
    const texts: Record<ColKey, string> = {
      sn: String(index + 1),
      hsn: item.hsnCode || "",
      desc: item.itemName,
      qty: rowQuantity,
      unitWt: unitWeight > 0 ? withWeightUnit(fmtWeight(unitWeight)) : "",
      totalWt: unitWeight > 0 ? withWeightUnit(fmtWeight(unitWeight * item.quantity)) : "",
      rate: item.rate != null ? (commonWeightUnit || !rowWeightUnit ? fmtAmount(num(item.rate)) : `${fmtAmount(num(item.rate))}/${rowWeightUnit}`) : "",
      unitPrice: unitPriceText(item),
      amount: fmtAmount(effectiveUnitPrice(item) * item.quantity),
    };
    for (const c of customCols) texts[`x:${c.key}`] = customValueOf(item, c.key);
    return texts;
  };

  // ---- Fit the column widths to what is actually in them, so adding columns (or long values)
  // never squeezes a figure onto two lines ("2,579,786." / "00"). Every column gets a minimum (the
  // longest unbreakable word of its header/cells; for number columns the whole figure) and a
  // preferred width (the original ratio, or the content for text columns). Product Description
  // takes whatever is left; when that gets too small the other columns give up their slack
  // (down to their minimum) before Description is squeezed any further. ----
  const fitPad = 14; // 5pt text inset on each side + a little slack
  const widthOfText = (text: string, font: string, size: number) => doc.font(font).fontSize(size).widthOfString(text);
  const longestWordW = (text: string, font: string, size: number) =>
    Math.max(0, ...text.split(/\s+/).filter(Boolean).map((w) => widthOfText(w, font, size)));
  const NUMERIC_KEYS = new Set(["qty", "unitWt", "totalWt", "rate", "unitPrice", "amount"]);
  const allCellTexts = po.items.map(cellTextsFor);
  const estSubtotal = po.items.reduce((sum, i) => sum + effectiveUnitPrice(i) * i.quantity, 0);
  const estTaxPercent = num(po.taxPercent);
  const estTaxableSubtotal = po.items.reduce((sum, i) => (i.taxable === false ? sum : sum + effectiveUnitPrice(i) * i.quantity), 0);
  const estVatText = estTaxPercent > 0 ? fmtAmount(estTaxableSubtotal * (estTaxPercent / 100)) : "";
  const minW: number[] = [];
  const prefW: number[] = [];
  cols.forEach((col) => {
    const texts = allCellTexts.map((t) => t[col.key] ?? "");
    const headerWord = longestWordW(col.label, FONT_COMPANY, 9);
    if (col.key === "desc") {
      const word = Math.max(headerWord, ...texts.map((t) => longestWordW(t, FONT_BODY_BOLD, 8.5)), ...po.items.map((i) => longestWordW(i.description || "", FONT_BODY, 8.5)));
      minW.push(Math.max(word + fitPad, 90));
      prefW.push(col.width);
    } else if (NUMERIC_KEYS.has(col.key)) {
      let full = Math.max(0, ...texts.map((t) => widthOfText(t, FONT_BODY, 8.5)));
      if (col.key === "amount" && estVatText) full = Math.max(full, widthOfText(estVatText, FONT_BODY_BOLD, 9.5), widthOfText(fmtAmount(estSubtotal), FONT_BODY_BOLD, 9.5));
      const need = Math.max(full, headerWord) + fitPad;
      minW.push(need);
      prefW.push(Math.max(need, col.width));
    } else {
      const word = Math.max(headerWord, ...texts.map((t) => longestWordW(t, FONT_BODY, 8.5)));
      const full = Math.max(0, ...texts.map((t) => widthOfText(t, FONT_BODY, 8.5)));
      const min = word + fitPad;
      minW.push(min);
      prefW.push(Math.max(min, col.width, Math.min(full + fitPad, 150)));
    }
  });
  {
    const descI = colIdx("desc");
    const widths = prefW.slice();
    const sumOthers = () => widths.reduce((sum, w, i) => (i === descI ? sum : sum + w), 0);
    const descFloor = Math.max(minW[descI]!, 150);
    let descW = CONTENT_WIDTH - sumOthers();
    if (descW < descFloor) {
      const slack = widths.reduce((sum, w, i) => (i === descI ? sum : sum + (w - minW[i]!)), 0);
      const take = Math.min(descFloor - descW, slack);
      if (slack > 0) widths.forEach((w, i) => { if (i !== descI) widths[i] = w - ((w - minW[i]!) / slack) * take; });
      descW = CONTENT_WIDTH - sumOthers();
    }
    widths[descI] = Math.max(descW, minW[descI]!);
    // Last resort (far too many columns): scale everything down proportionally to fit the page.
    const total = widths.reduce((sum, w) => sum + w, 0);
    const scale = total > CONTENT_WIDTH ? CONTENT_WIDTH / total : 1;
    cols.forEach((col, i) => { col.width = widths[i]! * scale; });
  }

  let colX = MARGIN_LEFT;
  doc.font(FONT_COMPANY).fontSize(9);
  const headerH = Math.max(
    24,
    ...cols.map((col) => doc.heightOfString(col.label, { width: col.width - 10, align: col.align || "left" }) + 14),
  );
  const drawItemsHeader = () => {
    let hx = MARGIN_LEFT;
    for (const col of cols) {
      doc.rect(hx, y, col.width, headerH).fill(NAVY);
      doc.rect(hx, y, col.width, headerH).stroke("#ffffff");
      doc
        .fillColor("#ffffff")
        .font(FONT_COMPANY)
        .fontSize(9)
        .text(col.label, hx + 5, y + 7, { width: col.width - 10, align: col.align || "left" });
      hx += col.width;
    }
    y += headerH;
  };
  drawItemsHeader();

  const descIdx = colIdx("desc");
  let itemsSubtotal = 0;
  for (const [itemIdx, item] of po.items.entries()) {
    const unitPrice = effectiveUnitPrice(item);
    const amount = unitPrice * item.quantity;
    itemsSubtotal += amount;

    const cellText = cellTextsFor(item, itemIdx);
    const rowValues = cols.map((c) => cellText[c.key] ?? "");
    const description = (item.description || "").trim();
    const descColWidth = cols[descIdx]!.width - 10;
    const nameHeight = doc.font(FONT_BODY_BOLD).fontSize(8.5).heightOfString(item.itemName, { width: descColWidth });
    const descriptionHeight = description
      ? doc.font(FONT_BODY).fontSize(8.5).heightOfString(description, { width: descColWidth }) + 2
      : 0;
    const rowHeight = Math.max(
      18,
      nameHeight + descriptionHeight + 8,
      ...cols.map((col, i) => (i === descIdx ? 0 : doc.font(FONT_BODY).fontSize(8.5).heightOfString(rowValues[i]!, { width: col.width - 10 }) + 8)),
    );

    if (y + rowHeight > doc.page.height - MARGIN_BOTTOM) {
      doc.addPage();
      y = MARGIN_TOP;
      drawItemsHeader();
    }

    colX = MARGIN_LEFT;
    for (let i = 0; i < cols.length; i++) {
      const col = cols[i]!;
      doc.rect(colX, y, col.width, rowHeight).fill(LIGHT_BG);
      doc.rect(colX, y, col.width, rowHeight).stroke("#ffffff");
      if (i === descIdx) {
        doc.fillColor(BLACK).font(FONT_BODY_BOLD).fontSize(8.5).text(item.itemName, colX + 5, y + 5, { width: descColWidth });
        if (description) {
          doc.fillColor(BLACK).font(FONT_BODY).fontSize(8.5).text(description, colX + 5, y + 5 + nameHeight + 2, { width: descColWidth });
        }
      } else {
        doc
          .fillColor(BLACK)
          .font(FONT_BODY)
          .fontSize(8.5)
          .text(rowValues[i]!, colX + 5, y + 5, { width: col.width - 10, align: col.align || "left" });
      }
      colX += col.width;
    }
    y += rowHeight;
  }

  // ---- Value Added Tax row (only when a tax % is set) — full row shaded light, label
  // left-aligned under Qty+Unit Price (merged), amount right-aligned under Amount. ----
  const taxPercent = num(po.taxPercent);
  // VAT is charged only on lines marked taxable; non-taxable lines stay in the total but not in the VAT base.
  const taxableSubtotal = po.items.reduce((sum, i) => (i.taxable === false ? sum : sum + effectiveUnitPrice(i) * i.quantity), 0);
  const vatAmount = taxPercent > 0 ? taxableSubtotal * (taxPercent / 100) : 0;
  const grandTotal = itemsSubtotal + vatAmount;

  // Totals rows span the columns: everything before Unit Price (words / VAT label), Unit Price
  // (GRAND TOTAL label), and the last column (Amount).
  const unitPriceIdx = colIdx("unitPrice");
  const hsnDescQtyW = cols.slice(0, unitPriceIdx).reduce((sum, c) => sum + c.width, 0);
  const unitPriceW = cols[unitPriceIdx]!.width;
  const amountW = cols[unitPriceIdx + 1]!.width;
  const labelColsWidth = cols.filter((c) => c.key === "sn" || c.key === "desc" || c.key === "hsn").reduce((sum, c) => sum + c.width, 0);
  const qtyUnitPriceW = hsnDescQtyW - labelColsWidth + unitPriceW;

  if (taxPercent > 0) {
    const vatRowH = 20;
    ensureSpace(vatRowH * 2 + 40); // keep the Total + VAT rows with the grand total below them
    // Total of the item amounts above, before VAT (only shown when there is a VAT row under it).
    doc.rect(MARGIN_LEFT, y, CONTENT_WIDTH, vatRowH).fill(LIGHT_BG);
    doc
      .fillColor(BLACK)
      .font(FONT_BODY_BOLD)
      .fontSize(9.5)
      .text("Sub Total", MARGIN_LEFT + labelColsWidth + 8, y + 6, { width: qtyUnitPriceW - 16, align: "right" })
      .text(fmtAmount(itemsSubtotal), MARGIN_LEFT + labelColsWidth + qtyUnitPriceW, y + 6, { width: amountW - 10, align: "right" });
    y += vatRowH;
    doc.rect(MARGIN_LEFT, y, CONTENT_WIDTH, vatRowH).fill(LIGHT_BG);
    doc
      .fillColor(BLACK)
      .font(FONT_BODY_BOLD)
      .fontSize(9.5)
      .text(`Value Added Tax @ ${taxPercent}%`, MARGIN_LEFT + labelColsWidth + 8, y + 6, { width: qtyUnitPriceW - 16, align: "right" })
      .text(fmtAmount(vatAmount), MARGIN_LEFT + labelColsWidth + qtyUnitPriceW, y + 6, { width: amountW - 10, align: "right" });
    y += vatRowH;
  }

  // ---- Amount in Words (navy, bold italic white) + Grand Total (light bg, left-aligned). The
  // grand total block takes the width its label and a large, one-line figure ("Rupees 9,107,972.00")
  // need: at least the Unit Price + Amount columns, growing leftwards into the words cell (which
  // always keeps at least 40% of its width). The figure only shrinks if it still doesn't fit. ----
  const amountWordsBody = po.amountInWords?.trim() || `${amountToWords(grandTotal, po.currency?.trim() || "NPR")}.`;
  const amountWordsText = `Amount in Words: ${amountWordsBody}`;
  const grandLabelSize = 9.5;
  const grandTotalText = `${po.currency?.trim() || "NPR"} ${fmtAmount(grandTotal)}`;
  doc.font(FONT_BODY_BOLD).fontSize(grandLabelSize);
  const grandLabelW = doc.widthOfString("GRAND TOTAL") + 22;
  doc.fontSize(grandLabelSize);
  const grandValueNeeded = doc.widthOfString(grandTotalText) + 18;
  const grandBlockMin = unitPriceW + amountW;
  const grandBlockW = Math.min(Math.max(grandBlockMin, grandLabelW + grandValueNeeded), grandBlockMin + hsnDescQtyW * 0.6);
  const wordsW = CONTENT_WIDTH - grandBlockW;
  const grandX = MARGIN_LEFT + wordsW;
  const totalRowH = Math.max(32, doc.font(FONT_BODY_BOLD_ITALIC).fontSize(8.5).heightOfString(amountWordsText, { width: wordsW - 16 }) + 12);

  ensureSpace(totalRowH);
  doc.rect(MARGIN_LEFT, y, wordsW, totalRowH).fill(NAVY);
  doc
    .fillColor("#ffffff")
    .font(FONT_BODY_BOLD_ITALIC)
    .fontSize(8.5)
    .text(amountWordsText, MARGIN_LEFT + 8, y + (totalRowH - doc.heightOfString(amountWordsText, { width: wordsW - 16 })) / 2, {
      width: wordsW - 16,
    });

  doc.rect(grandX, y, grandBlockW, totalRowH).fill(LIGHT_BG);
  doc
    .fillColor(BLACK)
    .font(FONT_BODY_BOLD)
    .fontSize(grandLabelSize)
    .text("GRAND TOTAL", grandX + 8, y + (totalRowH - grandLabelSize) / 2, { width: grandLabelW - 8, lineBreak: false });
  const grandTotalMaxW = grandBlockW - grandLabelW - 8;
  let grandTotalSize = grandLabelSize; // same size as the "GRAND TOTAL" label
  doc.font(FONT_BODY_BOLD).fontSize(grandTotalSize);
  while (grandTotalSize > 6 && doc.widthOfString(grandTotalText) > grandTotalMaxW) {
    grandTotalSize -= 0.5;
    doc.fontSize(grandTotalSize);
  }
  doc.text(grandTotalText, grandX + grandLabelW, y + (totalRowH - grandTotalSize) / 2, {
    width: grandTotalMaxW,
    lineBreak: false,
  });

  y += totalRowH + 14;

  // ---- Any number of free-form spec tables (Technical Specification, Electricity Requirement,
  // Electrical Motor data, ...) — each with its own title, column headers and rows, admin-defined
  // on the Overview tab. Rendered as a numbered plain-text list under a section title bar
  // (matching the Payment Terms section's own numbered-line style below) rather than a bordered
  // grid — one line per row: "N. <first column>: <remaining columns, comma-joined>", dropping only
  // the row's own S.N./No. column since the "N." prefix already numbers it. A table with no rows
  // is never passed in (PurchaseOrderController.updatePurchaseOrder already drops those), so
  // nothing renders here at all for a PO that hasn't set any.
  //
  // These tables can run arbitrarily long (any number of tables, any number of rows), unlike the
  // rest of this template which was built assuming everything fits on one page — so this is the
  // one section that explicitly paginates. `ensureSpace` must run before every single text call
  // that uses `y`: PDFKit's own automatic page-break (triggered the moment a `.text()` call would
  // land past the bottom margin) fires in the middle of a line if left to its own devices, which
  // desyncs it from this manually-tracked `y`. Proactively reserving space keeps `y` far enough
  // from the bottom that PDFKit's own trigger never fires. ----
  for (const table of po.specTables || []) {
    const columns = (Array.isArray(table.columns) ? table.columns : []).map((c) => String(c ?? ""));
    const rows = (table.rows || []).map((r) => (Array.isArray(r.cells) ? r.cells : []).map((c) => String(c ?? "")));
    if (columns.length === 0 || rows.length === 0) continue;

    ensureSpace(16 + 8);
    sectionBar(doc, MARGIN_LEFT, y, CONTENT_WIDTH, 16, table.title.toUpperCase());
    y += 16 + 8;

    rows.forEach((cells, rowIdx) => {
      // Column 0 is assumed to be a S.N./No. row-position column — the "N." prefix below already
      // numbers the line, so it's dropped rather than repeated. Everything after the first
      // remaining value is comma-joined onto the same line after a colon.
      const rest = columns.length > 1 ? cells.slice(1) : cells;
      const label = (rest[0] || "").trim();
      const extra = rest
        .slice(1)
        .map((v) => v.trim())
        .filter((v) => v)
        .join(", ");
      // "N." and the label (Particulars) are bold; the rest of the line stays regular weight.
      const boldPart = `${rowIdx + 1}. ${label}${extra ? ":" : ""}`;
      const line = extra ? `${boldPart} ${extra}` : boldPart;

      const lineH = doc.font(FONT_BODY_BOLD).fontSize(9).heightOfString(line, { width: CONTENT_WIDTH }) + 4;
      ensureSpace(lineH);
      doc.fillColor(BLACK).font(FONT_BODY_BOLD).fontSize(9).text(boldPart, MARGIN_LEFT, y, { width: CONTENT_WIDTH, continued: !!extra });
      if (extra) {
        doc.font(FONT_BODY).fontSize(9).text(` ${extra}`);
      }
      y += lineH;
    });

    const footerNote = (table.footerNote || "").trim();
    if (footerNote) {
      const footerH = doc.font(FONT_BODY_BOLD).fontSize(8.5).heightOfString(footerNote, { width: CONTENT_WIDTH }) + 4;
      ensureSpace(footerH);
      doc.fillColor(BLACK).font(FONT_BODY_BOLD).fontSize(8.5).text(footerNote, MARGIN_LEFT, y, { width: CONTENT_WIDTH });
      y += footerH;
    }

    y += 10;
  }

  // ---- Payment Terms ----
  const paymentTermsText = (po.paymentTerms || "").trim();
  const paymentTermsNumbered = paymentTermsText ? (/^\d+[.)]/.test(paymentTermsText) ? paymentTermsText : `1. ${paymentTermsText}`) : "";
  const paymentTermsH = paymentTermsNumbered
    ? doc.font(FONT_BODY).fontSize(9).heightOfString(paymentTermsNumbered, { width: CONTENT_WIDTH }) + 10
    : 4;
  ensureSpace(16 + 8 + paymentTermsH);
  sectionBar(doc, MARGIN_LEFT, y, CONTENT_WIDTH, 16, "PAYMENT TERMS");
  y += 16 + 8;
  if (paymentTermsText) {
    const numbered = paymentTermsNumbered;
    doc.fillColor(BLACK).font(FONT_BODY).fontSize(9).text(numbered, MARGIN_LEFT, y, { width: CONTENT_WIDTH });
    y = doc.y + 10;
  } else {
    y += 4;
  }

  if (po.terms) {
    ensureSpace(14 + doc.font(FONT_BODY).fontSize(8.5).heightOfString(po.terms, { width: CONTENT_WIDTH }) + 16);
    doc.fillColor(BLACK).font(FONT_BODY_BOLD).fontSize(9).text("Notes:", MARGIN_LEFT, y);
    y = doc.y + 2;
    doc.font(FONT_BODY).fontSize(8.5).text(po.terms, MARGIN_LEFT, y, { width: CONTENT_WIDTH });
    y = doc.y + 14;
  }

  // ---- Signature line, placed right after the content above — the org's uploaded signature image sits above the line if set,
  // otherwise it's left blank; the label is always the generic "Authorized Signatory"
  // (never a specific person's name), and the org's stamp sits alongside if set. ----
  // Sits right after whatever came before it (not pinned to the page bottom): leave room above the
  // line for the signature image (35pt) or, with a stamp, the stamp's height (66pt above the line).
  const sigClearance = po.stampImage ? 72 : 42;
  ensureSpace(sigClearance + 28);
  const sigY = y + sigClearance;
  const sigW = 100;
  if (po.signatureImage) {
    try {
      doc.image(po.signatureImage, MARGIN_LEFT, sigY - 35, { fit: [sigW, 35], valign: "bottom" });
    } catch (err) {
      console.error("Failed to embed organization signature image:", err);
    }
  }
  doc.moveTo(MARGIN_LEFT, sigY).lineTo(MARGIN_LEFT + sigW, sigY).strokeColor(BLACK).lineWidth(0.75).stroke();
  doc.fillColor(SIGNATURE_GRAY).font(FONT_BODY_BOLD).fontSize(8).text("Authorized Signatory", MARGIN_LEFT, sigY + 5, { width: 160 });
  if (po.stampImage) {
    try {
      doc.image(po.stampImage, MARGIN_LEFT + sigW - 20, sigY - 66, { fit: [82, 82] });
    } catch (err) {
      console.error("Failed to embed organization stamp image:", err);
    }
  }

  return doc;
}

/** Renders the PDF fully in memory and resolves with the finished bytes — used when the file needs to be written to disk. For a live HTTP download, prefer `buildPurchaseOrderPdf(po).pipe(res)` directly to avoid buffering. */
export function purchaseOrderPdfBuffer(po: PurchaseOrderPdfData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      const doc = buildPurchaseOrderPdf(po);
      const chunks: Buffer[] = [];
      doc.on("data", (chunk: Buffer) => chunks.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
