const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const database = require('../db/database');
const builderHelpers = require('../utils/builder-helpers');
const { requireOfficialGuild } = require('../utils/validations')
const { getTeamSheetInfo, formatCurrency } = require('../utils/spreadsheet-helpers');
const { buildPSLEmbed, formatGuildMemberDisplay } = require('../utils/embed-helpers');
const { safeFetchMember } = require('../utils/discord-helpers')
const constants = require('../config/constants');
const { logCommandResult } = require('../utils/log-helpers');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('roster')
    .setDescription('Display the official roster of a team')
    .addStringOption((option) =>
      option
        .setName('team')
        .setDescription('Select the team')
        .setRequired(true)
        .addChoices(builderHelpers.getTeamChoices())
    ),

  async execute(interaction) {
    if (!await requireOfficialGuild(interaction)) return;

    const selectedTeam = interaction.options.getString('team');
    try {
      const sheetLookupPromise = getTeamSheetInfo(selectedTeam)
        .then((sheetInfo) => ({ sheetInfo }))
        .catch((error) => ({ sheetError: error }));
      const [teamInfo, contractedPlayers, role, sheetLookup] = await Promise.all([
        database.getTeamInfo(selectedTeam),
        database.getPlayersByTeam(selectedTeam),
        builderHelpers.getTeamRole(interaction.client, selectedTeam),
        sheetLookupPromise,
      ]);

      const rawIds = contractedPlayers.map(p => p.userId);
      if (teamInfo?.manager) rawIds.push(teamInfo.manager);
      if (teamInfo?.assistantManager) rawIds.push(teamInfo.assistantManager);

      const memberCollection = await safeFetchMember(interaction.guild, rawIds);

      const resolveDisplayName = async (id) => {
        if (!id) return '*Vacant*';

        const cleanId = String(id).replace(/\D/g, '');
        const cachedMember = memberCollection?.get(cleanId);
        if (cachedMember?.displayName) return `${cachedMember.displayName}`;

        return formatGuildMemberDisplay(interaction.guild, id);
      };

      const managerText = await resolveDisplayName(teamInfo?.manager);
      const assistantText = await resolveDisplayName(teamInfo?.assistantManager);
      const playerCapacity = `${contractedPlayers.length}/${constants.MAX_ROSTER_SIZE}`;

      const playerLines = await Promise.all(
        Array.from({ length: constants.MAX_ROSTER_SIZE }, async (_, i) =>
          contractedPlayers[i]
            ? `**P.:** ${await resolveDisplayName(contractedPlayers[i].userId)}`
            : '**P.:** *Vacant*'
        )
      );

      const formattedTeamName = `**${builderHelpers.getFormattedTeamName(selectedTeam)}**`;
      const sheetInfo = sheetLookup.sheetInfo || null;
      const sheetReadFailed = Boolean(sheetLookup.sheetError);
      if (sheetLookup.sheetError) {
        await logCommandResult(interaction, {
          type: 'error',
          title: 'Roster Sheets Lookup Failed',
          command: 'roster',
          details: [{ label: 'Team', value: `**${builderHelpers.getFormattedTeamName(selectedTeam)}**`, terminalValue: selectedTeam }],
          result: 'The roster was displayed, but the team budget could not be retrieved from Google Sheets.',
          terminalResult: `Sheets lookup failed for ${selectedTeam}.`,
          error: sheetLookup.sheetError,
        });
      }

      const teamBudget = sheetInfo && Number.isFinite(sheetInfo.budget)
        ? `**${formatCurrency(sheetInfo.budget)}**`
        : sheetReadFailed ? '**Unavailable (Sheets error)**' : '**N/A**';

      const rosterFields = [
        { name: '💰 Current Budget', value: `${teamBudget}`, inline: false },
        { name: '💼 Management', value: `**M.:** ${managerText}\n**A.M.:** ${assistantText}`, inline: false },
        { name: '⚽ Registered Players', value: `\`[${playerCapacity}]\`\n${playerLines.join('\n')}`, inline: false },
        { name: '🚨 Emergency Contracts', value: `**${teamInfo?.emergencyContractsUsed ?? 0}/${constants.MAX_EMERGENCY_CONTRACTS_PER_TEAM}** used`, inline: false },
      ];

      const rosterEmbed = buildPSLEmbed(interaction.client, role?.color || constants.DEFAULT_EMBED_COLOR)
        .setTitle(`${formattedTeamName} Official Roster`)
        .addFields(rosterFields);

      const response = await interaction.editReply({ embeds: [rosterEmbed], flags: MessageFlags.Ephemeral });
      await logCommandResult(interaction, {
        command: 'roster',
        title: 'Team Roster Displayed',
        details: [
          { label: 'Team', value: `**${builderHelpers.getFormattedTeamName(selectedTeam)}**`, terminalValue: selectedTeam },
        ],
        result: 'The official team roster was generated and displayed.',
        terminalResult: `Roster displayed for ${selectedTeam}.`,
      });

      return response;
    } catch (error) {
      await logCommandResult(interaction, {
        type: 'error',
        title: 'Team Roster Lookup Failed',
        command: 'roster',
        details: [
          { label: 'Team', value: `**${builderHelpers.getFormattedTeamName(selectedTeam)}**`, terminalValue: selectedTeam },
        ],
        result: 'The requested team roster could not be generated.',
        terminalResult: `Roster lookup failed for ${selectedTeam}.`,
        error,
      });
      return interaction.editReply({ content: '❌ Failed to generate team roster.', flags: MessageFlags.Ephemeral });
    }
  },
};
