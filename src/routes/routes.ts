import { Router } from "express";
import { AuthController } from "../controllers/AuthController";
import { OrganizationController } from "../controllers/OrganizationController";
import { UserController } from "../controllers/UserController";
import { InviteController } from "../controllers/InviteController";
import { AnnouncementController } from "../controllers/AnnouncementController";
import { PlantReportTableController } from "../controllers/PlantReportTableController";
import { MaterialController } from "../controllers/MaterialController";
import { MaterialCustomTableController } from "../controllers/MaterialCustomTableController";
import { MaterialFieldController } from "../controllers/MaterialFieldController";
import { redis, isRedisReady } from "../config/redis";
import { cacheResponse } from "../middlewares/responseCache";
import { PurchaseBillController } from "../controllers/PurchaseBillController";
import { SiteActivityController } from "../controllers/SiteActivityController";
import { NotificationController } from "../controllers/NotificationController";
import { ProjectController } from "../controllers/ProjectController";
import { ProjectFileController } from "../controllers/ProjectFileController";
import { PurchaseOrderController } from "../controllers/PurchaseOrderController";
import { FinanceController } from "../controllers/FinanceController";
import { DebtorController } from "../controllers/DebtorController";
import { RequisitionController } from "../controllers/RequisitionController";
import { DebtorClaimController } from "../controllers/DebtorClaimController";
import { ShipmentTrackingController } from "../controllers/ShipmentTrackingController";
import { PoTrackingController } from "../controllers/PoTrackingController";
import { ProformaInvoiceController } from "../controllers/ProformaInvoiceController";
import { ProcurementAccessController } from "../controllers/ProcurementAccessController";
import { QuotationController } from "../controllers/QuotationController";
import { ShipmentController } from "../controllers/ShipmentController";
import { GoodsReceiptController } from "../controllers/GoodsReceiptController";
import { MonthlyPerformanceController } from "../controllers/MonthlyPerformanceController";
import { DailyGenerationController } from "../controllers/DailyGenerationController";
import { InventoryController } from "../controllers/InventoryController";
import { OrganizationFileController } from "../controllers/OrganizationFileController";
import { MyTaskController } from "../controllers/MyTaskController";
import { TaskController } from "../controllers/TaskController";
import { DashboardController } from "../controllers/DashboardController";
import { PortalController } from "../controllers/PortalController";
import { SubTaskController } from "../controllers/SubTaskController";
import { TaskCommentController } from "../controllers/TaskCommentController";
import { LeaveRequestController } from "../controllers/LeaveRequestController";
import { AttendanceController } from "../controllers/AttendanceController";
import { requireAttendanceEdit, requireAttendanceManage, requireAttendanceView } from "../utils/attendanceAccess";
import { SiteVisitRequestController } from "../controllers/SiteVisitRequestController";
import { ExpenseRequestController } from "../controllers/ExpenseRequestController";
import { CalendarEventController } from "../controllers/CalendarEventController";
import { HierarchyController } from "../controllers/HierarchyController";
import { ScheduleController } from "../controllers/ScheduleController";
import { ScheduleService } from "../services/schedule.service";
import { PermissionController } from "../controllers/PermissionController";
import { CatalogItemController } from "../controllers/CatalogItemController";
import { authMiddleware, roleMiddleware, permissionMiddleware, anyPermissionMiddleware, procurementWriteMiddleware } from "../middlewares/auth";
import { loginLimiter, authActionLimiter } from "../middlewares/rateLimit";
import { requireCsrfHeader } from "../middlewares/csrfHeader";
import {
  upload,
  uploadProjectFile,
  uploadOrganizationFile,
  uploadOrganizationSignature,
  uploadOrganizationStamp,
  uploadOrganizationLogo,
  uploadInventoryFile,
  uploadProformaInvoiceFile,
  uploadCustomsFile,
  uploadGoodsReceiptFile,
  uploadSiteActivityPhoto,
} from "../middlewares/upload";
import { UserRole } from "../types/enums";

const router = Router();

const scheduleController = new ScheduleController(new ScheduleService());

// Auth routes
router.post("/register/start", authActionLimiter, AuthController.registerStart);
router.post("/register/verify", authActionLimiter, AuthController.registerVerify);
router.post("/forgot-password/start", authActionLimiter, AuthController.forgotPasswordStart);
router.post("/forgot-password/reset", authActionLimiter, AuthController.forgotPasswordReset);
router.post("/login", loginLimiter, AuthController.login);
router.post("/logout", AuthController.logout);
router.get("/me", authMiddleware, AuthController.getMe);
router.put("/me", authMiddleware, AuthController.updateMe);
router.put("/me/password", authMiddleware, AuthController.changePassword);
router.get("/health", (req, res) => {
  res.status(200).json({ status: "ok", redis: redis ? (isRedisReady() ? "connected" : "unavailable") : "disabled", timestamp: new Date().toISOString() });
});

// Organization routes
router.get("/workspaces", authMiddleware, OrganizationController.getAll);
router.post("/workspaces", authMiddleware, OrganizationController.create);
router.post("/workspaces/switch", authMiddleware, OrganizationController.switch);
router.get(
  "/workspaces/current",
  authMiddleware,
  OrganizationController.getCurrent,
);
router.put("/workspaces/:id", authMiddleware, OrganizationController.update);
router.delete("/workspaces/:id", authMiddleware, OrganizationController.remove);

// Letterhead signature/stamp images (Settings > Organization tab), scoped to the caller's
// current organization — used when generating Purchase Order PDFs.
router.post(
  "/workspace/signature",
  authMiddleware,
  requireCsrfHeader,
  ...uploadOrganizationSignature,
  OrganizationController.uploadSignature,
);
router.delete("/workspace/signature", authMiddleware, OrganizationController.deleteSignature);
router.post(
  "/workspace/stamp",
  authMiddleware,
  requireCsrfHeader,
  ...uploadOrganizationStamp,
  OrganizationController.uploadStamp,
);
router.delete("/workspace/stamp", authMiddleware, OrganizationController.deleteStamp);
router.post(
  "/workspace/logo",
  authMiddleware,
  requireCsrfHeader,
  ...uploadOrganizationLogo,
  OrganizationController.uploadLogo,
);
router.delete("/workspace/logo", authMiddleware, OrganizationController.deleteLogo);

