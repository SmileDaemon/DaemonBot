import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  EmbedBuilder,
  Events,
  PermissionFlagsBits,
} from 'discord.js';
import { COLORS, logEvent } from '../utils/logging.js';
import { defaultColor } from '../utils/parse.js';
import { refuse, Refused } from '../utils/refused.js';
import { activityStats, gameStats, guildConfig, voiceStats, warnings } from '../utils/store.js';
import { defaultLogChannel, setLogChannel } from './fullSetup.js';

// A server that adds the bot has to accept the Terms of Service and Privacy Policy, in the control panel,
// before it can be set up. Until then its commands and the panel's changes are locked. Declining makes the
// bot leave. Servers the bot was already in when this started have to accept too, but get GRACE_DAYS from
// being told (in their log channel) before they lock the same way; nothing changes for them until then.

const REQUIRED_SINCE = Date.parse('2026-11-03T06:00:00Z');
const DAY = 24 * 60 * 60_000;
const GRACE_DAYS = 14;
const REMIND_BEFORE_MS = 3 * DAY;
const P = PermissionFlagsBits;

const termsOf = (guildId) => guildConfig.get(guildId, {}).terms ?? null;
function saveTerms(guildId, terms) {
  guildConfig.set(guildId, { ...guildConfig.get(guildId, {}), terms });
}

/**
 * Servers whose records here go back before the terms were required: activity, voice or game time first counted,
 * or a warning given, before then. Worked out once, on first use: anything recorded from now on is dated after
 * the cutoff, so the answer can't change while the bot runs.
 */
let historyBefore = null;
function serversWithHistory() {
  if (historyBefore) return historyBefore;
  const found = new Set();
  const early = (at) => typeof at === 'number' && at < REQUIRED_SINCE;
  for (const guildId of activityStats.keys()) {
    if (Object.values(activityStats.get(guildId, {})).some((r) => early(r?.first))) found.add(guildId);
  }
  for (const guildId of warnings.keys()) {
    if (Object.values(warnings.get(guildId, {})).some((list) => Array.isArray(list) && list.some((w) => early(w?.at)))) found.add(guildId);
  }
  for (const userId of gameStats.keys()) {
    for (const [guildId, games] of Object.entries(gameStats.get(userId, {}).guilds ?? {})) {
      if (Object.values(games ?? {}).some((g) => early(g?.first))) found.add(guildId);
    }
  }
  for (const userId of voiceStats.keys()) {
    for (const rec of Object.values(voiceStats.get(userId, {}).channels ?? {})) if (rec?.guildId && early(rec.first)) found.add(rec.guildId);
  }
  historyBefore = found;
  return found;
}

/**
 * A server the bot was in before accepting the terms was required: it gets a grace period instead of the welcome.
 * Judged by the server's history, not only the bot's join date, so a server that removed the bot and added it
 * back (or added the new application) keeps the grace period it was promised: it counts if the bot joined
 * before the cutoff, its grace period has already started, or the bot's records for it go back before then.
 */
function joinedBefore(guild) {
  if ((guild.members.me?.joinedTimestamp ?? Date.now()) < REQUIRED_SINCE) return true;
  if (termsOf(guild.id)?.graceUntil) return true;
  return serversWithHistory().has(guild.id);
}
/** Whether someone has accepted both documents for this server. */
export const termsAccepted = (guildId) => Boolean(termsOf(guildId)?.acceptedAt);

/** Whether a server is locked until it accepts: a new one straight away, an older one once its grace period is over. */
export function termsLocked(guild) {
  const terms = termsOf(guild.id);
  if (terms?.acceptedAt) return false;
  if (!joinedBefore(guild)) return true;
  return Boolean(terms?.graceUntil) && Date.now() >= terms.graceUntil;
}

/**
 * For the control panel. `accepted` is false only while the server is locked (the worker locks the panel to its
 * terms page on that); `required` is true until someone accepts, which during a grace period is while
 * `accepted` is still true. `graceUntil` is when an older server locks, or null.
 */
export function termsStatus(guild) {
  const terms = termsOf(guild.id);
  return {
    accepted: !termsLocked(guild),
    required: !terms?.acceptedAt,
    graceUntil: !terms?.acceptedAt && joinedBefore(guild) ? terms?.graceUntil ?? null : null,
    acceptedAt: terms?.acceptedAt ?? null,
    by: terms?.by ?? null,
    logChannelSet: Boolean(guildConfig.get(guild.id, {}).logChannelId),
  };
}

