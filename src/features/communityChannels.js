import { ChannelType, EmbedBuilder, GuildDefaultMessageNotifications, GuildExplicitContentFilter, GuildVerificationLevel, OverwriteType } from 'discord.js';
import { defaultColor } from '../utils/parse.js';
import { refuse } from '../utils/refused.js';
import { guildConfig } from '../utils/store.js';
import { joinGateOf, underAttack } from './security.js';
import { makeStaffOnly, sectionOverwrites, staffSection, teamRolesOf } from './serverRoles.js';

// The channels a community server usually has, made by /setup community, full setup and the control panel,
// and the server settings Discord checks before a server can turn Community on. A channel that's already here
// (saved, set in the server's settings, or with the same name) is used rather than made twice, and only
// someone who could change it themselves may have it used. Server settings are only ever made stricter.
// Turning Community on is left to the server's owner, in Server Settings: it means accepting Discord's
// Community Guidelines for the server. Saved per server:
//   config.community = { categoryIds: { info, community, voice }, channelIds: { [key]: id }, rulesMessageId }

const TEXT = ChannelType.GuildText;
const VOICE = ChannelType.GuildVoice;
const ANNOUNCEMENT = ChannelType.GuildAnnouncement;

const CATEGORIES = [
  { key: 'info', name: 'Information', top: true },
  { key: 'community', name: 'Community' },
  { key: 'voice', name: 'Voice' },
];
/**
 * The channels, in order. Information channels are read-only for members (the team and the bot post there).
 * #community-updates is where Discord sends news for moderators, so only the team sees it; it goes in the
 * staff section when there is one.
 */
const CHANNELS = [
  { key: 'welcome', name: 'welcome', category: 'info', type: TEXT, readOnly: true, topic: 'Welcome! Start here.' },
  { key: 'rules', name: 'rules', category: 'info', type: TEXT, readOnly: true, topic: "The server's rules. Read them before you post." },
  { key: 'announcements', name: 'announcements', category: 'info', type: TEXT, readOnly: true, topic: 'News from the team.' },
  { key: 'faq', name: 'faq', category: 'info', type: TEXT, readOnly: true, topic: 'Questions people often ask, answered.' },
  { key: 'general', name: 'general', category: 'community', type: TEXT, topic: 'Chat about anything.' },
  { key: 'introductions', name: 'introductions', category: 'community', type: TEXT, topic: 'New here? Say hello and tell us about yourself.' },
  { key: 'media', name: 'media', category: 'community', type: TEXT, topic: 'Pictures, clips and links worth sharing.' },
  { key: 'offTopic', name: 'off-topic', category: 'community', type: TEXT, topic: "Anything that doesn't fit anywhere else." },
  { key: 'suggestions', name: 'suggestions', category: 'community', type: TEXT, topic: 'Ideas to make the server better.' },
  { key: 'botCommands', name: 'bot-commands', category: 'community', type: TEXT, topic: 'Use bot commands here.' },
  { key: 'generalVoice', name: 'General', category: 'voice', type: VOICE },
  { key: 'afk', name: 'AFK', category: 'voice', type: VOICE },
  // Discord names the one it makes when Community is turned on "moderator-only".
  { key: 'updates', name: 'community-updates', also: ['moderator-only'], type: TEXT, staffOnly: true, topic: 'Updates from Discord for the team. Only staff see this.' },
];

// What info channels hold back from members, and what the team and the bot get there.
const READ_ONLY = ['SendMessages', 'SendMessagesInThreads', 'CreatePublicThreads', 'CreatePrivateThreads'];
const TEAM_IN_INFO = ['SendMessages', 'SendMessagesInThreads'];
const BOT_IN_INFO = ['ViewChannel', 'SendMessages', 'EmbedLinks', 'ReadMessageHistory'];
// The bot can only allow or deny in a channel what it has itself; #community-updates uses the staff section's.
const BOT_NEEDS = [
  'ViewChannel', 'SendMessages', 'SendMessagesInThreads', 'CreatePublicThreads', 'CreatePrivateThreads', 'EmbedLinks', 'AttachFiles',
  'ReadMessageHistory', 'Connect', 'Speak', 'ManageChannels', 'ManageRoles',
];