// Cross-organization member access matrix (Settings > Organization tab) — lets a
// caller who belongs to more than one of their own organizations manage which
// of those organizations each employee can access, from one place.
router.get(
  "/workspaces/access-matrix",
  authMiddleware,
  permissionMiddleware("members.manage"),
  OrganizationController.getAccessMatrix,
);
router.put(
  "/workspaces/:id/members/:userId",
  authMiddleware,
  permissionMiddleware("members.manage"),
  OrganizationController.grantMemberAccess,
);
router.delete(
  "/workspaces/:id/members/:userId",
  authMiddleware,
  permissionMiddleware("members.manage"),
  OrganizationController.revokeMemberAccess,
);

// Permission routes — matrix is viewable by anyone, but only a super admin
// can edit it (hardcoded, not itself a toggleable permission).
router.get("/permissions", authMiddleware, cacheResponse("permissions", 300, { perUser: false }), PermissionController.getMatrix);
router.put(
  "/permissions",
  authMiddleware,
  roleMiddleware([UserRole.SUPER_ADMIN]),
  PermissionController.updateMatrix,
);

// User routes - Admin only for inviting and deleting users
router.post(
  "/users/invite",
  authMiddleware,
  permissionMiddleware("members.manage"),
  InviteController.sendInvite,
);
router.get("/users", authMiddleware, cacheResponse("users", 120, { perUser: false }), UserController.getAllUsers);

// Invite accept flow — public, the invitee isn't logged in yet.
router.get("/invites/:token", InviteController.getInvite);
router.post("/invites/:token/accept", InviteController.acceptInvite);
router.delete(
  "/users/:id",
  authMiddleware,
  permissionMiddleware("members.manage"),
  UserController.deleteUser,
);
router.put(
  "/users/:id",
  authMiddleware,
  permissionMiddleware("members.manage"),
  UserController.updateUser,
);
router.put(
  "/users/:id/role-everywhere",
  authMiddleware,
  permissionMiddleware("members.manage"),
  UserController.updateUserRoleEverywhere,
);

// Announcement routes - Admin only for creating and deleting
router.post(
  "/announcements",
  authMiddleware,
  permissionMiddleware("announcements.manage"),
  AnnouncementController.createAnnouncement,
);
router.get("/announcements", authMiddleware, cacheResponse("announcements", 30), AnnouncementController.getHistory);
router.delete(
  "/announcements/:id",
  authMiddleware,
  permissionMiddleware("announcements.manage"),
  AnnouncementController.deleteAnnouncement,
);

// Plant Report page — a project-scoped set of user-defined spreadsheet tabs
// ("tables"). Any org member can read tables/rows and add/edit/delete rows
// (data entry); creating/renaming/deleting a table or its columns is a
// structural schema change, so it's admin-gated.
router.get("/plant-report-tables", authMiddleware, PlantReportTableController.list);
router.get("/plant-report-tables/:id", authMiddleware, PlantReportTableController.getById);
router.post(
  "/plant-report-tables",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  PlantReportTableController.create,
);
router.put(
  "/plant-report-tables/:id",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  PlantReportTableController.update,
);
router.delete(
  "/plant-report-tables/:id",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  PlantReportTableController.remove,
);
router.post(
  "/plant-report-tables/:id/columns",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  PlantReportTableController.createColumn,
);
router.put(
  "/plant-report-columns/:id",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  PlantReportTableController.updateColumn,
);
router.delete(
  "/plant-report-columns/:id",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  PlantReportTableController.removeColumn,
);
router.post("/plant-report-tables/:id/rows", authMiddleware, PlantReportTableController.createRow);
router.put("/plant-report-rows/:id", authMiddleware, PlantReportTableController.updateRow);
router.delete("/plant-report-rows/:id", authMiddleware, PlantReportTableController.removeRow);
router.post("/plant-report-tables/:id/import", authMiddleware, PlantReportTableController.importSheet);
router.get(
  "/plant-report-tables/:id/import-templates",
  authMiddleware,
  PlantReportTableController.listImportTemplates,
);
router.post(
  "/plant-report-tables/:id/import-templates",
  authMiddleware,
  PlantReportTableController.createImportTemplate,
);
router.delete(
  "/plant-report-import-templates/:id",
  authMiddleware,
  PlantReportTableController.removeImportTemplate,
);

// Materials page — a project-scoped material stock/receipt ledger. Reads +
// recording a receive/use transaction are open to any org member (data
// entry); editing the material master list and deleting a transaction
// (correction only) are admin-gated. See MaterialController.
router.get("/materials", authMiddleware, cacheResponse("materials", 60, { perUser: false }), MaterialController.list);
router.post(
  "/materials",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  MaterialController.create,
);
router.put(
  "/materials/:id",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  MaterialController.update,
);
router.delete(
  "/materials/:id",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  MaterialController.remove,
);
router.post("/materials/:id/transactions", authMiddleware, MaterialController.addTransaction);
router.delete(
  "/materials/transactions/:id",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  MaterialController.deleteTransaction,
);

// Materials page — optional custom spreadsheet tabs, identical mechanic to
// Plant Report's tables (see above): any org member can read/add/edit/delete
// rows (data entry); creating/renaming/deleting a tab or its columns is
// admin-gated.
router.get("/material-custom-tables", authMiddleware, MaterialCustomTableController.list);
router.get("/material-custom-tables/:id", authMiddleware, MaterialCustomTableController.getById);
router.post(
  "/material-custom-tables",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  MaterialCustomTableController.create,
);
router.put(
  "/material-custom-tables/:id",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  MaterialCustomTableController.update,
);
router.delete(
  "/material-custom-tables/:id",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  MaterialCustomTableController.remove,
);
router.post(
  "/material-custom-tables/:id/columns",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  MaterialCustomTableController.createColumn,
);
router.put(
  "/material-custom-columns/:id",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  MaterialCustomTableController.updateColumn,
);
router.delete(
  "/material-custom-columns/:id",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  MaterialCustomTableController.removeColumn,
);
router.post("/material-custom-tables/:id/rows", authMiddleware, MaterialCustomTableController.createRow);
router.put("/material-custom-rows/:id", authMiddleware, MaterialCustomTableController.updateRow);
router.delete("/material-custom-rows/:id", authMiddleware, MaterialCustomTableController.removeRow);
router.post("/material-custom-tables/:id/import", authMiddleware, MaterialCustomTableController.importSheet);

