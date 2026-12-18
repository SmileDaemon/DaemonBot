import { ChannelType, Events, GatewayIntentBits, OverwriteType } from 'discord.js';
import { canGiveRole } from '../utils/moderation.js';
import { refuse } from '../utils/refused.js';
import { guildConfig } from '../utils/store.js';
import { LOCKDOWN_TAKES, joinGateOf, underAttack } from './security.js';

// The server's basic roles and a staff-only section, made by /setup roles, /setup staff, full setup and the
// control panel. A role or channel that already exists with the same name is used rather than made twice,
// and roles that were already there are never changed. Saved per server:
//   config.roles        = { highStaffRoleId, moderatorRoleId, staffRoleId, botRoleId, memberRoleId, autoAssign }
//   config.staffSection = { categoryId, roleIds, channelIds: { general, logs, commands, vc1, vc2 } }

const LABELS = {
  KickMembers: 'Kick Members',
  BanMembers: 'Ban Members',
  ModerateMembers: 'Timeout Members',
  ManageMessages: 'Manage Messages',
  ManageNicknames: 'Manage Nicknames',
  MuteMembers: 'Mute Members',
  DeafenMembers: 'Deafen Members',
  MoveMembers: 'Move Members',
  ViewAuditLog: 'View Audit Log',
};
const MODERATOR = ['KickMembers', 'ModerateMembers', 'ManageMessages', 'ViewAuditLog'];
const HIGH_STAFF = [...MODERATOR, 'BanMembers', 'ManageNicknames', 'MuteMembers', 'DeafenMembers', 'MoveMembers'];

/**
 * The roles, from the top of the role list down. None gets Administrator, Manage Roles or Manage Server.
 *   High Staff: everything a moderator does, plus bans and voice moderation; the only role that sees the ticket archive
 *   Moderator:  kicks, timeouts and deleting messages; handles tickets
 *   Staff:      the whole team, with no powers of its own; sees the staff section
 *   Bot:        given to other bots
 *   Member:     given to everyone else
 */
export const ROLES = [
  { key: 'highStaff', name: 'High Staff', color: 0xe67e22, hoist: true, permissions: HIGH_STAFF },
  { key: 'moderator', name: 'Moderator', color: 0x2ecc71, hoist: true, permissions: MODERATOR },
  { key: 'staff', name: 'Staff', color: 0x3498db, hoist: true, permissions: [] },
  { key: 'bot', name: 'Bot', color: 0x95a5a6, hoist: true, permissions: [] },
  { key: 'member', name: 'Member', color: 0, hoist: false, permissions: [] },
];
const TEAM = ['highStaff', 'moderator', 'staff'];

// A role handed to everyone who joins must carry none of these.
const ELEVATED = [
  'Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'ManageWebhooks', 'ManageGuildExpressions', 'ManageEvents',
  'ManageThreads', 'ManageMessages', 'PinMessages', 'MentionEveryone', 'KickMembers', 'BanMembers', 'ModerateMembers',
  'ViewAuditLog', 'ViewGuildInsights', 'ManageNicknames', 'MuteMembers', 'DeafenMembers', 'MoveMembers',
];

const STAFF_CATEGORY = 'Staff';
const STAFF_CHANNELS = [
  { key: 'general', name: 'staff-general', type: ChannelType.GuildText },
  { key: 'logs', name: 'staff-bot-logs', type: ChannelType.GuildText },
  { key: 'commands', name: 'staff-bot-commands', type: ChannelType.GuildText },
  { key: 'vc1', name: 'Staff VC 01', type: ChannelType.GuildVoice },
  { key: 'vc2', name: 'Staff VC 02', type: ChannelType.GuildVoice },
];
// What the team's roles and the bot get in the section. The bot needs its share to post logs there.
const TEAM_IN_SECTION = ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'Connect', 'Speak'];
const BOT_IN_SECTION = ['ViewChannel', 'SendMessages', 'EmbedLinks', 'AttachFiles', 'ReadMessageHistory', 'Connect', 'Speak'];
// The bot can only allow in a channel what it has itself.
const BOT_NEEDS_FOR_SECTION = ['ManageChannels', 'ManageRoles', ...new Set([...TEAM_IN_SECTION, ...BOT_IN_SECTION])];

const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();
const listOf = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] ?? '');
const idKey = (key) => `${key}RoleId`;

/** This server's role IDs and whether new members get theirs, or null before roles are set up. */
const serverRoles = (guildId) => guildConfig.get(guildId, {}).roles ?? null;

