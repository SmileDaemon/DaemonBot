import { ChannelType, OverwriteType, PermissionFlagsBits } from 'discord.js';
import { COLORS, logEvent } from '../utils/logging.js';
import { refuse, Refused } from '../utils/refused.js';
import { guildConfig } from '../utils/store.js';
import { buildCommunity, communityOf } from './communityChannels.js';
import { saveLevelSettings, XP_DEFAULTS } from './levels.js';
import { enableDefaultSecurity, resetSecurity, ROLE_HINT } from './security.js';
import { assignEveryone, buildRoles, buildStaffSection, ROLES, setUpRolesOf, staffSection, stopHandingOut, teamRolesOf } from './serverRoles.js';
import { addStats, saveStatChannels, statSettings } from './statChannels.js';
import { BOT_NEEDS as TEMP_VOICE_NEEDS, removeTempVoice, setupTempVoice, tempVoiceSettings } from './tempVoice.js';
import { allTickets, archiveText, setupTicketSection, ticketSettings, ticketTypes } from './tickets.js';

// Each part of a server's setup, shared by /setup and the control panel. A full setup (/setup full or the
// panel's Full Setup) can run once per server; after that it's locked until a Full Reset.

const P = PermissionFlagsBits;
// To make the ticket section and each ticket's channel. The bot can only hand out permissions it has itself.
const BOT_NEEDS_FOR_TICKETS = [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.AttachFiles, P.ReadMessageHistory, P.ManageChannels, P.ManageRoles, P.ManageMessages];
const BOT_NEEDS_FOR_STATS = [P.ViewChannel, P.ManageChannels, P.Connect];
const BOT_NEEDS_IN_LOG_CHANNEL = [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.AttachFiles];
const LOG_CHANNEL_NAME = 'bot-logs';

const off = (flag) => process.env[flag] !== 'true';

// ---------------------------------------------------------------------------
//   The parts
// ---------------------------------------------------------------------------

export function checkTickets(guild) {
  if (!guild.members.me.permissions.has(BOT_NEEDS_FOR_TICKETS)) {
    refuse('For tickets I need: View Channels, Send Messages, Embed Links, Attach Files, Read Message History, Manage Messages, Manage Channels, and Manage Roles.');
  }
}

export async function setUpTickets(guild, user, options) {
  checkTickets(guild);
  const { section, channel, fresh } = await setupTicketSection(guild, options);
  await logEvent(guild, {
    title: fresh ? 'Ticket system set up' : 'Ticket system updated',
    color: COLORS.ticket,
    user,
    fields: [
      { name: 'Channel', value: `${channel}`, inline: true },
      { name: 'Handled by', value: options.staffRoleId ? `<@&${options.staffRoleId}>` : 'Admins only', inline: true },
      { name: 'Archive seen by', value: archiveText(ticketSettings(guild.id)), inline: true },
      { name: 'Types', value: options.types.join(', ').slice(0, 1024) },
    ],
  });
  return { section, channel };
}

/** The ticket options a server has, or the defaults: for /setup full, and to fill the panel's forms. */
const ticketDefaults = (guild) => {
  const saved = ticketSettings(guild.id);
  return {
    staffRoleId: saved?.staffRoleId ?? null,
    // A server that chose admins only (null) keeps it: in a plan, null means High Staff.
    archiveRoleId: saved && Object.hasOwn(saved, 'archiveRoleId') ? (saved.archiveRoleId ?? 'none') : undefined,
    queueChannelId: saved?.queueChannelId ?? null,
    pingStaff: saved?.pingStaff ?? false,
    types: ticketTypes(saved),
  };
};

export async function setUpStats(guild, user, picks) {
  if (off('ENABLE_STAT_CHANNELS')) refuse("Server stats are turned off in the bot's .env.");
  if (!guild.members.me.permissions.has(BOT_NEEDS_FOR_STATS)) refuse('For server stats I need: View Channels, Manage Channels, and Connect.');
  const { added, skipped } = await addStats(guild, picks);
  await logEvent(guild, { title: 'Server stats set up', color: COLORS.info, user, fields: [{ name: 'Added', value: String(added), inline: true }] });
  return { added, skipped };
}

export async function setUpTempVoice(guild, user) {
  if (off('ENABLE_TEMP_VOICE')) refuse("Temporary voice channels are turned off in the bot's .env.");
  if (!guild.members.me.permissions.has(TEMP_VOICE_NEEDS)) {
    refuse('For temporary voice channels I need: View Channels, Connect, Send Messages, Embed Links, Manage Channels, Manage Roles, and Move Members.');
  }
  const result = await setupTempVoice(guild);
  await logEvent(guild, { title: 'Temporary voice channels set up', color: COLORS.info, user, fields: [{ name: 'Join channel', value: `${result.hub}`, inline: true }] });
  return result;
}

