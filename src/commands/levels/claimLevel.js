import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { CLAIM_SOURCES, startClaim } from '../../features/levelClaims.js';

export default {
  data: new SlashCommandBuilder()
    .setName('claim-level')
    .setDescription('Bring your level over from another level bot (MEE6, Tatsu or Amari), once')
    .addStringOption((o) =>
      o
        .setName('from')
        .setDescription('Which bot (default: the one in this server)')
        .addChoices(...Object.entries(CLAIM_SOURCES).map(([value, name]) => ({ name, value }))),
    )
    .setContexts(InteractionContextType.Guild),

  execute: startClaim,
};
