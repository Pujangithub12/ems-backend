import { Response } from "express";
import { prisma } from "../config/prisma";
import { AuthRequest } from "../middlewares/auth";
import {
  AddProformaInvoiceDto,
  UpdateProformaInvoiceDto,
  ProformaInvoiceItemInput,
} from "../dto/proformaInvoice.dto";
import { ProformaInvoiceStatus } from "../types/domain";
import { buildProformaInvoicePdf, ProformaInvoicePdfData } from "../utils/proformaInvoicePdf";
import { pdfDataWithBase64Images } from "../utils/pdfDataJson";
import { downloadFileFromStorageCached } from "../config/supabaseStorage";
import { accessLevelFor, canDeleteRecords, visibleToWhere, withMyAccess } from "../utils/procurementAccess";

const DETAIL_INCLUDE = {
  purchaseOrder: true,
  vendor: true,
  items: { include: { item: true } },
} as const;

const PDF_INCLUDE = {
  purchaseOrder: { include: { organization: true } },
  organization: true,
  items: true,
} as const;

const LIST_INCLUDE = {
  purchaseOrder: { include: { vendor: true, project: true } },
  vendor: true,
  items: true,
} as const;

const PI_NUMBER_RE = /^PI-(\d+)$/i;

/** Next default PI Number for an organization: PI-<n+1>, zero-padded to at least 3 digits, where
 * n is the highest number found among the organization's existing "PI-###"-style numbers
 * (anything not matching that shape, e.g. a fully custom number, is ignored for this). Respects
 * manual edits — editing a PI's number to PI-025 makes the next default PI-026, since an edited
 * value is picked up here the same way as a previously auto-generated one. */
async function nextPiNumber(organizationId: number): Promise<string> {
  const rows = await prisma.proformaInvoice.findMany({
    where: { organizationId, piNumber: { not: null } },
    select: { piNumber: true },
  });
  let max = 0;
  for (const row of rows) {
    const match = row.piNumber?.match(PI_NUMBER_RE);
    if (match) max = Math.max(max, parseInt(match[1]!, 10));
  }
  return `PI-${String(max + 1).padStart(3, "0")}`;
}

/** Resolves item-name/catalog-item pairs for a proforma invoice's line items — prefers the catalog reference when given. Tolerates an empty/undefined list. */
async function resolveItemInputs(rawItems: ProformaInvoiceItemInput[] | undefined, organizationId: number) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return [];
  }
  const resolved: {
    itemName: string;
    itemId: number | null;
    quantity: number;
    unit: string | null;
    unitPrice: number | null;
    hsnCode: string | null;
    taxable: boolean;
  }[] = [];

  for (const raw of rawItems) {
    let catalogItem = null as Awaited<ReturnType<typeof prisma.catalogItem.findFirst>> | null;
    if (raw.itemId) {
      catalogItem = await prisma.catalogItem.findFirst({ where: { id: raw.itemId, organizationId } });
      if (!catalogItem) throw new Error("Selected item not found");
    }
    const itemName = catalogItem ? catalogItem.name : typeof raw.itemName === "string" ? raw.itemName.trim() : "";
    // Item name is optional on PIs — a line can be saved with just a price/quantity and named later.

    resolved.push({
      itemName,
      itemId: catalogItem?.id ?? null,
      quantity: raw.quantity && raw.quantity > 0 ? raw.quantity : 1,
      unit: raw.unit ?? null,
      unitPrice: raw.unitPrice ?? null,
      hsnCode: raw.hsnCode ?? null,
      taxable: raw.taxable ?? true,
    });
  }
  return resolved;
}

/** Proforma Invoice (procurement pipeline v2, step 4): PurchaseOrder -> ProformaInvoice -> Shipment/Insurance/Customs. */
export class ProformaInvoiceController {
  /** Plain admins only see PIs they created or that were shared with them (see utils/procurementAccess.ts). */
  private static async canSee(pi: { id: number; createdById: number | null }, req: AuthRequest) {
    void pi;
    void req;
    return true; // every admin / finance member can view every PI — only editing is permission-gated (see canEdit)
  }

  /** Writes need "edit" access — a view-only share can read but not change a PI. */
  private static async canEdit(pi: { id: number; createdById: number | null }, req: AuthRequest) {
    return (await accessLevelFor("proformaInvoice", pi, req)) === "edit";
  }