/**
 * The High Staff, Moderator, Staff, Bot and Member roles. `by` is who asked (a GuildMember, or 'owner'). With
 * autoAssign, everyone already here gets theirs in the background, and the log says when that's done.
 */
export async function setUpRoles(guild, user, { autoAssign, by }) {
  const result = await buildRoles(guild, { autoAssign, by });
  const { member, bot } = result.roles;
  const started = result.autoAssign && assignEveryone(guild, (given) =>
    given && logEvent(guild, { title: 'Server roles given out', color: COLORS.info, user, description: `${given} member(s) already here got ${member} or ${bot}.` }),
  );
  await logEvent(guild, {
    title: result.made.length ? 'Server roles set up' : 'Server roles checked',
    color: COLORS.info,
    user,
    fields: [
      { name: 'Roles', value: ROLES.map(({ key }) => `${result.roles[key]}`).join(' '), inline: true },
      { name: 'Made now', value: result.made.length ? result.made.map((r) => `${r}`).join(' ') : 'None', inline: true },
      { name: 'On join', value: result.autoAssign ? `${member}, or ${bot} for bots` : 'Nothing', inline: true },
      ...(result.notes.length ? [{ name: 'Notes', value: result.notes.join('\n').slice(0, 1024) }] : []),
    ],
  });
  return { ...result, assigning: Boolean(started) };
}

/** One line on what setUpRoles did, for /setup and the panel. */
export function rolesSummary({ roles, made, notes, autoAssign, assigning }) {
  const { member, bot } = roles;
  const kept = ROLES.map(({ key }) => roles[key]).filter((r) => !made.includes(r));
  const summary = [
    made.length ? `made ${made.map((r) => `${r}`).join(', ')}` : null,
    kept.length ? `kept ${kept.map((r) => `${r}`).join(', ')} as ${kept.length === 1 ? 'it was' : 'they were'}` : null,
    autoAssign ? `new members get ${member} and bots get ${bot}${assigning ? '; giving them to everyone already here now' : ''}` : null,
  ].filter(Boolean).join('; ');
  // Each note is a sentence of its own. Like the other parts' summaries, this ends without a full stop: whoever shows it adds one.
  return [summary, ...notes.map((n) => n.replace(/\.$/, ''))].join('. ');
}

/**
 * The staff section, seen by `staffRoleId`, or else by High Staff, Moderator and Staff from the roles setup.
 * With `logs`, #staff-bot-logs also becomes the log channel if the server has none (logging turned off on
 * purpose stays off).
 */
export async function setUpStaff(guild, user, { staffRoleId, by, logs }) {
  const chosen = staffRoleId && guild.roles.cache.get(staffRoleId);
  if (staffRoleId && !chosen) refuse("That staff role doesn't exist anymore.");
  const result = await buildStaffSection(guild, chosen ? [chosen] : teamRolesOf(guild), by);
  const current = guildConfig.get(guild.id, {}).logChannelId;
  const logsHere = logs && current !== null && !guild.channels.cache.has(current);
  if (logsHere) await setLogChannel(guild, user, result.channels.logs);
  await logEvent(guild, {
    title: result.made ? 'Staff section set up' : 'Staff section checked',
    color: COLORS.info,
    user,
    fields: [
      { name: 'Category', value: result.category.name, inline: true },
      { name: 'Seen by', value: result.team.map((r) => `${r}`).join(' '), inline: true },
      { name: 'Made now', value: String(result.made), inline: true },
    ],
  });
  return { ...result, logsHere };
}

/** One line on what setUpStaff did. */
export function staffSummary({ category, channels, team, made, logsHere }) {
  const list = Object.values(channels).map((c) => `${c}`).join(', ');
  return `${list} in **${category.name}**, seen only by ${team.map((r) => `${r}`).join(', ')} and me${made ? '' : ' (all kept as they were, now staff-only)'}` +
    (logsHere ? `; logs go to ${channels.logs}` : '');
}

/**
 * The Information, Community and Voice channels and #community-updates, with the server settings Discord checks
 * before Community can be turned on. `by` is who asked (a GuildMember, or 'owner'); with `rulesMessage`, a new
 * #rules gets starter rules.
 */
