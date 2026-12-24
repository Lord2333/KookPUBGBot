import { describe, expect, it, vi } from 'vitest';
import {
  KOOK_PERM_ADMIN,
  KOOK_PERM_MANAGE_CHANNEL,
  KOOK_PERM_MANAGE_GUILD,
  verifyChannelSetupPermission,
} from '../../src/kook/permissions.js';
import type {
  KookChannelView,
  KookGuildView,
  KookUserView,
} from '../../src/kook/rest-client.js';

function makeGuildView(overrides: Partial<KookGuildView> = {}): KookGuildView {
  return {
    id: 'guild-1',
    name: 'PUBG Squad',
    userId: 'owner-1',
    defaultChannelId: 'chan-default',
    roles: [
      { roleId: 0, name: '@everyone', permissions: 0 },
      { roleId: 10, name: 'Member', permissions: 0 },
    ],
    channels: [
      { id: 'chan-1', name: 'general', type: 1, isCategory: false },
    ],
    ...overrides,
  };
}

function makeChannelView(overrides: Partial<KookChannelView> = {}): KookChannelView {
  return {
    id: 'chan-1',
    guildId: 'guild-1',
    name: 'general',
    type: 1,
    permissionOverwrites: [],
    permissionUsers: [],
    ...overrides,
  };
}

function makeUserView(overrides: Partial<KookUserView> = {}): KookUserView {
  return {
    id: 'user-1',
    username: 'PlayerOne',
    roles: [],
    ...overrides,
  };
}

function createMockRestClient(opts: {
  guild?: KookGuildView;
  channel?: KookChannelView;
  user?: KookUserView;
} = {}) {
  return {
    getGuildView: vi.fn(async () => opts.guild ?? makeGuildView()),
    getChannelView: vi.fn(async () => opts.channel ?? makeChannelView()),
    getUserView: vi.fn(async () => opts.user ?? makeUserView()),
  };
}

