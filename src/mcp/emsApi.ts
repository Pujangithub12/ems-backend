import jwt from "jsonwebtoken";
import { JWT_SECRET } from "../config/jwt";
import { prisma } from "../config/prisma";

/**
 * How the connector reads data: it calls this server's own /api routes as the key's user (a
 * short-lived token marked `mcp`, see authMiddleware), one organization at a time via the
 * X-Workspace-Id header. So every tool sees exactly what that user sees in the app — the same
 * organization membership checks, roles, procurement access grants and "admins only see their
 * own POs" rules — without re-implementing any of them here.
 */

export type ConnectorUser = { userId: number; tokenVersion: number };

export type ConnectorOrg = { id: number; name: string; role: string; isPortal: boolean };

const PROCUREMENT_ROLES = ["super_admin", "admin", "finance"];

const baseUrl = () => `http://127.0.0.1:${process.env.PORT || 3000}/api`;

export class EmsApi {
  private token: string;

  constructor(private user: ConnectorUser) {
    this.token = jwt.sign({ id: user.userId, v: user.tokenVersion, mcp: true }, JWT_SECRET, { expiresIn: "10m" });
  }

  /** GET an /api path in one organization. Throws with the API's own message on failure. */
  async get<T = unknown>(path: string, organizationId: number): Promise<T> {
    const res = await fetch(baseUrl() + path, {
      headers: { Authorization: `Bearer ${this.token}`, "X-Workspace-Id": String(organizationId) },
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json().catch(() => null)) as { message?: string } | null;
    if (!res.ok) throw new Error(body?.message || `Request failed (${res.status})`);
    return body as T;
  }

  /** The user's organizations, with their role in each. */
  async organizations(): Promise<ConnectorOrg[]> {
    const memberships = await prisma.organizationMembership.findMany({
      where: { userId: this.user.userId },
      include: { organization: { select: { id: true, name: true, isPortal: true } } },
      orderBy: { organization: { name: "asc" } },
    });
    return memberships.map((m) => ({ id: m.organization.id, name: m.organization.name, role: m.role, isPortal: m.organization.isPortal }));
  }

  /**
   * The organizations a tool should look at: the one named by `filter` (id or part of the name), or all of them.
   * `procurementOnly` keeps those where the user can open the Procurement pages (and drops the EMS Workspace,
   * which has no procurement records of its own).
   */
  async pickOrganizations(filter: string | undefined, procurementOnly: boolean): Promise<ConnectorOrg[]> {
    let orgs = await this.organizations();
    if (procurementOnly) orgs = orgs.filter((o) => !o.isPortal && PROCUREMENT_ROLES.includes(o.role));
    if (!filter?.trim()) return orgs;
    const f = filter.trim().toLowerCase();
    const byId = orgs.filter((o) => String(o.id) === f);
    if (byId.length) return byId;
    const matches = orgs.filter((o) => o.name.toLowerCase().includes(f));
    if (!matches.length) {
      throw new Error(`No organization matching "${filter}". Yours: ${orgs.map((o) => o.name).join(", ") || "none"}.`);
    }
    return matches;
  }

  /**
   * Runs `fn` in each organization and collects the results. An organization that fails (e.g. no access to that
   * page there) is reported in `errors` instead of failing the whole tool.
   */
  async eachOrganization<T>(orgs: ConnectorOrg[], fn: (org: ConnectorOrg) => Promise<T[]>) {
    const results = await Promise.all(
      orgs.map(async (org) => {
        try {
          return { org, rows: await fn(org), error: null as string | null };
        } catch (err) {
          return { org, rows: [] as T[], error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
    return {
      rows: results.flatMap((r) => r.rows),
      errors: results.filter((r) => r.error).map((r) => `${r.org.name}: ${r.error}`),
    };
  }
}