/** Where the bot's link sends people: the worker passes it on to the panel's terms page for this server. */
const termsUrl = (guildId) => (process.env.PANEL_URL ? `${process.env.PANEL_URL.replace(/\/+$/, '')}/terms/${guildId}` : null);
export const LOCKED_MESSAGE = "This server hasn't accepted DaemonBot's Terms of Service and Privacy Policy yet. Someone with Manage Server can read and accept them in the control panel; until then the bot can't be set up.";

// ---------------------------------------------------------------------------
//   The steps: pick a log channel, then go to the panel to accept
// ---------------------------------------------------------------------------

function welcomeMessage(guild) {
  return {
    embeds: [
      new EmbedBuilder()
        .setTitle(`Thanks for adding DaemonBot to ${guild.name}!`)
        .setColor(defaultColor)
        .setDescription(
          "Let's get started. **Step 1:** pick the channel where I should post logs and alerts, or let me make a staff-only #bot-logs.\n\n" +
            '**Step 2:** read and accept the Terms of Service and Privacy Policy in the control panel. Until then, I can\'t be set up.\n\n' +
            'Only members with **Manage Server** can do this.',
        ),
    ],
    components: [
      new ActionRowBuilder().addComponents(
        new ChannelSelectMenuBuilder().setCustomId('setup:welcome:log').setPlaceholder('Pick the log channel').addChannelTypes(ChannelType.GuildText),
      ),
      new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('setup:welcome:make').setLabel('Make #bot-logs for me').setEmoji('🛠️').setStyle(ButtonStyle.Secondary)),
    ],
  };
}

function termsPrompt(guild) {
  const url = termsUrl(guild.id);
  return {
    embeds: [
      new EmbedBuilder()
        .setTitle('One more step: the Terms of Service and Privacy Policy')
        .setColor(COLORS.info)
        .setDescription(
          `Before ${guild.name} can use DaemonBot, someone with Manage Server needs to read and accept the Terms of Service and Privacy Policy in the control panel. ` +
            "Sign in with Discord, scroll through each one, and choose **Agree** or **Decline**. Declining either one makes the bot leave the server.\n\n" +
            (url ? 'Use the button below.' : "Open the control panel and pick this server; you'll land on them."),
        ),
    ],
    components: url ? [new ActionRowBuilder().addComponents(new ButtonBuilder().setLabel('Read and accept').setEmoji('📜').setStyle(ButtonStyle.Link).setURL(url))] : [],
  };
}

/** Where the bot can talk on arrival: the server's system channel, or the first text channel it can post in. */
function arrivalChannel(guild) {
  const can = (c) => c?.type === ChannelType.GuildText && c.permissionsFor(guild.members.me)?.has([P.ViewChannel, P.SendMessages, P.EmbedLinks]);
  if (can(guild.systemChannel)) return guild.systemChannel;
  return guild.channels.cache.filter(can).sort((a, b) => a.rawPosition - b.rawPosition).first() ?? null;
}

/** The welcome: asks for a log channel, or goes straight to the terms if one is set. Falls back to messaging the owner. */
async function welcome(guild) {
  if (guildConfig.get(guild.id, {}).logChannelId) return promptForTerms(guild);
  const channel = arrivalChannel(guild);
  if (channel) {
    const message = await channel.send(welcomeMessage(guild)).catch(() => null);
    if (message) return saveTerms(guild.id, { ...termsOf(guild.id), welcomeChannelId: channel.id, welcomeMessageId: message.id });
  }
  // Nowhere to post: the owner gets the link, and can pick a log channel later.
  const owner = await guild.fetchOwner().catch(() => null);
  await owner?.send(termsPrompt(guild)).catch(() => {});
  saveTerms(guild.id, { ...termsOf(guild.id), welcomeChannelId: null, welcomeMessageId: null, ownerMessaged: true });
}

async function promptForTerms(guild) {
  const channel = guild.channels.cache.get(guildConfig.get(guild.id, {}).logChannelId);
  const message = await channel?.send(termsPrompt(guild)).catch(() => null);
  saveTerms(guild.id, { ...termsOf(guild.id), promptChannelId: channel?.id ?? null, promptMessageId: message?.id ?? null });
}

