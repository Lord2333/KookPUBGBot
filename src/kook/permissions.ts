import type { KookRestClient } from './rest-client.js';

export const KOOK_PERM_ADMIN = 1 << 0; // 1: Administrator (bypasses channel overwrites)
export const KOOK_PERM_MANAGE_GUILD = 1 << 1; // 2: Manage Guild
export const KOOK_PERM_MANAGE_CHANNEL = 1 << 5; // 32: Manage Channel

export type ChannelSetupPermissionReason =
  | 'super_admin'
  | 'guild_owner'
  | 'guild_role'
  | 'channel_overwrite'
  | 'denied';

export interface ChannelSetupPermissionResult {
  allowed: boolean;
  reason: ChannelSetupPermissionReason;
  guildName?: string;
  channelName?: string;
}

export interface VerifyChannelSetupPermissionParams {
  guildId: string;
  channelId: string;
  userId: string;
  eventRoles?: number[];
  superAdminKookIds: readonly string[];
}

export async function verifyChannelSetupPermission(
  restClient: Pick<KookRestClient, 'getGuildView' | 'getChannelView' | 'getUserView'>,
  params: VerifyChannelSetupPermissionParams,
): Promise<ChannelSetupPermissionResult> {
  const { guildId, channelId, userId, eventRoles, superAdminKookIds } = params;

  // 1. Super admin bypass (zero REST calls)
  if (superAdminKookIds.includes(userId)) {
    return { allowed: true, reason: 'super_admin' };
  }

  // 2. Guild owner check
  const guild = await restClient.getGuildView(guildId);
  if (guild.userId === userId) {
    return {
      allowed: true,
      reason: 'guild_owner',
      guildName: guild.name,
    };
  }

  // 3. Resolve user roles: only call getUserView when eventRoles is undefined
  const userRoleIds =
    eventRoles !== undefined
      ? eventRoles
      : (await restClient.getUserView(userId, guildId)).roles;
  const userRoleSet = new Set<number>(userRoleIds);

  let basePerms = 0;
  for (const role of guild.roles) {
    if (role.roleId === 0 || userRoleSet.has(role.roleId)) {
      basePerms |= role.permissions;
    }
  }

  // 4. Short-circuit ONLY guild-level bits (ADMIN | MANAGE_GUILD).
  // Never short-circuit MANAGE_CHANNEL (bit 5) so channel-level deny overwrites take effect.
  if ((basePerms & (KOOK_PERM_ADMIN | KOOK_PERM_MANAGE_GUILD)) !== 0) {
    return {
      allowed: true,
      reason: 'guild_role',
      guildName: guild.name,
    };
  }

  // 5. Evaluate channel-level overwrites in standard precedence order:
  //    basePerms -> @everyone (roleId === 0) -> combined user roles -> personal permission_users
  const channel = await restClient.getChannelView(channelId);
  let effectivePerms = basePerms;

  const everyoneOverwrite = channel.permissionOverwrites.find((ow) => ow.roleId === 0);
  if (everyoneOverwrite) {
    effectivePerms = (effectivePerms & ~everyoneOverwrite.deny) | everyoneOverwrite.allow;
  }

  let roleDeny = 0;
  let roleAllow = 0;
  let hasRoleOverwrite = false;
  for (const ow of channel.permissionOverwrites) {
    if (ow.roleId !== 0 && userRoleSet.has(ow.roleId)) {
      hasRoleOverwrite = true;
      roleDeny |= ow.deny;
      roleAllow |= ow.allow;
    }
  }
  if (hasRoleOverwrite) {
    effectivePerms = (effectivePerms & ~roleDeny) | roleAllow;
  }

  const userOverwrite = channel.permissionUsers.find((entry) => entry.userId === userId);
  if (userOverwrite) {
    effectivePerms = (effectivePerms & ~userOverwrite.deny) | userOverwrite.allow;
  }

  if ((effectivePerms & KOOK_PERM_MANAGE_CHANNEL) !== 0) {
    return {
      allowed: true,
      reason: 'channel_overwrite',
      guildName: guild.name,
      channelName: channel.name,
    };
  }

  return {
    allowed: false,
    reason: 'denied',
    guildName: guild.name,
    channelName: channel.name,
  };
}