  private static async loadOwnedProformaInvoice(id: string, organizationId: number) {
    const proformaInvoice = await prisma.proformaInvoice.findFirst({
      where: { id: parseInt(id) },
      include: DETAIL_INCLUDE,
    });
    if (!proformaInvoice || proformaInvoice.organizationId !== organizationId) return null;
    return proformaInvoice;
  }

  /** GET /workspace/proforma-invoices — every proforma invoice in the organization (PO-backed or standalone), for the sidebar Proforma Invoices page. */
  static getAllProformaInvoices = async (req: AuthRequest, res: Response) => {
    try {
      const proformaInvoices = await prisma.proformaInvoice.findMany({
        where: { organizationId: req.organization!.id, ...(await visibleToWhere("proformaInvoice", req)) },
        include: LIST_INCLUDE,
        orderBy: { createdAt: "desc" },
        // Safety cap, not real pagination — this endpoint has no page/pageSize UI, so this just
        // stops unbounded growth from degrading the page further as PI history accumulates.
        take: 500,
      });
      const canDelete = await canDeleteRecords("proformaInvoice", req);
      const rows = await withMyAccess("proformaInvoice", proformaInvoices, req);
      return res.status(200).json({ proformaInvoices: rows.map((pi) => ({ ...pi, canDelete })) });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** POST /purchase-orders/:id/proforma-invoices — creates a proforma invoice for a purchase order with its line items. Admin-gated (see routes.ts). */
  static addProformaInvoice = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const {
      piNumber,
      piDate,
      currency,
      exchangeRate,
      paymentTerms,
      validityDate,
      taxPercent,
      customerPan,
      customerName,
      customerContactPerson,
      customerAddress,
      customerEmail,
      customerContact,
      vendorPan,
      vendorName,
      vendorContactPerson,
      vendorAddress,
      vendorContact,
      vendorEmail,
      bankBeneficiaryName,
      bankAccountNumber,
      bankName,
      bankSwiftCode,
      bankAddress,
      deliveryTerms,
      placeOfLoading,
      placeOfDischarge,
      modeOfShipment,
      notes,
      amountInWords,
      items,
    }: AddProformaInvoiceDto = req.body;

    try {
      const purchaseOrder = await prisma.purchaseOrder.findFirst({
        where: { id: parseInt(id as string), organizationId: req.organization!.id },
      });
      if (!purchaseOrder) return res.status(404).json({ message: "Purchase order not found" });
      if ((await accessLevelFor("purchaseOrder", purchaseOrder, req)) !== "edit") {
        return res.status(403).json({ message: "You don't have edit access to this purchase order." });
      }

      let resolvedItems;
      try {
        resolvedItems = await resolveItemInputs(items, req.organization!.id);
      } catch (validationError) {
        return res.status(400).json({ message: (validationError as Error).message });
      }

      const finalPiNumber = piNumber?.trim() || (await nextPiNumber(req.organization!.id));

      const created = await prisma.proformaInvoice.create({
        data: {
          purchaseOrderId: purchaseOrder.id,
          organizationId: req.organization!.id,
          createdById: req.user!.id,
          currency: currency ?? "NPR",
          exchangeRate: exchangeRate ?? 1,
          piNumber: finalPiNumber,
          ...(piDate ? { piDate: new Date(piDate) } : {}),
          ...(paymentTerms ? { paymentTerms } : {}),
          ...(validityDate ? { validityDate: new Date(validityDate) } : {}),
          ...(taxPercent !== undefined ? { taxPercent } : {}),
          ...(customerPan ? { customerPan } : {}),
          ...(customerName ? { customerName } : {}),
          ...(customerContactPerson ? { customerContactPerson } : {}),
          ...(customerAddress ? { customerAddress } : {}),
          ...(customerEmail ? { customerEmail } : {}),
          ...(customerContact ? { customerContact } : {}),
          ...(vendorPan ? { vendorPan } : {}),
          ...(vendorName ? { vendorName } : {}),
          ...(vendorContactPerson ? { vendorContactPerson } : {}),
          ...(vendorAddress ? { vendorAddress } : {}),
          ...(vendorContact ? { vendorContact } : {}),
          ...(vendorEmail ? { vendorEmail } : {}),
          ...(bankBeneficiaryName ? { bankBeneficiaryName } : {}),
          ...(bankAccountNumber ? { bankAccountNumber } : {}),
          ...(bankName ? { bankName } : {}),
          ...(bankSwiftCode ? { bankSwiftCode } : {}),
          ...(bankAddress ? { bankAddress } : {}),
          ...(deliveryTerms ? { deliveryTerms } : {}),
          ...(placeOfLoading ? { placeOfLoading } : {}),
          ...(placeOfDischarge ? { placeOfDischarge } : {}),
          ...(modeOfShipment ? { modeOfShipment } : {}),
          ...(notes ? { notes } : {}),
          ...(amountInWords?.trim() ? { amountInWords: amountInWords.trim() } : {}),
          items: { create: resolvedItems },
        },
      });

      const proformaInvoice = await prisma.proformaInvoice.findUnique({
        where: { id: created.id },
        include: { items: true },
      });

      return res.status(201).json({ message: "Proforma invoice created", proformaInvoice });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** POST /workspace/proforma-invoices — creates a proforma invoice with no purchase order behind it
   * (a standalone/quote-only PI). Vendor details are either linked from an existing Vendor (vendorId)
   * or entered freeform (vendorName/vendorContactPerson/...) — mirrors FinanceManualRecord's pattern
   * for org-scoped rows that aren't tied to a real PurchaseOrder. Admin-gated (see routes.ts). */
  static addStandaloneProformaInvoice = async (req: AuthRequest, res: Response) => {
    const {
      piNumber,
      piDate,
      currency,
      exchangeRate,
      paymentTerms,
      validityDate,
      taxPercent,
      customerPan,
      customerName,
      customerContactPerson,
      customerAddress,
      customerEmail,
      customerContact,
      vendorPan,
      vendorId,
      vendorName,
      vendorContactPerson,
      vendorAddress,
      vendorContact,
      vendorEmail,
      bankBeneficiaryName,
      bankAccountNumber,
      bankName,
      bankSwiftCode,
      bankAddress,
      deliveryTerms,
      placeOfLoading,
      placeOfDischarge,
      modeOfShipment,
      notes,
      amountInWords,
      items,
    }: AddProformaInvoiceDto = req.body;

    try {
      let linkedVendor = null as Awaited<ReturnType<typeof prisma.vendor.findFirst>> | null;
      if (vendorId) {
        linkedVendor = await prisma.vendor.findFirst({ where: { id: vendorId, organizationId: req.organization!.id } });
        if (!linkedVendor) return res.status(404).json({ message: "Selected vendor not found" });
      }

      let resolvedItems;
      try {
        resolvedItems = await resolveItemInputs(items, req.organization!.id);
      } catch (validationError) {
        return res.status(400).json({ message: (validationError as Error).message });
      }

      const finalPiNumber = piNumber?.trim() || (await nextPiNumber(req.organization!.id));

      const created = await prisma.proformaInvoice.create({
        data: {
          organizationId: req.organization!.id,
          createdById: req.user!.id,
          ...(vendorId ? { vendorId } : {}),
          currency: currency ?? "NPR",
          exchangeRate: exchangeRate ?? 1,
          piNumber: finalPiNumber,
          ...(piDate ? { piDate: new Date(piDate) } : {}),
          ...(paymentTerms ? { paymentTerms } : {}),
          ...(validityDate ? { validityDate: new Date(validityDate) } : {}),
          ...(taxPercent !== undefined ? { taxPercent } : {}),
          ...(customerPan ? { customerPan } : {}),
          ...(customerName ? { customerName } : {}),
          ...(customerContactPerson ? { customerContactPerson } : {}),
          ...(customerAddress ? { customerAddress } : {}),
          ...(customerEmail ? { customerEmail } : {}),
          ...(customerContact ? { customerContact } : {}),
          ...(vendorPan ? { vendorPan } : {}),
          ...(vendorName ? { vendorName } : {}),
          ...(vendorContactPerson ? { vendorContactPerson } : {}),
          ...(vendorAddress ? { vendorAddress } : {}),
          ...(vendorContact ? { vendorContact } : {}),
          ...(vendorEmail ? { vendorEmail } : {}),
          ...(bankBeneficiaryName ? { bankBeneficiaryName } : {}),
          ...(bankAccountNumber ? { bankAccountNumber } : {}),
          ...(bankName ? { bankName } : {}),
          ...(bankSwiftCode ? { bankSwiftCode } : {}),
          ...(bankAddress ? { bankAddress } : {}),
          ...(deliveryTerms ? { deliveryTerms } : {}),
          ...(placeOfLoading ? { placeOfLoading } : {}),
          ...(placeOfDischarge ? { placeOfDischarge } : {}),
          ...(modeOfShipment ? { modeOfShipment } : {}),
          ...(notes ? { notes } : {}),
          ...(amountInWords?.trim() ? { amountInWords: amountInWords.trim() } : {}),
          items: { create: resolvedItems },
        },
      });

      const proformaInvoice = await prisma.proformaInvoice.findUnique({
        where: { id: created.id },
        include: { items: true, vendor: true },
      });

      return res.status(201).json({ message: "Proforma invoice created", proformaInvoice });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** PUT /proforma-invoices/:id — update fields and/or full-replace line items. Admin-gated. */
  static updateProformaInvoice = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const {
      piNumber,
      piDate,
      currency,
      exchangeRate,
      paymentTerms,
      validityDate,
      status,
      taxPercent,
      customerPan,
      customerName,
      customerContactPerson,
      customerAddress,
      customerEmail,
      customerContact,
      vendorPan,
      vendorId,
      vendorName,
      vendorContactPerson,
      vendorAddress,
      vendorContact,
      vendorEmail,
      bankBeneficiaryName,
      bankAccountNumber,
      bankName,
      bankSwiftCode,
      bankAddress,
      deliveryTerms,
      placeOfLoading,
      placeOfDischarge,
      modeOfShipment,
      notes,
      amountInWords,
      items,
    }: UpdateProformaInvoiceDto = req.body;

    try {
      const existing = await ProformaInvoiceController.loadOwnedProformaInvoice(id as string, req.organization!.id);
      if (!existing || !(await ProformaInvoiceController.canSee(existing, req))) {
        return res.status(404).json({ message: "Proforma invoice not found" });
      }
      if (!(await ProformaInvoiceController.canEdit(existing, req))) {
        return res.status(403).json({ message: "You have view-only access to this proforma invoice." });
      }

      const data: any = {};
      if (piNumber !== undefined) data.piNumber = piNumber;
      if (currency !== undefined) data.currency = currency;
      if (exchangeRate !== undefined) data.exchangeRate = exchangeRate;
      if (paymentTerms !== undefined) data.paymentTerms = paymentTerms;
      if (status !== undefined) data.status = status;
      if (piDate !== undefined) data.piDate = piDate ? new Date(piDate) : null;
      if (validityDate !== undefined) data.validityDate = validityDate ? new Date(validityDate) : null;
      if (taxPercent !== undefined) data.taxPercent = taxPercent;
      if (customerPan !== undefined) data.customerPan = customerPan;
      if (customerName !== undefined) data.customerName = customerName;
      if (customerContactPerson !== undefined) data.customerContactPerson = customerContactPerson;
      if (customerAddress !== undefined) data.customerAddress = customerAddress;
      if (customerEmail !== undefined) data.customerEmail = customerEmail;
      if (customerContact !== undefined) data.customerContact = customerContact;
      if (vendorPan !== undefined) data.vendorPan = vendorPan;
      if (vendorId !== undefined) {
        if (vendorId) {
          const linkedVendor = await prisma.vendor.findFirst({ where: { id: vendorId, organizationId: req.organization!.id } });
          if (!linkedVendor) return res.status(404).json({ message: "Selected vendor not found" });
        }
        data.vendorId = vendorId;
      }
      if (vendorName !== undefined) data.vendorName = vendorName;
      if (vendorContactPerson !== undefined) data.vendorContactPerson = vendorContactPerson;
      if (vendorAddress !== undefined) data.vendorAddress = vendorAddress;
      if (vendorContact !== undefined) data.vendorContact = vendorContact;
      if (vendorEmail !== undefined) data.vendorEmail = vendorEmail;
      if (bankBeneficiaryName !== undefined) data.bankBeneficiaryName = bankBeneficiaryName;
      if (bankAccountNumber !== undefined) data.bankAccountNumber = bankAccountNumber;
      if (bankName !== undefined) data.bankName = bankName;
      if (bankSwiftCode !== undefined) data.bankSwiftCode = bankSwiftCode;
      if (bankAddress !== undefined) data.bankAddress = bankAddress;
      if (deliveryTerms !== undefined) data.deliveryTerms = deliveryTerms;
      if (placeOfLoading !== undefined) data.placeOfLoading = placeOfLoading;
      if (placeOfDischarge !== undefined) data.placeOfDischarge = placeOfDischarge;
      if (modeOfShipment !== undefined) data.modeOfShipment = modeOfShipment;
      if (notes !== undefined) data.notes = notes;
      if (amountInWords !== undefined) data.amountInWords = amountInWords?.trim() || null;

      if (items !== undefined) {
        let resolvedItems;
        try {
          resolvedItems = await resolveItemInputs(items, req.organization!.id);
        } catch (validationError) {
          return res.status(400).json({ message: (validationError as Error).message });
        }
        // Full-replace the line items.
        await prisma.proformaInvoiceItem.deleteMany({ where: { proformaInvoiceId: existing.id } });
        data.items = { create: resolvedItems };
      }

      await prisma.proformaInvoice.update({ where: { id: existing.id }, data });

      const proformaInvoice = await prisma.proformaInvoice.findUnique({
        where: { id: existing.id },
        include: DETAIL_INCLUDE,
      });
      return res.status(200).json({ message: "Proforma invoice updated", proformaInvoice });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** DELETE /proforma-invoices/:id — super admins, or people given delete access on the Proforma Invoices page. */
  static deleteProformaInvoice = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    try {
      if (!(await canDeleteRecords("proformaInvoice", req))) {
        return res.status(403).json({ message: "You don't have permission to delete proforma invoices." });
      }
      const existing = await ProformaInvoiceController.loadOwnedProformaInvoice(id as string, req.organization!.id);
      if (!existing || !(await ProformaInvoiceController.canSee(existing, req))) {
        return res.status(404).json({ message: "Proforma invoice not found" });
      }

      await prisma.proformaInvoice.delete({ where: { id: existing.id } });
      return res.status(200).json({ message: "Proforma invoice deleted" });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** PUT /proforma-invoices/:id/status — waiting/approved/rejected, settable directly (no transition machine). Admin-gated. */
  static changeStatus = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { status }: { status: ProformaInvoiceStatus } = req.body;

    try {
      const existing = await ProformaInvoiceController.loadOwnedProformaInvoice(id as string, req.organization!.id);
      if (!existing || !(await ProformaInvoiceController.canSee(existing, req))) {
        return res.status(404).json({ message: "Proforma invoice not found" });
      }
      if (!(await ProformaInvoiceController.canEdit(existing, req))) {
        return res.status(403).json({ message: "You have view-only access to this proforma invoice." });
      }

      await prisma.proformaInvoice.update({ where: { id: existing.id }, data: { status } });

      const proformaInvoice = await prisma.proformaInvoice.findUnique({
        where: { id: existing.id },
        include: DETAIL_INCLUDE,
      });
      return res.status(200).json({ message: "Status updated", proformaInvoice });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** POST /proforma-invoices/:itemId/attachment — upload the single PI PDF, overwriting any previous file. Admin-gated. Expects multer single("file"); route param is :itemId because uploadProformaInvoiceFile's destination callback reads req.params.itemId. */
  static addAttachment = async (req: AuthRequest, res: Response) => {
    const { itemId } = req.params;
    const file = (req as any).file as Express.Multer.File | undefined;
    if (!file) return res.status(400).json({ message: "A file is required" });

    try {
      const existing = await ProformaInvoiceController.loadOwnedProformaInvoice(itemId as string, req.organization!.id);
      if (!existing || !(await ProformaInvoiceController.canSee(existing, req))) {
        return res.status(404).json({ message: "Proforma invoice not found" });
      }
      if (!(await ProformaInvoiceController.canEdit(existing, req))) {
        return res.status(403).json({ message: "You have view-only access to this proforma invoice." });
      }

      const proformaInvoice = await prisma.proformaInvoice.update({
        where: { id: existing.id },
        data: {
          fileName: file.originalname,
          filePath: file.path.replace(/\\/g, "/").replace(/^uploads\//, ""),
        },
      });

      return res.status(200).json({ message: "Attachment uploaded", proformaInvoice });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /**
   * Shared by downloadPdf and getPdfData: loads the PI (org-checked) plus the letterhead images
   * and assembles the ProformaInvoicePdfData the renderer needs. Null when not found / not in the
   * caller's organization.
   */
  private static async loadPdfData(id: string, req: AuthRequest) {
    const proformaInvoice = await prisma.proformaInvoice.findFirst({
      where: { id: parseInt(id) },
      include: PDF_INCLUDE,
    });
    if (!proformaInvoice || proformaInvoice.organizationId !== req.organization!.id) return null;
    if (!(await ProformaInvoiceController.canSee(proformaInvoice, req))) return null;

    const organization = proformaInvoice.purchaseOrder?.organization ?? proformaInvoice.organization;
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
      loadOrgImage(organization?.signatureImagePath),
      loadOrgImage(organization?.stampImagePath),
    ]);

    const pdfData: ProformaInvoicePdfData = {
      piNumber: proformaInvoice.piNumber,
      piDate: proformaInvoice.piDate,
      taxPercent: proformaInvoice.taxPercent,
      currency: proformaInvoice.currency,
      paymentTerms: proformaInvoice.paymentTerms,
      notes: proformaInvoice.notes,
      amountInWords: proformaInvoice.amountInWords,
      customerName: proformaInvoice.customerName,
      customerContactPerson: proformaInvoice.customerContactPerson,
      customerAddress: proformaInvoice.customerAddress,
      customerPan: proformaInvoice.customerPan,
      customerEmail: proformaInvoice.customerEmail,
      customerContact: proformaInvoice.customerContact,
      organizationContactPerson: proformaInvoice.purchaseOrder?.customerContactPerson ?? null,
      vendorName: proformaInvoice.vendorName,
      vendorContactPerson: proformaInvoice.vendorContactPerson,
      vendorAddress: proformaInvoice.vendorAddress,
      vendorEmail: proformaInvoice.vendorEmail,
      vendorContact: proformaInvoice.vendorContact,
      organizationName: organization?.name ?? null,
      organizationAddress: organization?.address ?? null,
      organizationContact: organization?.contact ?? null,
      organizationEmail: organization?.email ?? null,
      vendorPan: proformaInvoice.vendorPan,
      bankBeneficiaryName: proformaInvoice.bankBeneficiaryName,
      bankAccountNumber: proformaInvoice.bankAccountNumber,
      bankName: proformaInvoice.bankName,
      bankSwiftCode: proformaInvoice.bankSwiftCode,
      bankAddress: proformaInvoice.bankAddress,
      deliveryTerms: proformaInvoice.deliveryTerms,
      placeOfLoading: proformaInvoice.placeOfLoading,
      placeOfDischarge: proformaInvoice.placeOfDischarge,
      modeOfShipment: proformaInvoice.modeOfShipment,
      signatureImage,
      stampImage,
      items: proformaInvoice.items,
    };
    const downloadName = (proformaInvoice.piNumber || `PI-${proformaInvoice.id}`).replace(/\//g, "-");
    return { pdfData, downloadName };
  }

  /**
   * GET /proforma-invoices/:id/pdf - renders the PI on demand and streams it back as an
   * attachment, always regenerated live from current data (mirrors PurchaseOrderController.downloadPdf).
   */
  static downloadPdf = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    try {
      const loaded = await ProformaInvoiceController.loadPdfData(id as string, req);
      if (!loaded) return res.status(404).json({ message: "Proforma invoice not found" });

      const doc = buildProformaInvoicePdf(loaded.pdfData);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${loaded.downloadName}.pdf"`);
      doc.pipe(res);
      doc.end();
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** GET /proforma-invoices/:id/pdf-data - the renderer's input as JSON (images base64-encoded) so the browser can draw the PDF itself. */
  static getPdfData = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    try {
      const loaded = await ProformaInvoiceController.loadPdfData(id as string, req);
      if (!loaded) return res.status(404).json({ message: "Proforma invoice not found" });
      return res.status(200).json({ pdfData: pdfDataWithBase64Images(loaded.pdfData), downloadName: loaded.downloadName });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };
}