/** The staff section's category, roles and channel IDs, or null before it's set up. */
export const staffSection = (guildId) => guildConfig.get(guildId, {}).staffSection ?? null;

/** The roles from the roles setup that still exist: { highStaff, moderator, staff, bot, member }, each a Role or null. */
export function setUpRolesOf(guild) {
  const saved = serverRoles(guild.id) ?? {};
  return Object.fromEntries(ROLES.map(({ key }) => [key, guild.roles.cache.get(saved[idKey(key)]) ?? null]));
}

/** Handing out roles on join needs the member list. */
const canAutoAssign = (guild) => guild.client.options.intents.has(GatewayIntentBits.GuildMembers);

/** For the control panel: what's set up, with IDs that no longer exist as null. */
export function serverRolesStatus(guild) {
  const roles = serverRoles(guild.id);
  const section = staffSection(guild.id);
  const role = (id) => (id && guild.roles.cache.has(id) ? id : null);
  const channel = (id) => (id && guild.channels.cache.has(id) ? id : null);
  return {
    roles: roles && { ...Object.fromEntries(ROLES.map(({ key }) => [idKey(key), role(roles[idKey(key)])])), autoAssign: Boolean(roles.autoAssign) },
    staffSection: section && {
      categoryId: channel(section.categoryId),
      roleIds: (section.roleIds ?? []).filter(role),
      channelIds: Object.fromEntries(STAFF_CHANNELS.map((c) => [c.key, channel(section.channelIds?.[c.key])])),
    },
    canAutoAssign: canAutoAssign(guild),
    names: Object.fromEntries(ROLES.map(({ key, name }) => [key, name])),
    permissions: Object.fromEntries(ROLES.map(({ key, permissions }) => [key, permissions.map((p) => LABELS[p])])),
  };
}

// ---------------------------------------------------------------------------
//   Roles
// ---------------------------------------------------------------------------

/** The saved role if it still exists, else one with the same name (not a bot's own role). */
function findRole(guild, savedId, name) {
  return guild.roles.cache.get(savedId) ?? guild.roles.cache.find((r) => r.id !== guild.id && !r.managed && sameName(r.name, name)) ?? null;
}

// What a server can hold back from @everyone until people are let in (by a verification bot, a rules
// reaction or the join gate): seeing channels, reading back, posting, reacting and talking.
const ACCESS = ['ViewChannel', 'ReadMessageHistory', 'SendMessages', 'SendMessagesInThreads', 'AddReactions', 'Connect', 'Speak'];

/** A role that lets people see or do what @everyone can't, so in effect a key to the server (or part of it). */
function opensHidden(guild, role) {
  const everyone = guild.roles.everyone.permissions;
  if (ACCESS.some((p) => role.permissions.has(p) && !everyone.has(p))) return true;
  return guild.channels.cache.some((c) => {
    const overwrites = c.permissionOverwrites?.cache;
    const denied = overwrites?.get(guild.id)?.deny;
    const allowed = overwrites?.get(role.id)?.allow;
    return Boolean(denied && allowed && ACCESS.some((p) => denied.has(p) && allowed.has(p)));
  });
}

/**
 * Why a role mustn't be handed to everyone who joins, or null. Checked when it's switched on and at every hand-out.
 * `people`: it goes to people (Member), not bots, so it mustn't outlast a lockdown either.
 */
function unsafeRole(guild, role, people) {
  if (role.permissions.any(ELEVATED)) return `@${role.name} has moderation or admin permissions`;
  if (!role.editable) return `@${role.name} is above my highest role`;
  if (joinGateOf(guild.id).roleIds.includes(role.id)) return `@${role.name} is the join gate's role`;
  if (opensHidden(guild, role)) return `@${role.name} lets people see or do things that everyone else can't`;
  if (people && role.permissions.any(LOCKDOWN_TAKES)) {
    return `@${role.name} would let people post through a lockdown: take Send Messages, Add Reactions and the thread permissions off it (@everyone gives those already)`;
  }
  return null;
}

/** The same, and whoever asked must be able to give an existing role out themselves (as for the join gate's role). */
function unsafeToHandOut(guild, role, by, madeNow, people) {
  const unsafe = unsafeRole(guild, role, people);
  if (unsafe) return unsafe;
  if (!madeNow && by !== 'owner' && !canGiveRole(by, role)) return `you couldn't give out @${role.name} yourself`;
  return null;
}

/**
 * Where new team roles go: just below whoever asked, so nobody under them with Manage Roles can hand the
 * roles to themselves. For the bot's owners and the server's owner: just below the server's lowest
 * Administrator role, or else the bot's own role.
 */