// What Discord counts as moderation permissions on @everyone. It asks for them to be taken off before Community.
const EVERYONE_MODERATION = [
  'Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'ManageWebhooks', 'ManageGuildExpressions', 'ManageEvents',
  'ManageThreads', 'ManageMessages', 'MentionEveryone', 'KickMembers', 'BanMembers', 'ModerateMembers', 'ManageNicknames',
  'MuteMembers', 'DeafenMembers', 'MoveMembers', 'ViewAuditLog',
];
const LABELS = {
  Administrator: 'Administrator', ManageGuild: 'Manage Server', ManageRoles: 'Manage Roles', ManageChannels: 'Manage Channels',
  ManageWebhooks: 'Manage Webhooks', ManageGuildExpressions: 'Manage Expressions', ManageEvents: 'Manage Events',
  ManageThreads: 'Manage Threads', ManageMessages: 'Manage Messages', MentionEveryone: 'Mention @everyone, @here and All Roles',
  KickMembers: 'Kick Members', BanMembers: 'Ban Members', ModerateMembers: 'Timeout Members', ManageNicknames: 'Manage Nicknames',
  MuteMembers: 'Mute Members', DeafenMembers: 'Deafen Members', MoveMembers: 'Move Members', ViewAuditLog: 'View Audit Log',
};

const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();
const listOf = (items) => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items[0] ?? '');

/** The community setup's categories, channels and rules message, or null before it's set up. */
export const communityOf = (guildId) => guildConfig.get(guildId, {}).community ?? null;

/** Whether the server can have announcement channels: Discord only allows them once Community is on. */
const announcementsAllowed = (guild) => guild.features.includes('COMMUNITY') || guild.features.includes('NEWS');

/** The channel to use for each part: saved, set in the server's settings, or with the same name and type. */
function findChannel(guild, def, saved) {
  const types = def.key === 'announcements' ? [TEXT, ANNOUNCEMENT] : [def.type];
  const fits = (c) => Boolean(c) && types.includes(c.type);
  const set = { rules: guild.rulesChannel, updates: guild.publicUpdatesChannel, afk: guild.afkChannel }[def.key];
  if (fits(set)) return set;
  const kept = guild.channels.cache.get(saved.channelIds?.[def.key]);
  if (fits(kept)) return kept;
  return guild.channels.cache.find((c) => fits(c) && [def.name, ...(def.also ?? [])].some((n) => sameName(c.name, n))) ?? null;
}

function findCategory(guild, def, saved) {
  const kept = guild.channels.cache.get(saved.categoryIds?.[def.key]);
  if (kept?.type === ChannelType.GuildCategory) return kept;
  return guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && sameName(c.name, def.name)) ?? null;
}

/** Overwrites listed more than once for the same role or member, combined; a later one wins where they differ. */
function merged(list) {
  const byId = new Map();
  for (const o of list) {
    const now = byId.get(o.id) ?? { id: o.id, type: o.type, allow: [], deny: [] };
    const allow = o.allow ?? [];
    const deny = o.deny ?? [];
    now.allow = [...new Set([...now.allow.filter((p) => !deny.includes(p)), ...allow])];
    now.deny = [...new Set([...now.deny.filter((p) => !allow.includes(p)), ...deny])];
    byId.set(o.id, now);
  }
  return [...byId.values()];
}

/**
 * A category's role overwrites, for a new channel in it to start from, as a channel made in Discord does: a
 * category the server keeps hidden (from @everyone, or until people verify) mustn't get an open channel in it.
 * Only what the bot may set itself; members' own overwrites are left out (one who has left can't have any).
 */
function fromCategory(guild, category) {
  const me = guild.members.me.permissions;
  return [...(category?.permissionOverwrites?.cache?.values() ?? [])]
    .filter((o) => o.type === OverwriteType.Role)
    .map((o) => ({ id: o.id, type: o.type, allow: o.allow.toArray().filter((p) => me.has(p)), deny: o.deny.toArray().filter((p) => me.has(p)) }));
}

/** The team's roles: High Staff, Moderator and Staff from the roles setup, and any the staff section was given. */
function teamOf(guild) {
  const section = (staffSection(guild.id)?.roleIds ?? []).map((id) => guild.roles.cache.get(id)).filter(Boolean);
  return [...new Map([...teamRolesOf(guild), ...section].map((r) => [r.id, r])).values()];
}

/**
 * What every new channel starts with. With the join gate up, members see the channels once they pass it: the
 * bot's own gate hides the whole server from @everyone already, so new channels follow it as they are; a gate
 * with the server's own role gets that role here, and @everyone is kept out.
 */