// Materials page — custom field definitions shown as extra columns on the
// Material Stock table (distinct from the custom tabs above, which live on
// the Material master row itself). Reads are open to any org member;
// defining/renaming/deleting a field is a structural change, admin-gated.
router.get("/material-fields", authMiddleware, MaterialFieldController.list);
router.post(
  "/material-fields",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  MaterialFieldController.create,
);
router.put(
  "/material-fields/:id",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  MaterialFieldController.update,
);
router.delete(
  "/material-fields/:id",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  MaterialFieldController.remove,
);

// Purchase page — a purchase-bill ledger. Any org member can read and record
// bills (data entry, including Excel import) and edit them; deleting a bill is
// admin-gated. See PurchaseBillController.
router.get("/purchase-bills", authMiddleware, cacheResponse("purchaseBills", 60, { perUser: false }), PurchaseBillController.list);
router.post("/purchase-bills", authMiddleware, PurchaseBillController.create);
router.post("/purchase-bills/import", authMiddleware, PurchaseBillController.importBills);
router.put("/purchase-bills/:id", authMiddleware, PurchaseBillController.update);
router.post("/purchase-bills/bulk-delete", authMiddleware, roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]), PurchaseBillController.bulkRemove);
router.delete("/purchase-bills/:id", authMiddleware, roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]), PurchaseBillController.remove);

// Site Activities page — one fixed-shape daily report per (project, date):
// work activities, equipment, manpower, photos. Any org member can read and
// save (data entry, same level as filling in a paper DPR); only admins can
// delete a whole report.
router.get("/site-activity-options", authMiddleware, SiteActivityController.listOptions);
router.post("/site-activity-options", authMiddleware, SiteActivityController.createOption);
router.get("/site-activity-reports", authMiddleware, SiteActivityController.getByDate);
router.get("/site-activity-reports/range", authMiddleware, SiteActivityController.getRange);
router.post("/site-activity-reports", authMiddleware, SiteActivityController.save);
router.delete(
  "/site-activity-reports/:id",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  SiteActivityController.remove,
);
router.post("/site-activity-reports/:reportId/photos", authMiddleware, ...uploadSiteActivityPhoto, SiteActivityController.uploadPhoto);
router.delete("/site-activity-photos/:id", authMiddleware, SiteActivityController.removePhoto);

// Notification routes — every authenticated user reads/manages only their own.
router.get("/notifications", authMiddleware, NotificationController.list);
router.get(
  "/notifications/unread-count",
  authMiddleware,
  NotificationController.unreadCount,
);
router.patch(
  "/notifications/:id/read",
  authMiddleware,
  NotificationController.markRead,
);
router.patch(
  "/notifications/read-all",
  authMiddleware,
  NotificationController.markAllRead,
);

// Project routes
router.post(
  "/projects",
  authMiddleware,
  permissionMiddleware("projects.manage"),
  ProjectController.createProject,
);
router.get("/projects", authMiddleware, cacheResponse("projects", 60), ProjectController.getAllProjects);
router.get("/projects/:id", authMiddleware, ProjectController.getProjectById);
router.put(
  "/projects/:id",
  authMiddleware,
  permissionMiddleware("projects.manage"),
  ProjectController.updateProject,
);
router.delete(
  "/projects/:id",
  authMiddleware,
  permissionMiddleware("projects.manage"),
  ProjectController.deleteProject,
);

// Project task routes
router.post(
  "/projects/:projectId/tasks",
  authMiddleware,
  permissionMiddleware("projects.manage"),
  ProjectController.addProjectTask,
);
router.put(
  "/projects/tasks/:taskId",
  authMiddleware,
  permissionMiddleware("projects.manage"),
  ProjectController.updateProjectTask,
);
router.delete(
  "/projects/tasks/:taskId",
  authMiddleware,
  permissionMiddleware("projects.manage"),
  ProjectController.deleteProjectTask,
);
router.get(
  "/projects/:projectId/tasks",
  authMiddleware,
  TaskController.getTasksByProject,
);

// Project heading routes
router.post(
  "/projects/:projectId/headings",
  authMiddleware,
  permissionMiddleware("projects.manage"),
  ProjectController.addProjectHeading,
);

// Project file routes (Documents tab)
router.get(
  "/projects/:projectId/files",
  authMiddleware,
  ProjectFileController.getProjectFiles,
);
// Folder/file create, rename, delete are no longer gated here by the blanket
// "projects.documents" permission — per-node FileAccess grants now decide
// write access (see ProjectFileController), since a role that lacks
// projects.documents can still have been handed explicit write access to one
// folder. Root-level creation (no parentId to check a grant against) re-checks
// projects.documents inline in the controller instead.
router.post(
  "/projects/:projectId/folders",
  authMiddleware,
  ProjectFileController.addProjectFolder,
);
router.post(
  "/projects/:projectId/files",
  authMiddleware,
  requireCsrfHeader,
  ...uploadProjectFile,
  ProjectFileController.addProjectFile,
);
router.get(
  "/projects/files/:fileId/download",
  authMiddleware,
  ProjectFileController.downloadProjectFile,
);
router.get(
  "/projects/files/:fileId/view",
  authMiddleware,
  ProjectFileController.viewProjectFile,
);
// Issues a short-lived signed Supabase Storage URL for this file — used by
// the Office-document preview flow (Microsoft's Office Online viewer fetches
// that URL directly, so it needs no session cookie / no separate public route).
router.get(
  "/projects/files/:fileId/view-token",
  authMiddleware,
  ProjectFileController.getFileViewToken,
);
router.put(
  "/projects/files/:fileId",
  authMiddleware,
  ProjectFileController.renameProjectFile,
);
router.delete(
  "/projects/files/:fileId",
  authMiddleware,
  ProjectFileController.deleteProjectFile,
);
// File/folder access management — who can read/write a given node. Deliberately
// admin/super_admin only (not gated by the broader "projects.documents"
// permission finance can also hold), since granting access is a narrower
// capability than just using Documents.
router.get(
  "/projects/files/:fileId/access",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  ProjectFileController.getFileAccess,
);
router.put(
  "/projects/files/:fileId/access",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
  ProjectFileController.setFileAccess,
);