function ceilingFor(guild, by) {
  const top = guild.members.me.roles.highest;
  const usable = (r) => Boolean(r) && r.position > 0 && r.position < top.position;
  if (by && by !== 'owner' && by.id !== guild.ownerId) return usable(by.roles.highest) ? by.roles.highest : top;
  const admins = guild.roles.cache.filter((r) => usable(r) && !r.managed && r.permissions.has('Administrator'));
  return admins.size ? admins.reduce((a, b) => (a.position < b.position ? a : b)) : top;
}

/** Moves the team roles made now (they start at the bottom) to just below the ceiling, High Staff on top. */
async function placeTeam(guild, roles, made, by) {
  for (const key of [...TEAM].reverse()) {
    const role = roles[key];
    const target = ceilingFor(guild, by).position - 1;
    if (made.includes(role) && target > role.position) await role.setPosition(target, { reason: 'Server roles placed by setup' });
  }
}

/**
 * Roles made now start at the bottom of the list. Any that should sit above a role that was already there
 * (a Moderator above an existing Member, say, so moderators can act on members) are moved up, as far as
 * the bot's own role allows. Roles that were already there are never moved. Returns notes for what couldn't be.
 */
async function putInOrder(guild, roles, made) {
  const notes = [];
  const ladder = ROLES.map(({ key }) => roles[key]);
  for (let i = ladder.length - 2; i >= 0; i--) {
    const role = ladder[i];
    if (!made.includes(role)) continue;
    const top = Math.max(...ladder.slice(i + 1).map((r) => r.position));
    if (role.position > top) continue;
    if (top >= guild.members.me.roles.highest.position) {
      notes.push(`@${role.name} should be above @${ladder.slice(i + 1).find((r) => r.position === top).name}, but that's above my role: drag it into place in Server Settings → Roles.`);
      continue;
    }
    await role.setPosition(top, { reason: 'Server roles put in order by setup' });
  }
  return notes;
}

/**
 * Makes (or finds) the High Staff, Moderator, Staff, Bot and Member roles. `by` is who asked: a GuildMember, or
 * 'owner' for the bot's owners. A new role only gets permissions both the bot and `by` have (the owners have
 * them all; with no `by`, it gets none), so nobody can make themselves a role stronger than they are. With
 * `autoAssign`, members get Member and bots get Bot when they join; see assignEveryone for those already here.
 * Returns { roles: { highStaff, moderator, staff, bot, member }, made: [roles], notes: [text], autoAssign }.
 */
export async function buildRoles(guild, { autoAssign = true, by } = {}) {
  const me = guild.members.me;
  if (!me.permissions.has('ManageRoles')) refuse('For roles I need Manage Roles.');
  const unlimited = by === 'owner' || (Boolean(by) && by.id === guild.ownerId);
  const theirs = (p) => unlimited || Boolean(by?.permissions?.has(p));
  const saved = serverRoles(guild.id) ?? {};
  const roles = {};
  const made = [];
  const notes = [];

  for (const def of ROLES) {
    const found = findRole(guild, saved[idKey(def.key)], def.name);
    if (found) {
      roles[def.key] = found;
      continue;
    }
    const notMine = def.permissions.filter((p) => !me.permissions.has(p));
    const notTheirs = def.permissions.filter((p) => !notMine.includes(p) && !theirs(p));
    roles[def.key] = await guild.roles.create({
      name: def.name,
      colors: { primaryColor: def.color },
      hoist: def.hoist,
      permissions: def.permissions.filter((p) => !notMine.includes(p) && !notTheirs.includes(p)),
      reason: 'Server roles made by setup',
    });
    made.push(roles[def.key]);
    const without = (list) => `@${def.name} was made without ${listOf(list.map((p) => LABELS[p]))}`;
    const them = (list) => (list.length === 1 ? 'it' : 'them');
    if (notMine.length) notes.push(`${without(notMine)}, because I don't have ${them(notMine)} myself.`);
    if (notTheirs.length) notes.push(`${without(notTheirs)}, because you don't have ${them(notTheirs)} yourself.`);
  }
  await placeTeam(guild, roles, made, by);
  notes.push(...(await putInOrder(guild, roles, made)));

  let assign = false;
  if (autoAssign) {
    const problems = [roles.member, roles.bot].map((role) => unsafeToHandOut(guild, role, by, made.includes(role), role === roles.member)).filter(Boolean);
    if (!canAutoAssign(guild)) notes.push("New members don't get their role automatically: that needs the Server Members intent, which this bot doesn't have on.");
    else if (problems.length) notes.push(`New members don't get their role automatically: ${problems.join('; ')}.`);
    else {
      assign = true;
      if (joinGateOf(guild.id).up) notes.push(`While the join gate is on, people get ${roles.member} once they pass it, not when they join.`);
      if (underAttack(guild.id)) notes.push('A raid or lockdown is on, so nobody gets a role until it ends; run this again then to catch up everyone already here.');
    }
  }

  guildConfig.set(guild.id, {
    ...guildConfig.get(guild.id, {}),
    roles: { ...Object.fromEntries(ROLES.map(({ key }) => [idKey(key), roles[key].id])), autoAssign: assign },
  });
  return { roles, made, notes, autoAssign: assign };
}