function baseOverwrites(guild) {
  const gate = joinGateOf(guild.id);
  const own = guildConfig.get(guild.id, {}).security?.gate?.mode === 'manual';
  if (!gate.up || !own) return [];
  return [
    { id: guild.id, type: OverwriteType.Role, deny: ['ViewChannel'] },
    { id: gate.roleId, type: OverwriteType.Role, allow: ['ViewChannel'] },
  ];
}

function overwritesFor(guild, def, team, category) {
  const base = [...fromCategory(guild, category), ...baseOverwrites(guild)];
  if (!def.readOnly) return merged(base);
  return merged([
    ...base,
    { id: guild.id, type: OverwriteType.Role, deny: READ_ONLY },
    ...team.map((role) => ({ id: role.id, type: OverwriteType.Role, allow: TEAM_IN_INFO })),
    { id: guild.members.me.id, type: OverwriteType.Member, allow: BOT_IN_INFO },
  ]);
}

/**
 * DaemonBot's Privacy Policy, through the worker (which knows where the panel is published), or null without one.
 * The terms ask servers to tell members the bot is in use; the starter rules do that for them.
 */
const privacyUrl = () => (process.env.PANEL_URL ? `${process.env.PANEL_URL.replace(/\/+$/, '')}/privacy` : null);

/** A starter set of rules, posted as an embed the team can change with Apps → Edit Embed. */
function rulesMessage(channels) {
  const commands = channels.botCommands ? ` Bot commands go in ${channels.botCommands}.` : '';
  const privacy = privacyUrl();
  return {
    embeds: [
      new EmbedBuilder()
        .setTitle('Server rules')
        .setColor(defaultColor)
        .setDescription(
          [
            '**1. Be respectful.** No harassment, hate speech, slurs or personal attacks.',
            '**2. Keep it safe for everyone.** No sexual, gory or shocking content.',
            '**3. No spam.** No message floods, mass mentions, or advertising without the team\'s permission.',
            `**4. Use the right channel.** Keep each topic where it belongs.${commands}`,
            "**5. Respect privacy.** Don't share anyone's personal information.",
            '**6. Listen to the team.** If something is wrong, tell the team rather than arguing in chat.',
            "**7. Follow Discord's rules.** Everyone here must follow Discord's [Terms of Service](https://discord.com/terms) and [Community Guidelines](https://discord.com/guidelines).",
            ...(privacy ? [`This server uses DaemonBot. See its [Privacy Policy](${privacy}) for what it keeps and your choices.`] : []),
          ].join('\n\n'),
        )
        .setFooter({ text: 'The team can change these: right-click this message → Apps → Edit Embed.' }),
    ],
  };
}

/**
 * Whether the server meets each of the settings Discord checks before it can turn Community on (the channels
 * are checked by whether the setup has them): for the control panel and the reply.
 */
function settingsChecklist(guild) {
  return {
    verification: guild.verificationLevel >= GuildVerificationLevel.Low,
    contentFilter: guild.explicitContentFilter === GuildExplicitContentFilter.AllMembers,
    notifications: guild.defaultMessageNotifications === GuildDefaultMessageNotifications.OnlyMentions,
    everyone: !guild.roles.everyone.permissions.any(EVERYONE_MODERATION),
  };
}

/** For the control panel: what's set up (IDs that no longer exist as null), the checklist, and whether Community is on. */
export function communityStatus(guild) {
  const saved = communityOf(guild.id);
  const channel = (id) => (id && guild.channels.cache.has(id) ? id : null);
  const rules = findChannel(guild, CHANNELS.find((c) => c.key === 'rules'), saved ?? {});
  const updates = findChannel(guild, CHANNELS.find((c) => c.key === 'updates'), saved ?? {});
  return {
    community: saved && {
      categoryIds: Object.fromEntries(CATEGORIES.map((c) => [c.key, channel(saved.categoryIds?.[c.key])])),
      channelIds: Object.fromEntries(CHANNELS.map((c) => [c.key, channel(saved.channelIds?.[c.key])])),
      rulesMessageId: saved.rulesMessageId ?? null,
    },
    checklist: { ...settingsChecklist(guild), rulesChannel: Boolean(rules), updatesChannel: Boolean(updates) },
    communityOn: guild.features.includes('COMMUNITY'),
    names: Object.fromEntries(CHANNELS.map(({ key, name, type }) => [key, type === VOICE ? name : `#${name}`])),
  };
}