export async function setUpCommunity(guild, user, { by, rulesMessage = true }) {
  const result = await buildCommunity(guild, { by, rulesMessage });
  await logEvent(guild, {
    title: result.made.length ? 'Community channels set up' : 'Community channels checked',
    color: COLORS.info,
    user,
    fields: [
      { name: 'Made now', value: (result.made.map((c) => `${c}`).join(' ') || 'None').slice(0, 1024) },
      { name: 'Settings changed', value: (result.changed.join('\n') || 'None').slice(0, 1024) },
      ...(result.notes.length ? [{ name: 'Notes', value: result.notes.join('\n').slice(0, 1024) }] : []),
    ],
  });
  return result;
}

/** One line on what setUpCommunity did. */
export function communitySummary({ channels, made, kept, changed, notes, communityOn, rulesPosted }) {
  const summary = [
    made.length ? `made ${made.map((c) => `${c}`).join(', ')}` : null,
    kept.length ? `used ${kept.map((c) => `${c}`).join(', ')}, already here` : null,
    rulesPosted ? `starter rules posted in ${channels.rules}, for the team to change` : null,
    changed.length ? changed.join('; ') : "the server's settings already meet what Discord asks for Community",
  ].filter(Boolean).join('; ');
  const next = communityOn
    ? 'Community is on'
    : `Community isn't on yet: the server's owner turns it on in Server Settings → Enable Community, picking ${channels.rules} for rules and ${channels.updates} for Discord's updates`;
  // Like the other parts' summaries, this ends without a full stop: whoever shows it adds one.
  return [summary, ...notes.map((n) => n.replace(/\.$/, '')), next].join('. ');
}