// Procurement pipeline v2 (Purchase Order -> Proforma Invoice ->
// Shipment/Insurance/Customs -> Cost Sheet -> Goods Receipt -> Inventory).
// Replaces the old flat "Procurement" routes below — ProcurementController's underlying data
// (procurement_item/procurement_attachment/procurement_status_history) is intentionally kept
// in the DB for historical integrity but is no longer routed to.
// View endpoints are open to any organization member with project access; creating a Purchase
// Order is hard-restricted to admin/finance/super_admin (roleMiddleware, not the dynamic
// "projects.procurement" permission matrix — this list is deliberately not super-admin-editable).
// The Purchase Orders/Proforma Invoices/Vendors/Items *pages* are additionally hidden from
// everyone else in the frontend (nav + route guard); the underlying read APIs stay open like
// every other view endpoint here.

// Purchase Orders + Cost Sheet
router.get("/workspace/purchase-orders/permissions", authMiddleware, PurchaseOrderController.getPurchaseOrderPermissions);
router.get("/workspace/purchase-orders", authMiddleware, cacheResponse("procurement", 30), PurchaseOrderController.getOrganizationPurchaseOrders);
router.get("/projects/:projectId/purchase-orders", authMiddleware, cacheResponse("procurement", 30), PurchaseOrderController.getPurchaseOrders);
router.post(
  "/projects/:projectId/purchase-orders",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.FINANCE, UserRole.SUPER_ADMIN]),
  PurchaseOrderController.createPurchaseOrder,
);
// Project-less variant for the org-wide Purchase Orders page's "New Purchase Order" form —
// a PO can be created without picking a project at all.
router.post(
  "/purchase-orders",
  authMiddleware,
  roleMiddleware([UserRole.ADMIN, UserRole.FINANCE, UserRole.SUPER_ADMIN]),
  PurchaseOrderController.createPurchaseOrder,
);
router.get("/procurement-access/purchase-orders", authMiddleware, ProcurementAccessController.get("purchaseOrder"));
router.put("/procurement-access/purchase-orders", authMiddleware, ProcurementAccessController.save("purchaseOrder"));
router.get("/procurement-access/proforma-invoices", authMiddleware, ProcurementAccessController.get("proformaInvoice"));
router.put("/procurement-access/proforma-invoices", authMiddleware, ProcurementAccessController.save("proformaInvoice"));
router.get("/procurement-access/quotations", authMiddleware, ProcurementAccessController.get("quotation"));
router.put("/procurement-access/quotations", authMiddleware, ProcurementAccessController.save("quotation"));
router.get("/procurement-access/requisitions", authMiddleware, ProcurementAccessController.get("requisition"));
router.put("/procurement-access/requisitions", authMiddleware, ProcurementAccessController.save("requisition"));
router.get("/procurement-access/po-tracking", authMiddleware, ProcurementAccessController.get("poTracking"));
router.put("/procurement-access/po-tracking", authMiddleware, ProcurementAccessController.save("poTracking"));
router.get("/purchase-orders/:id/detail", authMiddleware, cacheResponse("procurement", 30), PurchaseOrderController.getPurchaseOrderDetail);
router.put(
  "/purchase-orders/:id",
  authMiddleware,
  PurchaseOrderController.updatePurchaseOrder,
);
router.delete("/purchase-orders/:id", authMiddleware, PurchaseOrderController.deletePurchaseOrder);
router.post(
  "/purchase-orders/:id/items",
  authMiddleware,
  PurchaseOrderController.addPurchaseOrderItem,
);
router.put(
  "/purchase-orders/:id/items/:itemId",
  authMiddleware,
  PurchaseOrderController.editPurchaseOrderItem,
);
router.delete(
  "/purchase-orders/:id/items/:itemId",
  authMiddleware,
  PurchaseOrderController.deletePurchaseOrderItem,
);
router.post(
  "/purchase-orders/:id/payments",
  authMiddleware,
  PurchaseOrderController.addPurchaseOrderPayment,
);
router.delete(
  "/purchase-orders/:id/payments/:paymentId",
  authMiddleware,
  PurchaseOrderController.deletePurchaseOrderPayment,
);
router.get("/purchase-orders/:id/cost-sheet", authMiddleware, cacheResponse("procurement", 30), PurchaseOrderController.getCostSheet);
router.get("/purchase-orders/:id/pdf", authMiddleware, PurchaseOrderController.downloadPdf);
router.get("/purchase-orders/:id/pdf-data", authMiddleware, PurchaseOrderController.getPdfData);

// Requisitions — saved Purchase Requisition Forms + their History list; role-gated inline.
router.get("/workspace/requisitions", authMiddleware, RequisitionController.list);
router.post("/workspace/requisitions", authMiddleware, RequisitionController.create);
router.put("/workspace/requisitions/:id", authMiddleware, RequisitionController.update);
router.patch("/workspace/requisitions/:id/status", authMiddleware, RequisitionController.setStatus);
router.delete("/workspace/requisitions/:id", authMiddleware, RequisitionController.remove);