// Roles the bot is handing out by itself right now ("guild:user:role"), so the server log leaves them out.
const handingOut = new Set();

/** True (once) when this role change is the bot handing out Member or Bot. */
export function isRoleHandOut(guildId, userId, roleId) {
  return handingOut.delete(`${guildId}:${userId}:${roleId}`);
}

async function handOut(member, roleId, reason) {
  const key = `${member.guild.id}:${member.id}:${roleId}`;
  handingOut.add(key);
  setTimeout(() => handingOut.delete(key), 30_000).unref?.();
  return member.roles.add(roleId, reason).then(
    () => true,
    () => (handingOut.delete(key), false),
  );
}

/**
 * The role this member should get now, or null: the server has handing out on, the role is still safe (checked
 * again each time, in case it changed), and, for people, no raid or lockdown is on and they're past the join
 * gate if it's up. Bots skip the gate, as they do in raid protection.
 */
function roleFor(member) {
  const { guild } = member;
  const saved = serverRoles(guild.id);
  if (!saved?.autoAssign) return null;
  const role = guild.roles.cache.get(member.user.bot ? saved.botRoleId : saved.memberRoleId);
  if (!role || unsafeRole(guild, role, !member.user.bot)) return null;
  if (!member.user.bot) {
    if (underAttack(guild.id)) return null;
    const gate = joinGateOf(guild.id);
    if (gate.up && !member.roles.cache.has(gate.roleId)) return null;
  }
  return role;
}

const assigning = new Set(); // guild IDs

/**
 * Gives Member to every human and Bot to every bot already here, one at a time (Discord limits how fast roles
 * can be given), then calls `done(given)`. Returns false if it's already running for this server.
 */
export function assignEveryone(guild, done = () => {}) {
  if (assigning.has(guild.id)) return false;
  assigning.add(guild.id);
  (async () => {
    let given = 0;
    try {
      const members = await guild.members.fetch().catch(() => guild.members.cache);
      for (const member of members.values()) {
        const role = roleFor(member);
        if (!role || member.roles.cache.has(role.id) || member.id === guild.members.me.id) continue;
        if (await handOut(member, role.id, 'Server roles: given once to everyone already here')) given++;
      }
    } finally {
      assigning.delete(guild.id);
    }
    await done(given);
  })().catch((err) => console.error('Server roles (giving to everyone):', err));
  return true;
}

/**
 * Members get Member and bots get Bot when they join, while the server has that on. With the join gate up,
 * people get Member when they pass it (get its role) instead.
 */
export function registerServerRoles(client) {
  client.on(Events.GuildMemberAdd, (member) => {
    const role = roleFor(member);
    if (role) handOut(member, role.id, 'Server roles: given on join');
  });
  client.on(Events.GuildMemberUpdate, (before, after) => {
    if (before.partial || after.user.bot) return;
    const gate = joinGateOf(after.guild.id);
    if (!gate.up || before.roles.cache.has(gate.roleId) || !after.roles.cache.has(gate.roleId)) return;
    const role = roleFor(after);
    if (role && !after.roles.cache.has(role.id)) handOut(after, role.id, 'Server roles: given on passing the join gate');
  });
}

// ---------------------------------------------------------------------------
//   The staff section
// ---------------------------------------------------------------------------

/** The team's roles from the roles setup that still exist, for the staff section: High Staff, Moderator, Staff. */
export const teamRolesOf = (guild) => TEAM.map((key) => setUpRolesOf(guild)[key]).filter(Boolean);