/** Sets the log channel, or turns logging off. Logged before turning off and after turning on, so either way it's recorded. */
export async function setLogChannel(guild, user, channel) {
  if (channel && !channel.permissionsFor(guild.members.me).has(BOT_NEEDS_IN_LOG_CHANNEL)) {
    refuse(`I need View Channel, Send Messages, Embed Links, and Attach Files in ${channel} first.`);
  }
  const entry = { title: `Log channel ${channel ? `set to #${channel.name}` : 'turned off'}`, color: COLORS.info, user };
  if (!channel) await logEvent(guild, entry);
  guildConfig.set(guild.id, { ...guildConfig.get(guild.id, {}), logChannelId: channel?.id ?? null });
  if (channel) await logEvent(guild, entry);
}

/** The log channel there is, else the staff section's #staff-bot-logs, else a new staff-only one. */
export async function defaultLogChannel(guild, user) {
  const current = guild.channels.cache.get(guildConfig.get(guild.id, {}).logChannelId);
  if (current) return { channel: current, made: false };
  const staffLogs = guild.channels.cache.get(staffSection(guild.id)?.channelIds?.logs);
  if (staffLogs?.type === ChannelType.GuildText) {
    await setLogChannel(guild, user, staffLogs);
    return { channel: staffLogs, made: false, staff: true };
  }
  if (!guild.members.me.permissions.has([P.ManageChannels, P.ManageRoles, ...BOT_NEEDS_IN_LOG_CHANNEL])) refuse('For a log channel I need Manage Channels and Manage Roles.');
  const channel = await guild.channels.create({
    name: LOG_CHANNEL_NAME,
    type: ChannelType.GuildText,
    permissionOverwrites: [
      { id: guild.id, type: OverwriteType.Role, deny: [P.ViewChannel] },
      { id: guild.members.me.id, type: OverwriteType.Member, allow: BOT_NEEDS_IN_LOG_CHANNEL },
    ],
    reason: 'Log channel made by full setup',
  });
  await setLogChannel(guild, user, channel);
  return { channel, made: true };
}

// ---------------------------------------------------------------------------
//   Full setup, its lock, and Full Reset
// ---------------------------------------------------------------------------

/** When this server's full setup ran, by whom and from where ('discord' or 'panel'), or null. */
export const fullSetupDone = (guildId) => guildConfig.get(guildId, {}).fullSetup ?? null;

/** Refuses when a full setup already ran here. */
function checkFullSetupUnlocked(guild) {
  const done = fullSetupDone(guild.id);
  if (!done) return;
  const when = new Date(done.at).toISOString().slice(0, 10);
  refuse(`Full setup already ran in this server (${when}, ${done.via === 'panel' ? 'from the control panel' : 'with /setup full'}). ` +
    "Change each part on its own, or use Full Reset in the control panel's Danger Zone to run it again.");
}

/** /setup full's plan: everything at its defaults. Parts left out of a plan are left as they are. */
export const defaultPlan = (guild) => ({
  roles: { autoAssign: true },
  staff: { staffRoleId: null },
  community: { rulesMessage: true },
  log: { mode: 'auto' },
  tickets: ticketDefaults(guild),
  tempVoice: true,
  stats: { types: ['members', 'bots'], roleIds: [] },
  security: true,
});

/**
 * Runs a full setup: every part in `plan`, one after another, then locks it. A part that can't be set up is
 * reported and the rest still run. `by` is who asked: a GuildMember, or 'owner'. Returns [{ name, ok, text }].
 *   roles:     { autoAssign } to make (or find) High Staff, Moderator, Staff, Bot and Member, or false to skip
 *   staff:     { staffRoleId (null: High Staff, Moderator and Staff) } to make the staff section, or false to skip
 *   community: { rulesMessage } to make the community channels and meet Discord's Community settings, or false to skip
 *   log:       { mode: 'auto' (keep the current one, else #staff-bot-logs, else make #bot-logs) | 'channel' (channelId) | 'off' }
 *   tickets:   { staffRoleId (null: Moderator, if there is one), archiveRoleId (null: High Staff, if there is one; 'none': admins only),
 *                queueChannelId, pingStaff, types } or false to skip
 *   tempVoice: true to set up, false to skip
 *   stats:     { types, roleIds } or false to skip
 *   security:  true to turn on the join alarm, mention guard, link filter, anti-nuke and backups
 *   levels:    { enabled, announce, message, xp } (panel only)
 *   wordFilter: true or false (panel only)
 */
export async function runFullSetup(guild, user, plan, via, by) {
  checkFullSetupUnlocked(guild);
  const parts = [];
  // Roles and the staff section first: the log channel and tickets can use them.
  if (plan.roles) parts.push(['Roles', async () => rolesSummary(await setUpRoles(guild, user, { autoAssign: Boolean(plan.roles.autoAssign), by }))]);
  if (plan.staff) parts.push(['Staff section', async () => staffSummary(await setUpStaff(guild, user, { staffRoleId: plan.staff.staffRoleId ?? null, by, logs: false }))]);
  // After the staff section, so #community-updates goes in it.
  if (plan.community) parts.push(['Community channels', async () => communitySummary(await setUpCommunity(guild, user, { by, rulesMessage: plan.community.rulesMessage !== false }))]);
  if (plan.log) {
    parts.push(['Log channel', async () => {
      if (plan.log.mode === 'off') {
        await setLogChannel(guild, user, null);
        return 'off';
      }
      if (plan.log.mode === 'channel') {
        const channel = guild.channels.cache.get(plan.log.channelId);
        if (channel?.type !== ChannelType.GuildText) refuse("That log channel doesn't exist anymore.");
        await setLogChannel(guild, user, channel);
        return `${channel}`;
      }
      const { channel, made, staff } = await defaultLogChannel(guild, user);
      return made ? `${channel}, made for staff only` : staff ? `${channel}, in the staff section` : `${channel}, kept as it was`;
    }]);
  }
  if (plan.wordFilter !== undefined) {
    parts.push(['Word filter', async () => {
      guildConfig.set(guild.id, { ...guildConfig.get(guild.id, {}), wordFilter: Boolean(plan.wordFilter) });
      return plan.wordFilter ? 'on' : 'off';
    }]);
  }
  if (plan.tickets) {
    parts.push(['Tickets', async () => {
      const { moderator, highStaff } = setUpRolesOf(guild);
      const options = {
        ...plan.tickets,
        staffRoleId: plan.tickets.staffRoleId ?? moderator?.id ?? null,
        archiveRoleId: plan.tickets.archiveRoleId === 'none' ? null : (plan.tickets.archiveRoleId ?? highStaff?.id ?? undefined),
      };
      const { channel } = await setUpTickets(guild, user, options);
      return `dropdown in ${channel} with ${options.types.length} type${options.types.length === 1 ? '' : 's'}; ` +
        `handled by ${options.staffRoleId ? `<@&${options.staffRoleId}>` : 'admins only'}; closed tickets seen by ${archiveText(ticketSettings(guild.id))}`;
    }]);
  }
  if (plan.tempVoice) parts.push(['Temporary voice', async () => `join ${(await setUpTempVoice(guild, user)).hub} to make a channel`]);
  if (plan.stats) {
    parts.push(['Server stats', async () => {
      const { skipped } = await setUpStats(guild, user, plan.stats);
      return `${statSettings(guild).stats.length} stat channel(s)${skipped ? `; ${skipped} didn't fit` : ''}`;
    }]);
  }
  if (plan.security) {
    parts.push(['Raid protection', async () => {
      if (off('ENABLE_SECURITY')) refuse("Raid protection is turned off in the bot's .env.");
      const { roleTop, botsTrusted } = await enableDefaultSecurity(guild);
      const bots = botsTrusted ? `; your ${botsTrusted} other bot${botsTrusted === 1 ? ' is' : 's are'} trusted, so anti-nuke leaves ${botsTrusted === 1 ? 'it' : 'them'} alone` : '';
      return `join alarm, mention guard, link filter, anti-nuke and backups on${bots}; more in the control panel's Security tab${roleTop ? '' : `. ⚠️ ${ROLE_HINT}`}`;
    }]);
  }
  if (plan.levels) {
    parts.push(['Levels', async () => {
      if (off('ENABLE_LEVELS')) refuse("Levels are turned off in the bot's .env.");
      saveLevelSettings(guild.id, plan.levels);
      return plan.levels.enabled === false ? 'off' : 'on';
    }]);
  }

  const results = [];
  for (const [name, run] of parts) {
    try {
      results.push({ name, ok: true, text: await run() });
    } catch (err) {
      if (!(err instanceof Refused)) console.error(`Full setup (${name}):`, err);
      results.push({ name, ok: false, text: err instanceof Refused ? err.message : 'something went wrong; set it up on its own.' });
    }
  }
  guildConfig.set(guild.id, { ...guildConfig.get(guild.id, {}), fullSetup: { at: Date.now(), by: { id: user.id, username: user.username }, via } });
  await logEvent(guild, {
    title: 'Full setup run',
    color: COLORS.info,
    user,
    description: results.map((r) => `${r.ok ? '✅' : '⚠️'} **${r.name}:** ${r.text}`).join('\n').slice(0, 4000),
  });
  return results;
}

/**
 * Undoes a full setup so it can run again. Removes what the bot builds (stat channels, temporary voice, the
 * ticket dropdown channel) and puts settings back to their defaults. Never touches ticket channels, the
 * archive, the log channel itself, the roles, the staff section, the community channels, or anyone's XP. Returns [{ name, text }].
 */
export async function fullReset(guild, user) {
  const results = [];
  const note = (name, text) => results.push({ name, text });
  await logEvent(guild, { title: 'Full Reset started', color: COLORS.info, user });

  if (statSettings(guild).stats.length) {
    await saveStatChannels(guild, []);
    note('Server stats', 'stat channels and their category removed');
  }
  if (tempVoiceSettings(guild.id)) {
    const { left } = await removeTempVoice(guild);
    note('Temporary voice', `join channel removed${left ? `; ${left} channel(s) in use disappear when they empty` : ''}`);
  }
  const tickets = ticketSettings(guild.id);
  if (tickets) {
    const open = allTickets(guild.id).filter((t) => t.status !== 'archived').length;
    if (open) {
      note('Tickets', `kept, because ${open} ticket(s) are still open; close them and reset again to remove the dropdown`);
    } else {
      await guild.channels.cache.get(tickets.channelId)?.delete('Full Reset').catch(() => {});
      const config = { ...guildConfig.get(guild.id, {}) };
      delete config.tickets;
      guildConfig.set(guild.id, config);
      note('Tickets', '"Create A Ticket" channel removed and ticket settings cleared; closed tickets stay in their archive');
    }
  }
  if (stopHandingOut(guild.id)) note('Roles', 'kept, with everyone who has them; new members no longer get one automatically');
  if (staffSection(guild.id)) note('Staff section', 'kept, with its history');
  if (communityOf(guild.id)) note('Community channels', "kept, with their history; the server's settings stay as they are");
  await resetSecurity(guild);
  note('Raid protection', 'every protection off and any lockdown lifted; backups are kept');
  saveLevelSettings(guild.id, { enabled: true, announce: 'here', message: null, xp: { ...XP_DEFAULTS }, rewards: {} });
  note('Levels', 'settings back to their defaults; everyone keeps their XP');

  const config = { ...guildConfig.get(guild.id, {}) };
  const hadLogs = Boolean(config.logChannelId);
  delete config.logChannelId;
  delete config.wordFilter;
  delete config.fullSetup;
  guildConfig.set(guild.id, config);
  note('Log channel', hadLogs ? 'turned off; the channel itself is kept' : 'was already off');
  note('Word filter', 'back on (the default)');
  note('Full setup', 'unlocked');
  return results;
}