// Debtors — receivables (money customers owe us); role-gated inline in DebtorController.
router.get("/workspace/debtors", authMiddleware, DebtorController.getDebtors);
router.post("/workspace/debtors", authMiddleware, DebtorController.createDebtor);
router.get("/workspace/debtors/:id", authMiddleware, DebtorClaimController.getDebtorDetail);
router.post("/workspace/debtors/:id/claims", authMiddleware, DebtorClaimController.createClaim);
router.put("/workspace/debtors/:id/claims/:claimId", authMiddleware, DebtorClaimController.updateClaim);
router.delete("/workspace/debtors/:id/claims/:claimId", authMiddleware, DebtorClaimController.deleteClaim);
router.put("/workspace/debtors/:id", authMiddleware, DebtorController.updateDebtor);
router.delete("/workspace/debtors/:id", authMiddleware, DebtorController.deleteDebtor);
router.post("/workspace/debtors/:id/payments", authMiddleware, DebtorController.addPayment);
router.delete("/workspace/debtors/:id/payments/:paymentId", authMiddleware, DebtorController.deletePayment);

// Finance — payment ledger layered on top of the Cost Sheet above (role-gated inline in
// FinanceController, not via permissionMiddleware, since it must include finance).
router.get("/workspace/finance/purchase-orders", authMiddleware, cacheResponse("procurement", 30), FinanceController.getFinanceOverview);
// Exchange rates are already memoized in-process for the calendar day (see utils/exchangeRates.ts)
// — a Redis layer on top wouldn't save anything further.
router.get("/workspace/finance/exchange-rates", authMiddleware, FinanceController.getExchangeRates);
router.get("/workspace/finance/vendors/:vendorId", authMiddleware, cacheResponse("procurement", 30), FinanceController.getVendorFinanceSummary);
router.get("/workspace/finance/items", authMiddleware, cacheResponse("procurement", 30), FinanceController.getItemCostReport);
router.post("/workspace/finance/manual-records", authMiddleware, FinanceController.createManualRecord);
router.put("/workspace/finance/manual-records/:id", authMiddleware, FinanceController.updateManualRecord);
router.delete("/workspace/finance/manual-records/:id", authMiddleware, FinanceController.deleteManualRecord);
router.post("/workspace/finance/manual-records/:id/payments", authMiddleware, FinanceController.addManualRecordPayment);
router.delete("/workspace/finance/manual-records/:id/payments/:paymentId", authMiddleware, FinanceController.deleteManualRecordPayment);
router.get("/workspace/finance/purchase-orders/:id/cost-breakdown", authMiddleware, cacheResponse("procurement", 30), FinanceController.getPurchaseOrderCostBreakdown);
router.get("/workspace/finance/manual-records/:id/cost-breakdown", authMiddleware, cacheResponse("procurement", 30), FinanceController.getManualRecordCostBreakdown);
router.get("/workspace/finance/purchase-orders/:id/cost-breakdown/pdf", authMiddleware, FinanceController.exportPurchaseOrderCostBreakdownPdf);
router.get("/workspace/finance/manual-records/:id/cost-breakdown/pdf", authMiddleware, FinanceController.exportManualRecordCostBreakdownPdf);
router.put("/workspace/finance/purchase-orders/:poId/items/:itemId", authMiddleware, FinanceController.updatePurchaseOrderItemBreakdownRow);
router.put("/workspace/finance/manual-records/:id/breakdown", authMiddleware, FinanceController.updateManualRecordBreakdownRow);
router.post("/workspace/finance/manual-records/:id/lines", authMiddleware, FinanceController.addManualRecordLine);
router.put("/workspace/finance/manual-records/:id/lines/:lineId", authMiddleware, FinanceController.updateManualRecordLine);
router.delete("/workspace/finance/manual-records/:id/lines/:lineId", authMiddleware, FinanceController.deleteManualRecordLine);

// Shipment Tracking — Finance page's second tab, a freeform logistics log (org-wide,
// admin/super_admin/finance; gated inline in the controller, same as the rest of Finance).
// Track PO — one row per purchase order (payment -> vendor -> transit -> customs -> received).
router.get("/workspace/po-tracking", authMiddleware, cacheResponse("procurement", 30), PoTrackingController.list);
router.put("/purchase-orders/:id/tracking", authMiddleware, PoTrackingController.save);
router.delete("/purchase-orders/:id/tracking", authMiddleware, PoTrackingController.removePoRow);
router.post("/purchase-orders/:id/tracking/restore", authMiddleware, PoTrackingController.restorePoRow);
router.post("/workspace/po-tracking", authMiddleware, PoTrackingController.create);
router.put("/workspace/po-tracking/:entryId", authMiddleware, PoTrackingController.updateEntry);
router.delete("/workspace/po-tracking/:entryId", authMiddleware, PoTrackingController.removeEntry);
router.get("/workspace/shipment-tracking", authMiddleware, cacheResponse("procurement", 30, { perUser: false }), ShipmentTrackingController.list);
router.get("/workspace/shipment-tracking/pdf", authMiddleware, ShipmentTrackingController.exportPdf);
router.post("/workspace/shipment-tracking", authMiddleware, ShipmentTrackingController.create);
router.put("/workspace/shipment-tracking/:id", authMiddleware, ShipmentTrackingController.update);
router.delete("/workspace/shipment-tracking/:id", authMiddleware, ShipmentTrackingController.remove);

// Proforma Invoices
router.get("/workspace/proforma-invoices", authMiddleware, cacheResponse("procurement", 30), ProformaInvoiceController.getAllProformaInvoices);
router.post(
  "/purchase-orders/:id/proforma-invoices",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  ProformaInvoiceController.addProformaInvoice,
);
router.post(
  "/workspace/proforma-invoices",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  ProformaInvoiceController.addStandaloneProformaInvoice,
);
router.put(
  "/proforma-invoices/:id",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  ProformaInvoiceController.updateProformaInvoice,
);
router.delete("/proforma-invoices/:id", authMiddleware, ProformaInvoiceController.deleteProformaInvoice);
router.put(
  "/proforma-invoices/:id/status",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  ProformaInvoiceController.changeStatus,
);
router.post(
  "/proforma-invoices/:itemId/attachment",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  requireCsrfHeader,
  ...uploadProformaInvoiceFile,
  ProformaInvoiceController.addAttachment,
);
router.get("/proforma-invoices/:id/pdf", authMiddleware, ProformaInvoiceController.downloadPdf);
router.get("/proforma-invoices/:id/pdf-data", authMiddleware, ProformaInvoiceController.getPdfData);

