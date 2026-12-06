-- AlterTable
ALTER TABLE "purchase_order_tracking" ADD COLUMN     "createdById" INTEGER,
ADD COLUMN     "organizationId" INTEGER,
ADD COLUMN     "piNumber" VARCHAR,
ADD COLUMN     "poNumber" VARCHAR,
ADD COLUMN     "projectName" VARCHAR,
ADD COLUMN     "vendorName" VARCHAR,
ALTER COLUMN "purchaseOrderId" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "purchase_order_tracking_organizationId_idx" ON "purchase_order_tracking"("organizationId");

-- AddForeignKey
ALTER TABLE "purchase_order_tracking" ADD CONSTRAINT "purchase_order_tracking_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "purchase_order_tracking" ADD CONSTRAINT "purchase_order_tracking_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