/** Step 1 done: the log channel (picked, or made with `channel` null) is set, the welcome says so, and the terms prompt goes there. */
async function setWelcomeLogChannel(guild, user, channel) {
  if (!termsLocked(guild)) refuse('This server is already set up to use the bot. Change the log channel with `/setup logs`.');
  const logChannel = channel ? (await setLogChannel(guild, user, channel), channel) : (await defaultLogChannel(guild, user)).channel;
  const terms = termsOf(guild.id);
  const welcomeMsg = await guild.channels.cache.get(terms?.welcomeChannelId)?.messages.fetch(terms.welcomeMessageId).catch(() => null);
  await welcomeMsg
    ?.edit({
      embeds: [new EmbedBuilder().setTitle('Log channel set').setColor(COLORS.join).setDescription(`Logs and alerts go to ${logChannel}. Head there for the last step: the Terms of Service and Privacy Policy.`)],
      components: [],
    })
    .catch(() => {});
  await promptForTerms(guild);
  return logChannel;
}

/** Records that someone accepted both documents for this server, which unlocks it. */
export async function acceptTerms(guild, user, via) {
  if (termsAccepted(guild.id)) return false;
  const terms = termsOf(guild.id);
  const older = joinedBefore(guild);
  saveTerms(guild.id, { acceptedAt: Date.now(), by: { id: user.id, username: user.username }, via });
  const next = older ? 'Nothing else to do; everything carries on as before.' : 'The bot is unlocked: run `/setup full`, or set things up in the control panel.';
  const prompt = await guild.channels.cache.get(terms?.promptChannelId)?.messages.fetch(terms.promptMessageId).catch(() => null);
  await prompt?.edit({ embeds: [new EmbedBuilder().setTitle('Terms accepted').setColor(COLORS.join).setDescription(`${user.username} accepted the Terms of Service and Privacy Policy. ${next}`)], components: [] }).catch(() => {});
  await logEvent(guild, { title: 'Terms of Service and Privacy Policy accepted', color: COLORS.join, description: `By ${user.username} (${user.id}), in the ${via === 'panel' ? 'control panel' : 'server'}. ${older ? 'Nothing else changes.' : 'Everything can be set up now.'}` });
  return true;
}

// ---------------------------------------------------------------------------
//   Servers that added the bot before the terms: told, reminded, then locked
// ---------------------------------------------------------------------------

const when = (ms) => `<t:${Math.floor(ms / 1000)}:F> (<t:${Math.floor(ms / 1000)}:R>)`;

function graceMessage(guild, stage, graceUntil) {
  const url = termsUrl(guild.id);
  const text = {
    notice:
      `DaemonBot now asks every server to accept its Terms of Service and Privacy Policy, including servers like ${guild.name} that added it before they were introduced. ` +
      `Someone with Manage Server can read and accept them in the control panel by **${when(graceUntil)}**. Nothing changes until then.\n\n` +
      "If they haven't been accepted by then, the bot's commands and the control panel lock until they are. Declining either one makes the bot leave the server.",
    reminder: `A reminder: ${guild.name} has until **${when(graceUntil)}** to accept DaemonBot's Terms of Service and Privacy Policy in the control panel. After that, the bot's commands and the control panel lock until someone does.`,
    locked: `${guild.name} didn't accept DaemonBot's Terms of Service and Privacy Policy in time, so the bot's commands and the control panel are locked. Everything else keeps running. Someone with Manage Server can read and accept them in the control panel to unlock it.`,
  }[stage];
  return {
    embeds: [
      new EmbedBuilder()
        .setTitle(stage === 'locked' ? 'DaemonBot is locked until the terms are accepted' : 'Please accept the Terms of Service and Privacy Policy')
        .setColor(stage === 'locked' ? COLORS.leave : COLORS.info)
        .setDescription(text + (url ? '' : "\n\nOpen the control panel and pick this server; you'll land on them.")),
    ],
    components: url ? [new ActionRowBuilder().addComponents(new ButtonBuilder().setLabel('Read and accept').setEmoji('📜').setStyle(ButtonStyle.Link).setURL(url))] : [],
  };
}

/** Posts a grace period message in the log channel, or where the bot can talk, or to the owner. Returns where it went. */
async function postGraceMessage(guild, message) {
  const log = guild.channels.cache.get(guildConfig.get(guild.id, {}).logChannelId);
  const canPost = log?.permissionsFor(guild.members.me)?.has([P.ViewChannel, P.SendMessages, P.EmbedLinks]);
  for (const channel of [canPost ? log : null, arrivalChannel(guild)]) {
    const sent = await channel?.send(message).catch(() => null);
    if (sent) return { promptChannelId: channel.id, promptMessageId: sent.id };
  }
  const owner = await guild.fetchOwner().catch(() => null);
  await owner?.send(message).catch(() => {});
  return { promptChannelId: null, promptMessageId: null, ownerMessaged: true };
}

