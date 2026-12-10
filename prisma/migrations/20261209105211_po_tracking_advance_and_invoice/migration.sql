-- AlterTable
ALTER TABLE "purchase_order_tracking" ADD COLUMN     "advancePaymentNpr" DECIMAL,
ADD COLUMN     "commercialInvoiceAmount" DECIMAL,
ADD COLUMN     "commercialInvoiceNo" VARCHAR;
