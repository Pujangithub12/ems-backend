-- DropForeignKey
ALTER TABLE "site_activity_equipment" DROP CONSTRAINT "site_activity_equipment_reportId_fkey";

-- DropForeignKey
ALTER TABLE "site_activity_instruction" DROP CONSTRAINT "site_activity_instruction_reportId_fkey";

-- DropForeignKey
ALTER TABLE "site_activity_item" DROP CONSTRAINT "site_activity_item_reportId_fkey";

-- DropForeignKey
ALTER TABLE "site_activity_manpower" DROP CONSTRAINT "site_activity_manpower_reportId_fkey";

-- DropForeignKey
ALTER TABLE "site_activity_material" DROP CONSTRAINT "site_activity_material_reportId_fkey";

-- DropForeignKey
ALTER TABLE "site_activity_photo" DROP CONSTRAINT "site_activity_photo_itemId_fkey";

-- DropForeignKey
ALTER TABLE "site_activity_photo" DROP CONSTRAINT "site_activity_photo_reportId_fkey";

-- DropForeignKey
ALTER TABLE "site_activity_report" DROP CONSTRAINT "site_activity_report_createdById_fkey";

-- DropForeignKey
ALTER TABLE "site_activity_report" DROP CONSTRAINT "site_activity_report_organizationId_fkey";

-- DropForeignKey
ALTER TABLE "site_activity_report" DROP CONSTRAINT "site_activity_report_projectId_fkey";

-- DropForeignKey
ALTER TABLE "site_activity_report" DROP CONSTRAINT "site_activity_report_updatedById_fkey";

-- DropForeignKey
ALTER TABLE "site_activity_safety" DROP CONSTRAINT "site_activity_safety_reportId_fkey";

-- DropForeignKey
ALTER TABLE "site_activity_weather" DROP CONSTRAINT "site_activity_weather_reportId_fkey";

-- DropForeignKey
ALTER TABLE "site_activity_work_type" DROP CONSTRAINT "site_activity_work_type_organizationId_fkey";

-- DropTable
DROP TABLE "site_activity_equipment";

-- DropTable
DROP TABLE "site_activity_instruction";

-- DropTable
DROP TABLE "site_activity_item";

-- DropTable
DROP TABLE "site_activity_manpower";

-- DropTable
DROP TABLE "site_activity_material";

-- DropTable
DROP TABLE "site_activity_photo";

-- DropTable
DROP TABLE "site_activity_report";

-- DropTable
DROP TABLE "site_activity_safety";

-- DropTable
DROP TABLE "site_activity_weather";

-- DropTable
DROP TABLE "site_activity_work_type";