/**
 * One step of an older server's grace period, run at start-up and every hour: tells it (which starts the
 * GRACE_DAYS), reminds it REMIND_BEFORE_MS before the end, and says so when it locks. Each happens once.
 */
async function checkGrace(guild) {
  if (!joinedBefore(guild)) return;
  const terms = termsOf(guild.id) ?? {};
  if (terms.acceptedAt) return;
  const now = Date.now();
  let stage;
  let next;
  if (!terms.graceUntil) [stage, next] = ['notice', { graceUntil: now + GRACE_DAYS * DAY, noticeAt: now }];
  else if (now < terms.graceUntil && terms.graceUntil - now <= REMIND_BEFORE_MS && !terms.remindedAt) [stage, next] = ['reminder', { remindedAt: now }];
  else if (now >= terms.graceUntil && !terms.lockedAt) [stage, next] = ['locked', { lockedAt: now }];
  else return;
  // Saved before posting, so a message that can't be delivered isn't retried every hour.
  const graceUntil = next.graceUntil ?? terms.graceUntil;
  saveTerms(guild.id, { ...terms, ...next });
  const where = await postGraceMessage(guild, graceMessage(guild, stage, graceUntil));
  saveTerms(guild.id, { ...termsOf(guild.id), ...where });
}

/** Someone declined: says why, then leaves the server. */
export async function declineTerms(guild, user, which) {
  const reason = `${user.username} declined the ${which === 'privacy' ? 'Privacy Policy' : 'Terms of Service'}, so DaemonBot is leaving the server. You can add it again any time.`;
  await logEvent(guild, { title: 'Terms declined', color: COLORS.leave, description: reason }).catch(() => {});
  const owner = await guild.fetchOwner().catch(() => null);
  if (owner && owner.id !== user.id) await owner.send(`DaemonBot left **${guild.name}**: ${reason}`).catch(() => {});
  setTimeout(() => guild.leave().catch((err) => console.error(`Couldn't leave ${guild.id}:`, err.message)), 2_000).unref?.();
}

// ---------------------------------------------------------------------------
//   The welcome's menu and button (custom IDs "setup:welcome:<log|make>"), and when to welcome
// ---------------------------------------------------------------------------

export async function handleWelcome(interaction) {
  if (!interaction.memberPermissions?.has(P.ManageGuild)) {
    return interaction.reply({ content: 'Only members with Manage Server can do this.', flags: 64 });
  }
  await interaction.deferReply({ flags: 64 });
  try {
    const channel = interaction.isChannelSelectMenu() ? interaction.channels.first() : null;
    const logChannel = await setWelcomeLogChannel(interaction.guild, interaction.user, channel);
    await interaction.editReply({ content: `Logs will go to ${logChannel}. The last step is waiting there.` });
  } catch (err) {
    if (!(err instanceof Refused)) console.error('Welcome log channel:', err);
    await interaction.editReply({ content: err instanceof Refused ? err.message : 'Something went wrong. Check I can post in that channel.' });
  }
}

export function registerTerms(client) {
  client.on(Events.GuildCreate, (guild) => {
    if (!client.isReady()) return;
    // An older server adding the bot back gets its grace period (or carries on with it) rather than the welcome.
    if (joinedBefore(guild)) checkGrace(guild).catch((err) => console.error(`Terms grace period (${guild.id}):`, err.message));
    else if (termsLocked(guild)) welcome(guild).catch((err) => console.error(`Welcome (${guild.id}):`, err.message));
  });
  const graceTick = async () => {
    for (const guild of client.guilds.cache.values()) await checkGrace(guild).catch((err) => console.error(`Terms grace period (${guild.id}):`, err.message));
  };
  // Servers that added the bot while it was offline, or before this ran, get their welcome now; older ones
  // start (or carry on with) their grace period.
  client.once(Events.ClientReady, async () => {
    for (const guild of client.guilds.cache.values()) {
      const terms = termsOf(guild.id);
      if (!joinedBefore(guild) && termsLocked(guild) && !terms?.welcomeMessageId && !terms?.promptMessageId && !terms?.ownerMessaged) await welcome(guild).catch(() => {});
    }
    await graceTick();
    setInterval(graceTick, 60 * 60_000).unref();
  });
}
