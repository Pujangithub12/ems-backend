-- CreateTable
CREATE TABLE "purchase_order_tracking" (
    "id" SERIAL NOT NULL,
    "purchaseOrderId" INTEGER NOT NULL,
    "amountProcessed" DECIMAL,
    "amountProcessedDate" DATE,
    "vendorReceivedDate" DATE,
    "transitDate" DATE,
    "customsArrivalDate" DATE,
    "customsClearedDate" DATE,
    "goodsReceivedBy" VARCHAR,
    "updatedById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "purchase_order_tracking_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "purchase_order_tracking_purchaseOrderId_key" ON "purchase_order_tracking"("purchaseOrderId");

-- AddForeignKey
ALTER TABLE "purchase_order_tracking" ADD CONSTRAINT "purchase_order_tracking_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "purchase_order"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "purchase_order_tracking" ADD CONSTRAINT "purchase_order_tracking_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