// Quotations
router.get("/workspace/quotations", authMiddleware, cacheResponse("procurement", 30), QuotationController.getAllQuotations);
router.post(
  "/workspace/quotations",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  QuotationController.addQuotation,
);
router.put(
  "/quotations/:id",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  QuotationController.updateQuotation,
);
router.delete("/quotations/:id", authMiddleware, QuotationController.deleteQuotation);
router.get("/quotations/:id/pdf", authMiddleware, QuotationController.downloadPdf);
router.get("/quotations/:id/pdf-data", authMiddleware, QuotationController.getPdfData);

// Shipment (Local + International) + Insurance + Customs
router.post(
  "/purchase-orders/:id/shipment",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  ShipmentController.addShipment,
);
router.put(
  "/shipments/:id",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  ShipmentController.updateShipment,
);
router.post(
  "/shipments/:id/insurance",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  ShipmentController.addInsurance,
);
router.put(
  "/insurance/:id",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  ShipmentController.updateInsurance,
);
router.put(
  "/shipments/:id/letter-of-credit",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  ShipmentController.saveLetterOfCredit,
);
router.post(
  "/shipments/:id/customs",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  ShipmentController.addCustoms,
);
router.put(
  "/customs/:id",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  ShipmentController.updateCustoms,
);
router.post(
  "/customs/:itemId/documents",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  requireCsrfHeader,
  ...uploadCustomsFile,
  ShipmentController.addCustomsDocument,
);
router.delete(
  "/customs/:itemId/documents/:documentId",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  ShipmentController.deleteCustomsDocument,
);

// Goods Receipt (GRN) — accepting/partially-accepting is the only action in this whole
// pipeline that increments real Inventory stock (see GoodsReceiptController.updateStatus).
router.get(
  "/workspace/goods-receipts",
  authMiddleware,
  cacheResponse("procurement", 30, { perUser: false }),
  GoodsReceiptController.getOrganizationGoodsReceipts,
);
router.post(
  "/purchase-orders/:id/goods-receipts",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  GoodsReceiptController.addGoodsReceipt,
);
router.put(
  "/goods-receipts/:id/status",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  GoodsReceiptController.updateStatus,
);
router.post(
  "/goods-receipts/:itemId/photos",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  requireCsrfHeader,
  ...uploadGoodsReceiptFile,
  GoodsReceiptController.addPhoto,
);
router.delete(
  "/goods-receipts/:itemId/photos/:photoId",
  authMiddleware,
  procurementWriteMiddleware(["projects.procurement"]),
  GoodsReceiptController.deletePhoto,
);
router.get("/goods-receipts/:id/pdf", authMiddleware, GoodsReceiptController.downloadPdf);

// Project energy performance routes (Energy Performance tab) — view is open to
// any organization member with project access; upsert is admin-gated.
router.get(
  "/projects/:projectId/performance",
  authMiddleware,
  MonthlyPerformanceController.getMonthlyPerformance,
);
router.put(
  "/projects/:projectId/performance",
  authMiddleware,
  permissionMiddleware("projects.performance"),
  MonthlyPerformanceController.upsertMonthlyPerformance,
);
router.get(
  "/projects/:projectId/performance/daily",
  authMiddleware,
  DailyGenerationController.getDaily,
);
router.put(
  "/projects/:projectId/performance/daily",
  authMiddleware,
  permissionMiddleware("projects.performance"),
  DailyGenerationController.upsertDaily,
);
router.delete(
  "/projects/:projectId/performance/daily",
  authMiddleware,
  permissionMiddleware("projects.performance"),
  DailyGenerationController.deleteDaily,
);
router.post(
  "/projects/:projectId/performance/summary",
  authMiddleware,
  DailyGenerationController.getSummary,
);

// Project inventory routes (Inventory tab) — view is open to any organization
// member with project access; add/edit/delete are admin-gated.
router.get(
  "/workspace/inventory",
  authMiddleware,
  InventoryController.getOrganizationInventory,
);
router.get(
  "/projects/:projectId/inventory",
  authMiddleware,
  InventoryController.getInventoryItems,
);
router.post(
  "/projects/:projectId/inventory",
  authMiddleware,
  permissionMiddleware("projects.inventory"),
  InventoryController.addInventoryItem,
);
router.put(
  "/projects/inventory/:itemId",
  authMiddleware,
  permissionMiddleware("projects.inventory"),
  InventoryController.updateInventoryItem,
);
router.delete(
  "/projects/inventory/:itemId",
  authMiddleware,
  permissionMiddleware("projects.inventory"),
  InventoryController.deleteInventoryItem,
);
router.get(
  "/projects/inventory/:itemId/detail",
  authMiddleware,
  InventoryController.getInventoryItemDetail,
);
router.post(
  "/projects/inventory/:itemId/adjust",
  authMiddleware,
  permissionMiddleware("projects.inventory"),
  InventoryController.adjustStock,
);
router.post(
  "/projects/inventory/:itemId/transfers",
  authMiddleware,
  permissionMiddleware("projects.inventory"),
  InventoryController.createTransfer,
);
router.put(
  "/projects/inventory/:itemId/transfers/:transferId",
  authMiddleware,
  permissionMiddleware("projects.inventory"),
  InventoryController.updateTransferStatus,
);
router.post(
  "/projects/inventory/:itemId/batches",
  authMiddleware,
  permissionMiddleware("projects.inventory"),
  InventoryController.addBatch,
);
router.delete(
  "/projects/inventory/:itemId/batches/:batchId",
  authMiddleware,
  permissionMiddleware("projects.inventory"),
  InventoryController.deleteBatch,
);
router.post(
  "/projects/inventory/:itemId/serials",
  authMiddleware,
  permissionMiddleware("projects.inventory"),
  InventoryController.addSerial,
);
router.delete(
  "/projects/inventory/:itemId/serials/:serialId",
  authMiddleware,
  permissionMiddleware("projects.inventory"),
  InventoryController.deleteSerial,
);
router.post(
  "/projects/inventory/:itemId/attachments",
  authMiddleware,
  permissionMiddleware("projects.inventory"),
  requireCsrfHeader,
  ...uploadInventoryFile,
  InventoryController.addAttachment,
);
router.delete(
  "/projects/inventory/:itemId/attachments/:attachmentId",
  authMiddleware,
  permissionMiddleware("projects.inventory"),
  InventoryController.deleteAttachment,
);
router.get(
  "/workspace/inventory/transfers",
  authMiddleware,
  InventoryController.getOrganizationPendingTransfers,
);
router.get(
  "/workspace/inventory/transactions",
  authMiddleware,
  InventoryController.getOrganizationInventoryTransactions,
);
router.get(
  "/workspace/warehouses",
  authMiddleware,
  InventoryController.getOrganizationWarehouses,
);
router.post(
  "/workspace/warehouses",
  authMiddleware,
  permissionMiddleware("projects.inventory"),
  InventoryController.createWarehouse,
);
router.delete(
  "/workspace/warehouses/:warehouseId",
  authMiddleware,
  permissionMiddleware("projects.inventory"),
  InventoryController.deleteWarehouse,
);
router.get(
  "/workspace/vendors",
  authMiddleware,
  cacheResponse("procurement", 30, { perUser: false }),
  InventoryController.getOrganizationVendors,
);
router.post(
  "/workspace/vendors",
  authMiddleware,
  procurementWriteMiddleware(["projects.inventory"]),
  InventoryController.createVendor,
);
router.put(
  "/workspace/vendors/:vendorId",
  authMiddleware,
  procurementWriteMiddleware(["projects.inventory"]),
  InventoryController.updateVendor,
);
router.delete(
  "/workspace/vendors/:vendorId",
  authMiddleware,
  permissionMiddleware("projects.inventory"),
  InventoryController.deleteVendor,
);

