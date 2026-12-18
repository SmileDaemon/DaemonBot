import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { MESSAGE_LINK, defaultColor } from '../utils/parse.js';

const MAX_QUOTES_PER_MESSAGE = 3;
const READ = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];

/**
 * Whether everyone who can see `here` can also read `source`, so a quote shows nobody anything new. A link to a
 * staff channel posted in a public one stays just a link. Checking each viewer needs the whole member list.
 */
function quotableHere(source, here) {
  const { guild } = here;
  if (source.id === here.id || source.permissionsFor(guild.roles.everyone)?.has(READ)) return true;
  if (here.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel)) return false;
  if (guild.members.cache.size < guild.memberCount || guild.memberCount > 10_000) return false;
  return guild.members.cache.every((m) => !here.permissionsFor(m)?.has(PermissionFlagsBits.ViewChannel) || source.permissionsFor(m)?.has(READ));
}

/** When someone posts a link to a message in the same server, reply with a preview of that message. */
export async function handleMessageQuotes(message) {
  if (message.author.bot || !message.inGuild()) return;

  const links = [...message.content.matchAll(MESSAGE_LINK)]
    .filter(([, guildId]) => guildId === message.guild.id)
    .slice(0, MAX_QUOTES_PER_MESSAGE);
  if (!links.length) return;

  const embeds = [];
  const buttons = [];
  for (const [, , channelId, messageId] of links) {
    const channel = await message.guild.channels.fetch(channelId).catch(() => null);
    // Only quote from channels the poster can read, and only where it shows nobody something they couldn't read.
    if (!channel?.isTextBased() || !channel.permissionsFor(message.member)?.has(READ)) continue;
    if (!quotableHere(channel, message.channel)) continue;
    if (!channel.permissionsFor(message.guild.members.me)?.has(READ)) continue;

    const quoted = await channel.messages.fetch(messageId).catch(() => null);
    if (!quoted) continue;

    const image = quoted.attachments.find((a) => a.contentType?.startsWith('image/'));
    const embed = new EmbedBuilder()
      .setAuthor({ name: quoted.member?.displayName ?? quoted.author.username, iconURL: quoted.author.displayAvatarURL() })
      .setDescription(quoted.content.slice(0, 4000) || (quoted.embeds.length ? '*[embed]*' : '*[no text]*'))
      .setColor(quoted.member?.displayColor || defaultColor)
      .setFooter({ text: `#${channel.name}` })
      .setTimestamp(quoted.createdAt);
    if (image) embed.setImage(image.url);

    embeds.push(embed);
    buttons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Jump to message').setURL(quoted.url));
  }

  if (!embeds.length) return;
  await message.reply({
    embeds,
    components: [new ActionRowBuilder().addComponents(buttons)],
    allowedMentions: { repliedUser: false },
  });
}
