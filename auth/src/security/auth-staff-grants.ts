import {
  Injectable,
  Inject,
  SetMetadata,
  ServiceUnavailableException,
} from "@nestjs/common";
import { readPlatformAccounts, readPlatformRoles } from "@crimfig/database/schema";
export const AUTH_ROLES_KEY = "auth:roles";
export const AUTH_STAFF_ROLES = [
  "super_admin",
  // PLAN-0224: the everyday Accounts pages. Gives no power over other people's access.
  "platform_admin",
  "auth_admin",
  "security_admin",
  "compliance_officer",
  "support_agent",
] as const;
export type AuthStaffRole = (typeof AUTH_STAFF_ROLES)[number];
export const AuthRoles = (...roles: AuthStaffRole[]) =>
  SetMetadata(AUTH_ROLES_KEY, roles);
@Injectable()
export class AuthStaffGrants {
  constructor(@Inject("DATABASE") private readonly db?: any) {}
  async rolesFor(id: string, conn: any = this.db): Promise<AuthStaffRole[]> {
    try {
      return (
        await readPlatformRoles(conn, id, "auth", conn !== this.db)
      ).filter((role): role is AuthStaffRole =>
        AUTH_STAFF_ROLES.includes(role as AuthStaffRole),
      );
    } catch {
      throw new ServiceUnavailableException(
        "Platform access authority is unavailable",
      );
    }
  }
  /** Active accounts that hold any of these Accounts roles now. */
  async accountsWith(roles: readonly AuthStaffRole[]): Promise<string[]> {
    try {
      const found = new Set<string>();
      for (const role of roles)
        for (const id of await readPlatformAccounts(this.db, role, "auth"))
          found.add(id);
      return [...found];
    } catch {
      throw new ServiceUnavailableException(
        "Platform access authority is unavailable",
      );
    }
  }
}