// Shared item catalog (name + code) — keeps item naming consistent between
// the Inventory and Procurement "Add item" forms.
router.get("/workspace/items", authMiddleware, cacheResponse("catalogItems", 300, { perUser: false }), CatalogItemController.getOrganizationItems);
router.post(
  "/workspace/items",
  authMiddleware,
  procurementWriteMiddleware(["projects.inventory", "projects.procurement"]),
  CatalogItemController.createItem,
);
router.put(
  "/workspace/items/:itemId",
  authMiddleware,
  procurementWriteMiddleware(["projects.inventory", "projects.procurement"]),
  CatalogItemController.updateItem,
);
router.delete(
  "/workspace/items/:itemId",
  authMiddleware,
  anyPermissionMiddleware(["projects.inventory", "projects.procurement"]),
  CatalogItemController.deleteItem,
);


// Organization-level document routes (sidebar Documents page). Rename/download/delete
// reuse the same /projects/files/:fileId endpoints above — they resolve ownership
// via whichever of project/organization is set on the row.
router.get(
  "/workspace/files",
  authMiddleware,
  OrganizationFileController.getOrganizationFiles,
);
router.post(
  "/workspace/folders",
  authMiddleware,
  OrganizationFileController.addOrganizationFolder,
);
router.post(
  "/workspace/files",
  authMiddleware,
  requireCsrfHeader,
  ...uploadOrganizationFile,
  OrganizationFileController.addOrganizationFile,
);

// Personal task routes
router.post("/mytasks", authMiddleware, MyTaskController.createMyTask);
router.get("/mytasks", authMiddleware, MyTaskController.getMyTasks);
router.put("/mytasks/:id", authMiddleware, MyTaskController.updateMyTask);
router.delete("/mytasks/:id", authMiddleware, MyTaskController.deleteMyTask);

// Task routes
router.post(
  "/tasks",
  authMiddleware,
  // roleMiddleware([UserRole.ADMIN]),
  requireCsrfHeader,
  ...upload,
  TaskController.createTask,
);
router.get("/tasks", authMiddleware, cacheResponse("tasks", 30), TaskController.getAllTasks);
router.get("/tasks/:id", authMiddleware, TaskController.getTaskById);
router.get("/dashboard", authMiddleware, cacheResponse("dashboard", 30), DashboardController.getDashboard);
// Cross-organization summary shown as the dashboard of the default ("portal") organization. Not cached: it reads many organizations.
router.get("/portal/summary", authMiddleware, PortalController.getSummary);
router.get("/portal/operations", authMiddleware, PortalController.getOperations);
router.put(
  "/tasks/:id/progress",
  authMiddleware,
  TaskController.updateTaskProgress,
);
router.put(
  "/tasks/:id",
  authMiddleware,
  permissionMiddleware("tasks.edit"),
  requireCsrfHeader,
  ...upload,
  TaskController.updateTask,
);
router.put(
  "/tasks/:id/status",
  authMiddleware,
  TaskController.updateTaskStatus,
);
router.delete(
  "/tasks/:id",
  authMiddleware,
  permissionMiddleware("tasks.delete"),
  TaskController.deleteTask,
);

// Subtask routes
router.get(
  "/tasks/:taskId/subtasks",
  authMiddleware,
  SubTaskController.getSubTasks,
);
router.post(
  "/tasks/:taskId/subtasks",
  authMiddleware,
  // roleMiddleware([UserRole.ADMIN]),
  SubTaskController.addSubTask,
);
router.put(
  "/tasks/:taskId/subtasks/:subtaskId",
  authMiddleware,
  // roleMiddleware([UserRole.ADMIN]),
  SubTaskController.updateSubTask,
);
router.delete(
  "/tasks/:taskId/subtasks/:subtaskId",
  authMiddleware,
  SubTaskController.deleteSubTask,
);

// Comment routes
router.post(
  "/tasks/:taskId/comments",
  authMiddleware,
  TaskCommentController.addComment,
);
router.get(
  "/tasks/:taskId/comments",
  authMiddleware,
  TaskCommentController.getTaskComments,
);
router.post(
  "/tasks/:taskId/feedback",
  authMiddleware,
  TaskCommentController.addStandaloneFeedback,
);
router.put(
  "/tasks/:taskId/comments/:commentId/feedback",
  authMiddleware,
  TaskCommentController.addFeedback,
);