/** Who sees the section: the team's roles and the bot, nobody else (admins see everything anyway). The community setup's #community-updates uses it too. */
export const sectionOverwrites = (guild, team) => [
  { id: guild.id, type: OverwriteType.Role, allow: [], deny: ['ViewChannel'] },
  ...team.map((role) => ({ id: role.id, type: OverwriteType.Role, allow: TEAM_IN_SECTION, deny: [] })),
  { id: guild.members.me.id, type: OverwriteType.Member, allow: BOT_IN_SECTION, deny: [] },
];

/** Sets the section's overwrites on a channel that's already there and drops those of roles no longer on the team; others are left alone. */
export async function makeStaffOnly(channel, overwrites, dropped, reason) {
  for (const id of dropped) await channel.permissionOverwrites.delete(id, reason).catch(() => {});
  for (const o of overwrites) {
    const changes = Object.fromEntries([...o.allow.map((p) => [p, true]), ...o.deny.map((p) => [p, false])]);
    await channel.permissionOverwrites.edit(o.id, changes, { type: o.type, reason });
  }
}

/**
 * Makes (or finds) the Staff category and its channels, seen only by `team` (roles) and the bot. Ones that
 * are already there are made staff-only too, which only someone who could change their permissions may ask
 * for. Returns { category, channels: { general, logs, commands, vc1, vc2 }, team, made: how many were new }.
 */
export async function buildStaffSection(guild, team, by) {
  if (!guild.members.me.permissions.has(BOT_NEEDS_FOR_SECTION)) {
    refuse('For the staff section I need View Channels, Send Messages, Embed Links, Attach Files, Read Message History, Connect, Speak, Manage Channels, and Manage Roles.');
  }
  if (!team.length) refuse('Pick a staff role, or set up roles first with /setup roles.');
  if (team.some((role) => role.id === guild.id || role.managed)) refuse("That role can't be a staff role.");
  const saved = staffSection(guild.id) ?? {};
  const overwrites = sectionOverwrites(guild, team);
  const dropped = (saved.roleIds ?? []).filter((id) => !team.some((role) => role.id === id));
  const reason = 'Staff section made by setup';

  let category = guild.channels.cache.get(saved.categoryId);
  if (category?.type !== ChannelType.GuildCategory) {
    category = guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && sameName(c.name, STAFF_CATEGORY)) ?? null;
  }
  const existing = STAFF_CHANNELS.map((def) => {
    const kept = guild.channels.cache.get(saved.channelIds?.[def.key]);
    if (kept?.type === def.type) return kept;
    return category ? guild.channels.cache.find((c) => c.parentId === category.id && c.type === def.type && sameName(c.name, def.name)) ?? null : null;
  });
  // Reusing a channel changes who can see it (and its history), so whoever asked must be able to do that
  // themselves in each one: see it, and have Manage Channels and Manage Permissions there.
  const reused = [category, ...existing].filter(Boolean);
  const mayReuse = (c) => by === 'owner' || Boolean(by && c.permissionsFor(by)?.has(['ViewChannel', 'ManageChannels', 'ManageRoles']));
  const blocked = reused.filter((c) => !mayReuse(c));
  if (blocked.length) {
    refuse(`There's already a staff section here (${blocked.map((c) => c.name).join(', ')}). Making it staff-only changes who can see it, so that needs someone who can see those channels and has Manage Channels and Manage Permissions in them.`);
  }

  let made = 0;
  if (category) await makeStaffOnly(category, overwrites, dropped, reason);
  else {
    category = await guild.channels.create({ name: STAFF_CATEGORY, type: ChannelType.GuildCategory, permissionOverwrites: overwrites, reason });
    made++;
  }
  const channels = {};
  for (const [i, def] of STAFF_CHANNELS.entries()) {
    let channel = existing[i];
    if (channel) await makeStaffOnly(channel, overwrites, dropped, reason);
    else {
      channel = await guild.channels.create({ name: def.name, type: def.type, parent: category.id, permissionOverwrites: overwrites, reason });
      made++;
    }
    channels[def.key] = channel;
  }

  guildConfig.set(guild.id, {
    ...guildConfig.get(guild.id, {}),
    staffSection: {
      categoryId: category.id,
      roleIds: team.map((role) => role.id),
      channelIds: Object.fromEntries(Object.entries(channels).map(([k, c]) => [k, c.id])),
    },
  });
  return { category, channels, team, made };
}

/** For Full Reset: the roles and the section stay, with their members and history; new members stop getting roles. */
export function stopHandingOut(guildId) {
  const config = guildConfig.get(guildId, {});
  if (!config.roles?.autoAssign) return false;
  guildConfig.set(guildId, { ...config, roles: { ...config.roles, autoAssign: false } });
  return true;
}
