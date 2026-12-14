-- AlterTable
ALTER TABLE "schedule_task" ADD COLUMN     "baselineEnd" DATE,
ADD COLUMN     "baselineStart" DATE,
ADD COLUMN     "notes" TEXT;
