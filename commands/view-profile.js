const { SlashCommandBuilder, MessageFlags } = require('discord.js')
const { buildPSLEmbed } = require('../utils/embed-helpers');
const {
    getFormattedTeamName,
    getDisplayedPlayerContractsAmount,
    getDisplayedPlayerDemandsAmount,
    getTeamRole } = require('../utils/builder-helpers');
const { getPlayerSheetInfo, formatCurrency } = require('../utils/spreadsheet-helpers');
const { getRobloxUserProfile } = require('../utils/roblox-helpers');
const actions = require('../config/actions').actions;
const constants = require('../config/constants');
const database = require('../db/database');
const { logCommandResult } = require('../utils/log-helpers');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('view-profile')
        .setDescription('View a player\'s profile information')
        .addUserOption((option) =>
            option
                .setName('player')
                .setDescription('Player to view profile')
                .setRequired(true)
        ),

    async execute(interaction) {
        const targetUser = interaction.options.getUser('player');
        if (!targetUser) {
            return interaction.editReply({ content: '❌ Could not resolve the selected player.', flags: MessageFlags.Ephemeral });
        }

        const targetMember = interaction.options.getMember('player')
            || await interaction.guild?.members.fetch(targetUser.id).catch(() => null);
        if (!targetMember) {
            return interaction.editReply({
                content: `❌ <@${targetUser.id}> is not currently a member of this server.`,
                flags: MessageFlags.Ephemeral,
            });
        }

        if (targetUser.bot) {
            console.log(`⚠️ [VALIDATION] /view-profile target ${targetUser.tag} (${targetUser.id}) is a bot; command terminated.`);
            return interaction.editReply({ content: '❌ You cannot view a bot\'s profile.', flags: MessageFlags.Ephemeral });
        }

        const displayName = targetMember.displayName || targetUser.globalName || targetUser.username;
        const userTag = targetUser.tag;
        const userId = targetUser.id;
        const contract = await database.getContractedTeam(userId);
        const teamRole = await getTeamRole(interaction.client, contract?.teamName);

        const profileEmbed = buildPSLEmbed(interaction.client, teamRole?.color || constants.DEFAULT_EMBED_COLOR);
        profileEmbed.setTitle(`**${displayName}**'s Official Profile`);
        profileEmbed.setThumbnail(targetUser.displayAvatarURL());

        try {
            const teamName = contract ? contract.teamName : 'None';
            const [
                formattedTeamName,
                displayedContractsCount,
                displayedDemandsCount,
                activeRestrictions,
                robloxData,
            ] = await Promise.all([
                getFormattedTeamName(teamName),
                getDisplayedPlayerContractsAmount(userId),
                getDisplayedPlayerDemandsAmount(userId),
                database.getPlayerRestrictedActions(userId),
                getRobloxUserProfile(displayName),
            ]);
            let sheetInfo = null;
            let sheetReadFailed = false;
            if (robloxData?.id) {
                try {
                    sheetInfo = await getPlayerSheetInfo(robloxData.id);
                } catch (sheetError) {
                    sheetReadFailed = true;
                    await logCommandResult(interaction, {
                        type: 'error',
                        title: 'Player Profile Sheets Lookup Failed',
                        command: 'view-profile',
                        details: [{ label: 'Target', value: `**${displayName}** (\`${userId}\`)`, terminalValue: `${displayName} (${userId})` }],
                        result: 'The profile was displayed, but Google Sheets data could not be retrieved.',
                        terminalResult: 'Player profile Sheets lookup failed.',
                        error: sheetError,
                    });
                }
            }

            const unavailableValue = sheetReadFailed ? '**Unavailable (Sheets error)**' : '**N/A**';
            const playerOver = sheetInfo ? `**${sheetInfo.ovr}**` : unavailableValue;
            const playerClass = sheetInfo ? `**${sheetInfo.class}**` : unavailableValue;
            const playerWage = sheetInfo
                ? `**${formatCurrency(sheetInfo.totalWage)}**`
                : unavailableValue;

            profileEmbed.addFields(
                { name: 'Player Name', value: `**${displayName}** (${userTag})`, inline: false },
                { name: 'Current Team', value: `**${formattedTeamName}**`, inline: true },
                { name: 'OVR', value: playerOver, inline: true },
                { name: 'Class', value: playerClass, inline: true },
                { name: 'Wage', value: playerWage, inline: true },
                { name: 'Individual Contracts', value: `**${displayedContractsCount}**`, inline: true },
                { name: 'Demands', value: `**${displayedDemandsCount}**`, inline: true },
            );

            const activeRestrictionsField = activeRestrictions.length > 0
                ? activeRestrictions.map(activeRestriction => `**${actions[activeRestriction].NAME}**`).join('\n')
                : '🏴 **None**';

            profileEmbed.addFields({ name: 'Active Restrictions', value: activeRestrictionsField, inline: false });


            return interaction.editReply({ embeds: [profileEmbed], flags: MessageFlags.Ephemeral });

        } catch (error) {
            await logCommandResult(interaction, {
                type: 'error',
                title: 'Player Profile Lookup Failed',
                command: 'view-profile',
                details: [{ label: 'Target', value: `**${displayName}** (\`${userId}\`)`, terminalValue: `${displayName} (${userId})` }],
                result: 'The player profile could not be retrieved.',
                terminalResult: 'Player profile lookup failed.',
                error,
            });
            return interaction.editReply({ content: '❌ Error fetching player profile.', flags: MessageFlags.Ephemeral });
        }
    }
}