/** Runs one server settings change, noting what changed, or why it couldn't be. */
async function change(changed, notes, done, failed, run) {
  try {
    await run();
    changed.push(done);
  } catch {
    notes.push(failed);
  }
}

/**
 * Makes (or finds) the Information, Community and Voice channels and #community-updates, and makes the server
 * settings Discord checks for Community at least as strict as it asks. `by` is who asked: a GuildMember, or
 * 'owner' for the bot's owners. With `rulesMessage`, a new #rules gets a starter set of rules.
 * Returns { channels: { [key]: channel }, made: [channels], kept: [channels], changed: [text], notes: [text], communityOn, rulesPosted }.
 */
export async function buildCommunity(guild, { by, rulesMessage: postRules = true } = {}) {
  const me = guild.members.me;
  if (!me.permissions.has(BOT_NEEDS)) {
    refuse('For the community channels I need View Channels, Send Messages, Send Messages in Threads, Create Threads, Embed Links, Attach Files, Read Message History, Connect, Speak, Manage Channels, and Manage Roles.');
  }
  // A lockdown changes the server's settings and channels and puts them back when it ends, which this would get in the way of.
  if (underAttack(guild.id)) refuse('A raid or lockdown is on. Run this once it is over.');
  const unlimited = by === 'owner' || (Boolean(by) && by.id === guild.ownerId);
  const theirs = (p) => unlimited || Boolean(by?.permissions?.has(p));
  const saved = communityOf(guild.id) ?? {};
  const reason = 'Community channels made by setup';
  const team = teamOf(guild);

  const categories = Object.fromEntries(CATEGORIES.map((def) => [def.key, findCategory(guild, def, saved)]));
  const existing = Object.fromEntries(CHANNELS.map((def) => [def.key, findChannel(guild, def, saved)]));
  const needed = new Set(CHANNELS.filter((def) => !existing[def.key] && def.category).map((def) => def.category));
  // Channels that are already here are used as they are, apart from #community-updates (made staff-only) and
  // #announcements (made an announcement channel once Community is on). Either way, whoever asked must be
  // able to change each one themselves: see it, and have Manage Channels and Manage Permissions there.
  const reused = [...CATEGORIES.filter((def) => needed.has(def.key)).map((def) => categories[def.key]), ...Object.values(existing)].filter(Boolean);
  const mayUse = (c) => by === 'owner' || Boolean(by && c.permissionsFor(by)?.has(['ViewChannel', 'ManageChannels', 'ManageRoles']));
  const blocked = [...new Set(reused.filter((c) => !mayUse(c)))];
  if (blocked.length) {
    refuse(`Some of these channels are already here (${blocked.map((c) => c.name).join(', ')}). Using them for the community setup needs someone who can see them and has Manage Channels and Manage Permissions in them.`);
  }

  const made = [];
  const changed = [];
  const notes = [];
  for (const def of CATEGORIES) {
    if (categories[def.key] || !needed.has(def.key)) continue;
    categories[def.key] = await guild.channels.create({
      name: def.name, type: ChannelType.GuildCategory, permissionOverwrites: merged(baseOverwrites(guild)), ...(def.top ? { position: 0 } : {}), reason,
    });
  }

  const section = guild.channels.cache.get(staffSection(guild.id)?.categoryId);
  const channels = {};
  for (const def of CHANNELS) {
    let channel = existing[def.key];
    if (channel) {
      // Discord's updates for moderators go to the team only. One the server already set for them, or already
      // hid from @everyone, stays as it is.
      const open = !channel.permissionOverwrites.cache.get(guild.id)?.deny?.has('ViewChannel');
      if (def.staffOnly && open && channel.id !== guild.publicUpdatesChannel?.id) {
        await makeStaffOnly(channel, sectionOverwrites(guild, team), [], reason);
        changed.push(`${channel} is now staff-only`);
      }
      if (def.key === 'announcements' && channel.type === TEXT && announcementsAllowed(guild)) {
        await channel.setType(ANNOUNCEMENT, reason).then(
          () => changed.push(`${channel} is now an announcement channel, so other servers can follow it`),
          () => notes.push(`I couldn't make ${channel} an announcement channel; change its type in its settings`),
        );
      }
    } else {
      const type = def.key === 'announcements' && announcementsAllowed(guild) ? ANNOUNCEMENT : def.type;
      const parent = def.staffOnly ? section ?? null : categories[def.category];
      channel = await guild.channels.create({
        name: def.name,
        type,
        ...(parent ? { parent: parent.id } : {}),
        ...(def.topic && type !== VOICE ? { topic: def.topic } : {}),
        permissionOverwrites: def.staffOnly ? sectionOverwrites(guild, team) : overwritesFor(guild, def, team, parent),
        reason,
      });
      made.push(channel);
    }
    channels[def.key] = channel;
  }
  if (channels.announcements.type === TEXT && !announcementsAllowed(guild)) {
    notes.push(`${channels.announcements} is a text channel for now: Discord only allows announcement channels once Community is on. Run this again after that to change it`);
  }

  let rulesMessageId = saved.rulesMessageId ?? null;
  let rulesPosted = false;
  if (postRules && made.includes(channels.rules)) {
    const message = await channels.rules.send(rulesMessage(channels)).catch(() => null);
    if (message) [rulesMessageId, rulesPosted] = [message.id, true];
    else notes.push(`I couldn't post the starter rules in ${channels.rules}`);
  }

  // The server settings Discord checks. They're only ever made stricter, and only by someone who could change them.
  const communityOn = guild.features.includes('COMMUNITY');
  if (!me.permissions.has('ManageGuild') || !theirs('ManageGuild')) {
    notes.push(`I couldn't check the server's settings for Community: that needs Manage Server, which ${me.permissions.has('ManageGuild') ? "you don't" : "I don't"} have`);
  } else {
    const check = settingsChecklist(guild);
    if (!check.verification) {
      await change(changed, notes, 'members need a verified email before they can talk (verification level Low)', "I couldn't raise the verification level", () => guild.setVerificationLevel(GuildVerificationLevel.Low, reason));
    }
    if (!check.contentFilter) {
      await change(changed, notes, 'media from all members is checked for explicit content', "I couldn't change the explicit content filter", () => guild.setExplicitContentFilter(GuildExplicitContentFilter.AllMembers, reason));
    }
    if (!check.notifications) {
      await change(changed, notes, 'default notifications are mentions only', "I couldn't change the default notifications", () => guild.setDefaultMessageNotifications(GuildDefaultMessageNotifications.OnlyMentions, reason));
    }
    if (!guild.afkChannel) {
      await change(changed, notes, `${channels.afk} is the AFK channel`, `I couldn't make ${channels.afk} the AFK channel`, () => guild.setAFKChannel(channels.afk, reason));
    }
    if (communityOn && !guild.rulesChannel) {
      await change(changed, notes, `${channels.rules} is the rules channel`, `I couldn't make ${channels.rules} the rules channel`, () => guild.setRulesChannel(channels.rules, reason));
    }
    if (communityOn && !guild.publicUpdatesChannel) {
      await change(changed, notes, `Discord's updates go to ${channels.updates}`, `I couldn't send Discord's updates to ${channels.updates}`, () => guild.setPublicUpdatesChannel(channels.updates, reason));
    }
  }
  const everyone = guild.roles.everyone;
  const risky = EVERYONE_MODERATION.filter((p) => everyone.permissions.has(p));
  if (risky.length) {
    const names = listOf(risky.map((p) => LABELS[p]));
    if (!theirs('ManageRoles')) notes.push(`@everyone still has ${names}: taking that off needs Manage Roles, which you don't have`);
    else {
      await change(changed, notes, `@everyone no longer has ${names}`, `I couldn't take ${names} off @everyone; do it in Server Settings → Roles`, () => everyone.setPermissions(everyone.permissions.remove(risky), reason));
    }
  }

  guildConfig.set(guild.id, {
    ...guildConfig.get(guild.id, {}),
    community: {
      categoryIds: Object.fromEntries(CATEGORIES.map((def) => [def.key, categories[def.key]?.id ?? null])),
      channelIds: Object.fromEntries(Object.entries(channels).map(([key, c]) => [key, c.id])),
      rulesMessageId,
    },
  });
  const kept = CHANNELS.map((def) => channels[def.key]).filter((c) => !made.includes(c));
  return { channels, made, kept, changed, notes, communityOn, rulesPosted };
}