// Subtask comment routes
router.post(
  "/tasks/:taskId/subtasks/:subtaskId/comments",
  authMiddleware,
  TaskCommentController.addSubTaskComment,
);
router.get(
  "/tasks/:taskId/subtasks/:subtaskId/comments",
  authMiddleware,
  TaskCommentController.getSubTaskComments,
);
router.put(
  "/tasks/:taskId/subtasks/:subtaskId/comments/:commentId/feedback",
  authMiddleware,
  TaskCommentController.addSubTaskFeedback,
);

// Attendance — viewing (admins and anyone assigned), editing (super admins and the people they assign), and the access list
// itself (super admin only). The leave-request routes further down are separate.
router.get("/attendance/permissions", authMiddleware, AttendanceController.getPermissions);
router.get("/attendance/access", authMiddleware, requireAttendanceManage, AttendanceController.getAccess);
router.put("/attendance/access", authMiddleware, requireAttendanceManage, AttendanceController.saveAccess);
router.get("/attendance", authMiddleware, requireAttendanceView, AttendanceController.getDay);
router.get("/attendance/summary", authMiddleware, requireAttendanceView, AttendanceController.getSummary);
router.get("/attendance/sharing", authMiddleware, requireAttendanceView, AttendanceController.getSharing);
router.put("/attendance", authMiddleware, requireAttendanceEdit, AttendanceController.saveDay);
router.post("/attendance/sharing", authMiddleware, requireAttendanceEdit, AttendanceController.addSharing);
router.delete("/attendance/sharing/:organizationId", authMiddleware, requireAttendanceEdit, AttendanceController.removeSharing);
router.post("/attendance/employees", authMiddleware, requireAttendanceEdit, AttendanceController.createEmployee);
router.put("/attendance/employees/:id", authMiddleware, requireAttendanceEdit, AttendanceController.updateEmployee);
router.delete("/attendance/employees/:id", authMiddleware, requireAttendanceEdit, AttendanceController.deleteEmployee);

// Leave request routes
router.post(
  "/leaverequest",
  authMiddleware,
  LeaveRequestController.createLeaveRequest,
);

router.get(
  "/leaverequest",
  authMiddleware,
  cacheResponse("leaveRequests", 30),
  LeaveRequestController.getAllLeaveRequests,
);

router.get(
  "/leaverequest/:id",
  authMiddleware,
  LeaveRequestController.getLeaveRequestById,
);

router.put(
  "/leaverequest/:id/status",
  authMiddleware,
  permissionMiddleware("leave.manage"),
  LeaveRequestController.updateStatus,
);

router.put(
  "/leaverequest/:id",
  authMiddleware,
  LeaveRequestController.updateLeaveRequest,
);

router.delete(
  "/leaverequest/:id",
  authMiddleware,
  permissionMiddleware("leave.manage"),
  LeaveRequestController.deleteLeaveRequest,
);

// Site visit request routes
router.post(
  "/sitevisit",
  authMiddleware,
  SiteVisitRequestController.createSiteVisitRequest,
);

router.get(
  "/sitevisit",
  authMiddleware,
  cacheResponse("siteVisitRequests", 30),
  SiteVisitRequestController.getAllSiteVisitRequests,
);

router.get(
  "/sitevisit/:id",
  authMiddleware,
  SiteVisitRequestController.getSiteVisitRequestById,
);

router.put(
  "/sitevisit/:id/status",
  authMiddleware,
  permissionMiddleware("sitevisit.manage"),
  SiteVisitRequestController.updateStatus,
);

router.put(
  "/sitevisit/:id",
  authMiddleware,
  SiteVisitRequestController.updateSiteVisitRequest,
);

router.delete(
  "/sitevisit/:id",
  authMiddleware,
  permissionMiddleware("sitevisit.manage"),
  SiteVisitRequestController.deleteSiteVisitRequest,
);

// Expense request routes
router.post(
  "/expense",
  authMiddleware,
  ExpenseRequestController.createExpenseRequest,
);

router.get(
  "/expense",
  authMiddleware,
  cacheResponse("expenseRequests", 30),
  ExpenseRequestController.getAllExpenseRequests,
);

router.get(
  "/expense/:id",
  authMiddleware,
  ExpenseRequestController.getExpenseRequestById,
);

router.put(
  "/expense/:id/status",
  authMiddleware,
  permissionMiddleware("expense.manage"),
  ExpenseRequestController.updateStatus,
);

router.put(
  "/expense/:id",
  authMiddleware,
  ExpenseRequestController.updateExpenseRequest,
);

router.delete(
  "/expense/:id",
  authMiddleware,
  permissionMiddleware("expense.manage"),
  ExpenseRequestController.deleteExpenseRequest,
);

// Calendar Event routes
router.get("/events", authMiddleware, CalendarEventController.getAllEvents);
router.post(
  "/events",
  authMiddleware,
  permissionMiddleware("calendar.manage"),
  CalendarEventController.createEvent,
);
router.post(
  "/events/copy",
  authMiddleware,
  permissionMiddleware("calendar.manage"),
  CalendarEventController.copyEvents,
);
router.delete(
  "/events/:id",
  authMiddleware,
  permissionMiddleware("calendar.manage"),
  CalendarEventController.deleteEvent,
);

// Hierarchy routes
router.get("/hierarchy", authMiddleware, cacheResponse("hierarchy", 30), HierarchyController.getHierarchy);
router.put(
  "/hierarchy",
  authMiddleware,
  permissionMiddleware("hierarchy.manage"),
  HierarchyController.saveHierarchy,
);

// Project schedule (Gantt) routes — full replace on save
router.get(
  "/projects/:projectId/schedule",
  authMiddleware,
  scheduleController.getSchedule,
);
router.put(
  "/projects/:projectId/schedule",
  authMiddleware,
  permissionMiddleware("projects.schedule"),
  scheduleController.saveSchedule,
);

// Date conversion is now handled on the frontend; server routes removed.

export default router;