describe('verifyChannelSetupPermission', () => {
  it('exports exact KOOK permission bitmask constants', () => {
    expect(KOOK_PERM_ADMIN).toBe(1);
    expect(KOOK_PERM_MANAGE_GUILD).toBe(2);
    expect(KOOK_PERM_MANAGE_CHANNEL).toBe(32);
  });

  it('allows super_admin immediately with zero REST calls', async () => {
    const rest = createMockRestClient();
    const res = await verifyChannelSetupPermission(rest, {
      guildId: 'guild-1',
      channelId: 'chan-1',
      userId: 'super-99',
      superAdminKookIds: ['super-99'],
    });

    expect(res).toEqual({ allowed: true, reason: 'super_admin' });
    expect(rest.getGuildView).not.toHaveBeenCalled();
    expect(rest.getUserView).not.toHaveBeenCalled();
    expect(rest.getChannelView).not.toHaveBeenCalled();
  });

  it('allows guild_owner without calling getUserView or getChannelView', async () => {
    const rest = createMockRestClient({
      guild: makeGuildView({ userId: 'owner-1', name: 'Chicken Dinner' }),
    });

    const res = await verifyChannelSetupPermission(rest, {
      guildId: 'guild-1',
      channelId: 'chan-1',
      userId: 'owner-1',
      superAdminKookIds: [],
    });

    expect(res).toEqual({
      allowed: true,
      reason: 'guild_owner',
      guildName: 'Chicken Dinner',
    });
    expect(rest.getGuildView).toHaveBeenCalledWith('guild-1');
    expect(rest.getUserView).not.toHaveBeenCalled();
    expect(rest.getChannelView).not.toHaveBeenCalled();
  });

  it('short-circuits guild-level bit 0 (ADMIN) without calling getChannelView', async () => {
    const rest = createMockRestClient({
      guild: makeGuildView({
        roles: [
          { roleId: 0, name: '@everyone', permissions: 0 },
          { roleId: 20, name: 'Admin', permissions: KOOK_PERM_ADMIN },
        ],
      }),
      channel: makeChannelView({
        permissionOverwrites: [{ roleId: 20, allow: 0, deny: KOOK_PERM_ADMIN | KOOK_PERM_MANAGE_CHANNEL }],
      }),
    });

    const res = await verifyChannelSetupPermission(rest, {
      guildId: 'guild-1',
      channelId: 'chan-1',
      userId: 'admin-1',
      eventRoles: [20],
      superAdminKookIds: [],
    });

    expect(res).toEqual({
      allowed: true,
      reason: 'guild_role',
      guildName: 'PUBG Squad',
    });
    expect(rest.getUserView).not.toHaveBeenCalled();
    expect(rest.getChannelView).not.toHaveBeenCalled();
  });

  it('short-circuits guild-level bit 1 (MANAGE_GUILD) without calling getChannelView', async () => {
    const rest = createMockRestClient({
      guild: makeGuildView({
        roles: [
          { roleId: 0, name: '@everyone', permissions: KOOK_PERM_MANAGE_GUILD },
        ],
      }),
    });

    const res = await verifyChannelSetupPermission(rest, {
      guildId: 'guild-1',
      channelId: 'chan-1',
      userId: 'mod-1',
      eventRoles: [],
      superAdminKookIds: [],
    });

    expect(res).toEqual({
      allowed: true,
      reason: 'guild_role',
      guildName: 'PUBG Squad',
    });
    expect(rest.getUserView).not.toHaveBeenCalled();
    expect(rest.getChannelView).not.toHaveBeenCalled();
  });

  it('does NOT short-circuit guild bit 5 (MANAGE_CHANNEL) and respects channel deny: 32 overwrite', async () => {
    const rest = createMockRestClient({
      guild: makeGuildView({
        roles: [
          { roleId: 0, name: '@everyone', permissions: 0 },
          { roleId: 30, name: 'ChannelMgr', permissions: KOOK_PERM_MANAGE_CHANNEL },
        ],
      }),
      channel: makeChannelView({
        name: 'locked-room',
        permissionOverwrites: [{ roleId: 30, allow: 0, deny: KOOK_PERM_MANAGE_CHANNEL }],
      }),
    });

    const res = await verifyChannelSetupPermission(rest, {
      guildId: 'guild-1',
      channelId: 'chan-1',
      userId: 'mgr-1',
      eventRoles: [30],
      superAdminKookIds: [],
    });

    expect(res).toEqual({
      allowed: false,
      reason: 'denied',
      guildName: 'PUBG Squad',
      channelName: 'locked-room',
    });
    expect(rest.getChannelView).toHaveBeenCalledWith('chan-1');
  });

  it('allows guild bit 5 (MANAGE_CHANNEL) as channel_overwrite when not denied by channel', async () => {
    const rest = createMockRestClient({
      guild: makeGuildView({
        roles: [
          { roleId: 0, name: '@everyone', permissions: 0 },
          { roleId: 30, name: 'ChannelMgr', permissions: KOOK_PERM_MANAGE_CHANNEL },
        ],
      }),
      channel: makeChannelView({
        name: 'open-room',
        permissionOverwrites: [],
      }),
    });

    const res = await verifyChannelSetupPermission(rest, {
      guildId: 'guild-1',
      channelId: 'chan-1',
      userId: 'mgr-1',
      eventRoles: [30],
      superAdminKookIds: [],
    });

    expect(res).toEqual({
      allowed: true,
      reason: 'channel_overwrite',
      guildName: 'PUBG Squad',
      channelName: 'open-room',
    });
    expect(rest.getChannelView).toHaveBeenCalledWith('chan-1');
  });

  it('does NOT call getUserView when eventRoles is [] (empty array)', async () => {
    const rest = createMockRestClient({
      guild: makeGuildView(),
      channel: makeChannelView(),
    });

    const res = await verifyChannelSetupPermission(rest, {
      guildId: 'guild-1',
      channelId: 'chan-1',
      userId: 'member-1',
      eventRoles: [],
      superAdminKookIds: [],
    });

    expect(res).toEqual({
      allowed: false,
      reason: 'denied',
      guildName: 'PUBG Squad',
      channelName: 'general',
    });
    expect(rest.getUserView).not.toHaveBeenCalled();
    expect(rest.getChannelView).toHaveBeenCalledWith('chan-1');
  });

  it('calls getUserView when eventRoles is undefined and uses returned roles', async () => {
    const rest = createMockRestClient({
      guild: makeGuildView({
        roles: [
          { roleId: 0, name: '@everyone', permissions: 0 },
          { roleId: 77, name: 'GuildAdmin', permissions: KOOK_PERM_MANAGE_GUILD },
        ],
      }),
      user: makeUserView({ id: 'user-77', roles: [77] }),
    });

    const res = await verifyChannelSetupPermission(rest, {
      guildId: 'guild-1',
      channelId: 'chan-1',
      userId: 'user-77',
      superAdminKookIds: [],
    });

    expect(res).toEqual({
      allowed: true,
      reason: 'guild_role',
      guildName: 'PUBG Squad',
    });
    expect(rest.getUserView).toHaveBeenCalledWith('user-77', 'guild-1');
  });

  it('enforces @everyone -> combined role overwrites (allow beats deny) -> personal permission_users precedence', async () => {
    // Case A: @everyone allows 32, role 10 denies 32 -> denied
    const restA = createMockRestClient({
      guild: makeGuildView({
        roles: [
          { roleId: 0, name: '@everyone', permissions: 0 },
          { roleId: 10, name: 'R10', permissions: 0 },
        ],
      }),
      channel: makeChannelView({
        permissionOverwrites: [
          { roleId: 0, allow: KOOK_PERM_MANAGE_CHANNEL, deny: 0 },
          { roleId: 10, allow: 0, deny: KOOK_PERM_MANAGE_CHANNEL },
        ],
      }),
    });
    await expect(
      verifyChannelSetupPermission(restA, {
        guildId: 'guild-1',
        channelId: 'chan-1',
        userId: 'u-1',
        eventRoles: [10],
        superAdminKookIds: [],
      }),
    ).resolves.toMatchObject({ allowed: false, reason: 'denied' });

    // Case B: @everyone denies 32, role 10 denies 32, role 20 allows 32 -> combined roles allow 32
    const restB = createMockRestClient({
      guild: makeGuildView({
        roles: [
          { roleId: 0, name: '@everyone', permissions: KOOK_PERM_MANAGE_CHANNEL },
          { roleId: 10, name: 'R10', permissions: 0 },
          { roleId: 20, name: 'R20', permissions: 0 },
        ],
      }),
      channel: makeChannelView({
        permissionOverwrites: [
          { roleId: 0, allow: 0, deny: KOOK_PERM_MANAGE_CHANNEL },
          { roleId: 10, allow: 0, deny: KOOK_PERM_MANAGE_CHANNEL },
          { roleId: 20, allow: KOOK_PERM_MANAGE_CHANNEL, deny: 0 },
        ],
      }),
    });
    await expect(
      verifyChannelSetupPermission(restB, {
        guildId: 'guild-1',
        channelId: 'chan-1',
        userId: 'u-1',
        eventRoles: [10, 20],
        superAdminKookIds: [],
      }),
    ).resolves.toMatchObject({ allowed: true, reason: 'channel_overwrite' });

    // Case C: roles allow 32, but personal permission_users denies 32 -> denied
    const restC = createMockRestClient({
      guild: makeGuildView({
        roles: [
          { roleId: 0, name: '@everyone', permissions: 0 },
          { roleId: 20, name: 'R20', permissions: 0 },
        ],
      }),
      channel: makeChannelView({
        permissionOverwrites: [
          { roleId: 20, allow: KOOK_PERM_MANAGE_CHANNEL, deny: 0 },
        ],
        permissionUsers: [
          { userId: 'u-1', allow: 0, deny: KOOK_PERM_MANAGE_CHANNEL },
        ],
      }),
    });
    await expect(
      verifyChannelSetupPermission(restC, {
        guildId: 'guild-1',
        channelId: 'chan-1',
        userId: 'u-1',
        eventRoles: [20],
        superAdminKookIds: [],
      }),
    ).resolves.toMatchObject({ allowed: false, reason: 'denied' });

    // Case D: @everyone and role deny 32, but personal permission_users allows 32 -> allowed
    const restD = createMockRestClient({
      guild: makeGuildView({
        roles: [
          { roleId: 0, name: '@everyone', permissions: 0 },
          { roleId: 10, name: 'R10', permissions: 0 },
        ],
      }),
      channel: makeChannelView({
        permissionOverwrites: [
          { roleId: 0, allow: 0, deny: KOOK_PERM_MANAGE_CHANNEL },
          { roleId: 10, allow: 0, deny: KOOK_PERM_MANAGE_CHANNEL },
        ],
        permissionUsers: [
          { userId: 'u-1', allow: KOOK_PERM_MANAGE_CHANNEL, deny: 0 },
        ],
      }),
    });
    await expect(
      verifyChannelSetupPermission(restD, {
        guildId: 'guild-1',
        channelId: 'chan-1',
        userId: 'u-1',
        eventRoles: [10],
        superAdminKookIds: [],
      }),
    ).resolves.toMatchObject({ allowed: true, reason: 'channel_overwrite' });
  });

  it('denies a regular member when neither guild roles nor channel overwrites grant MANAGE_CHANNEL', async () => {
    const rest = createMockRestClient({
      guild: makeGuildView({
        roles: [
          { roleId: 0, name: '@everyone', permissions: 1 << 11 }, // read/send only
          { roleId: 10, name: 'Member', permissions: 1 << 12 },
        ],
      }),
      channel: makeChannelView({
        permissionOverwrites: [{ roleId: 10, allow: 1 << 13, deny: 0 }],
        permissionUsers: [{ userId: 'someone-else', allow: KOOK_PERM_MANAGE_CHANNEL, deny: 0 }],
      }),
    });

    const res = await verifyChannelSetupPermission(rest, {
      guildId: 'guild-1',
      channelId: 'chan-1',
      userId: 'regular-user',
      eventRoles: [10],
      superAdminKookIds: ['super-99'],
    });

    expect(res).toEqual({
      allowed: false,
      reason: 'denied',
      guildName: 'PUBG Squad',
      channelName: 'general',
    });
  });

  it('does not re-apply @everyone overwrite as a role overwrite if eventRoles includes 0', async () => {
    // If role 0 were re-applied after personal overwrite or combined incorrectly, behavior would diverge.
    // Specifically: @everyone overwrite denies 32; personal user overwrite allows 32 -> must remain allowed.
    const rest = createMockRestClient({
      guild: makeGuildView({
        roles: [{ roleId: 0, name: '@everyone', permissions: KOOK_PERM_MANAGE_CHANNEL }],
      }),
      channel: makeChannelView({
        permissionOverwrites: [{ roleId: 0, allow: 0, deny: KOOK_PERM_MANAGE_CHANNEL }],
        permissionUsers: [{ userId: 'u-1', allow: KOOK_PERM_MANAGE_CHANNEL, deny: 0 }],
      }),
    });

    const res = await verifyChannelSetupPermission(rest, {
      guildId: 'guild-1',
      channelId: 'chan-1',
      userId: 'u-1',
      eventRoles: [0],
      superAdminKookIds: [],
    });

    expect(res).toMatchObject({ allowed: true, reason: 'channel_overwrite' });
  });
});
