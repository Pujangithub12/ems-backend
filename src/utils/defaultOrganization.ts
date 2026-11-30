import { prisma } from "../config/prisma";

/**
 * The system's default organization ("EMS Workspace"), which is also the portal: its dashboard shows a summary of
 * every organization the caller belongs to. Found by its `isPortal` flag, so renaming it is safe. A database where
 * nothing is flagged yet falls back to the original name (and flags that row) before creating a new one.
 */
export async function getOrCreateDefaultOrganization() {
  const flagged = await prisma.organization.findFirst({ where: { isPortal: true }, orderBy: { id: "asc" } });
  if (flagged) return flagged;

  // "EMS Workspace" is a stored data value in existing databases — keep it exactly as written.
  const byName = await prisma.organization.findFirst({ where: { name: "EMS Workspace" }, orderBy: { id: "asc" } });
  if (byName) return prisma.organization.update({ where: { id: byName.id }, data: { isPortal: true } });

  return prisma.organization.create({
    data: { name: "EMS Workspace", description: "Default organization for all EMS data", isPortal: true },
  });
}
