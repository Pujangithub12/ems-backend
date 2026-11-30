-- AlterTable
ALTER TABLE "workspace" ADD COLUMN     "isPortal" BOOLEAN NOT NULL DEFAULT false;


-- The existing default organization becomes the portal.
UPDATE "workspace" SET "isPortal" = true WHERE "id" = (SELECT MIN("id") FROM "workspace" WHERE "name" = 'EMS Workspace');
