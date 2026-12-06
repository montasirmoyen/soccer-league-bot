const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const database = require('../db/database');
const constants = require('../config/constants');
const builderHelpers = require('../utils/builder-helpers');
const { buildPSLEmbed } = require('../utils/embed-helpers');
const {
  validateSheetContract,
  getContractData,
  getTeamSheetInfo,
  updatePlayerTeamInSheet,
  formatCurrency,
  formatBudgetChange,
  isPlayerAssignedToTeam,
} = require('../utils/spreadsheet-helpers');
const { getRobloxUserProfile } = require('../utils/roblox-helpers');
const { safeRoleRemove, safeFetchMember } = require('../utils/discord-helpers');
const {
  canManageTeam,
  canReleaseTeamMember,
  isLeagueAdmin,
  requireOfficialGuild,
} = require('../utils/validations');
const { updateTeamsRoster } = require('../utils/roster-updater');
const { logCommandResult, logValidationFailure } = require('../utils/log-helpers');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('release')
    .setDescription('Release a player / staff member from their team contract')
    .addUserOption((option) =>
      option
        .setName('player')
        .setDescription('Player to release')
        .setRequired(true),
    ),

  async execute(interaction) {
    if (!await requireOfficialGuild(interaction)) return;

    const targetUser = interaction.options.getUser('player');
    if (!targetUser) {
      return interaction.editReply({
        content: '❌ Could not resolve the selected player.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const targetMember = interaction.options.getMember('player')
      || await interaction.guild.members.fetch(targetUser.id).catch(() => null);
    if (!targetMember) {
      return interaction.editReply({
        content: `❌ <@${targetUser.id}> is not currently a member of this server.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    const displayName = targetMember.displayName || targetUser.globalName || targetUser.username;
    const userId = targetUser.id;

    if (targetUser.bot) {
      console.log(`⚠️ [VALIDATION] /release target ${displayName} (${userId}) is a bot; command terminated.`);
      return interaction.editReply({
        content: '❌ You cannot release a bot.',
        flags: MessageFlags.Ephemeral
      });
    }

    const activeContract = await database.getContractedTeam(userId);
    if (!activeContract) {
      await logValidationFailure(interaction, {
        title: 'Release Target Is Already a Free Agent',
        command: 'release',
        details: [{ label: 'Target', value: `**${displayName}** (\`${userId}\`)` }],
        terminalDetails: [{ label: 'Target', value: `${displayName} (${userId})` }],
        result: 'The selected player has no active contract; no release was performed.',
      });
      return interaction.editReply({
        content: `❌ **${displayName}** is already a free agent.`,
        flags: MessageFlags.Ephemeral
      });
    }

    const playerTeam = activeContract.teamName;
    let teamInfo = await database.getTeamInfo(playerTeam);
    const formattedTeamName = `**${builderHelpers.getFormattedTeamName(playerTeam)}**`;

    if (!canManageTeam(interaction.member, teamInfo)) {
      return interaction.editReply({
        content: `❌ You do not have permission to release players from ${formattedTeamName}.`,
        flags: MessageFlags.Ephemeral
      });
    }
    if (!canReleaseTeamMember(interaction.member, userId, teamInfo)) {
      await logValidationFailure(interaction, {
        title: 'Assistant Manager Cannot Release Manager',
        command: 'release',
        details: [
          { label: 'Player', value: `**${displayName}** (\`${userId}\`)` },
          { label: 'Team', value: formattedTeamName },
        ],
        terminalDetails: [
          { label: 'Player', value: `${displayName} (${userId})` },
          { label: 'Team', value: playerTeam },
        ],
        result: 'An assistant manager cannot release the team manager; no change was made.',
      });
      return interaction.editReply({
        content: `❌ An Assistant Manager cannot release the Manager of ${formattedTeamName}. Please contact league administration.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    const restrictedActions = await database.getPlayerRestrictedActions(userId);
    if (restrictedActions && restrictedActions.includes('RELEASES')) {
      await logValidationFailure(interaction, {
        title: 'Release Target Is Restricted',
        command: 'release',
        details: [
          { label: 'Target', value: `**${displayName}** (\`${userId}\`)` },
          { label: 'Team', value: formattedTeamName },
        ],
        terminalDetails: [
          { label: 'Target', value: `${displayName} (${userId})` },
          { label: 'Team', value: playerTeam },
        ],
        result: 'The selected player is restricted from being released; no change was made.',
      });
      return interaction.editReply({
        content: `❌ <@${userId}> is currently frozen from being released.`,
        flags: MessageFlags.Ephemeral
      });
    }

    try {
      if (userId === interaction.user.id && !isLeagueAdmin(interaction.member)) {
        return interaction.editReply({
          content: `❌ You cannot release yourself from ${formattedTeamName}.`,
          flags: MessageFlags.Ephemeral
        });
      }

      const robloxData = await getRobloxUserProfile(displayName);
      const sheetCheck = await validateSheetContract({
        interaction,
        command: 'release',
        playerRobloxId: robloxData?.id,
        playerDisplayName: displayName,
        userId,
        teamName: activeContract.teamName,
        formattedTeamName,
        logValidationFailure,
      });

      if (!sheetCheck.valid) return;

      const releaseResult = await database.withTeamBudgetLock(playerTeam, async ({ setBudgetSyncPending }) => {
        const [latestData, currentContract, latestTeamInfo, latestRestrictions] = await Promise.all([
          getContractData(robloxData.id, playerTeam),
          database.getContractedTeam(userId),
          database.getTeamInfo(playerTeam),
          database.getPlayerRestrictedActions(userId),
        ]);
        if (!latestData.player || !latestData.team
          || !Number.isFinite(latestData.player.totalWage)
          || latestData.player.totalWage < 0
          || !Number.isFinite(latestData.team.budget)) {
          throw new Error('Current player wage or team budget is unavailable; release was not committed.');
        }
        if (!isPlayerAssignedToTeam(latestData.player, playerTeam)) {
          return { released: false, reason: 'SHEET_TEAM_MISMATCH' };
        }
        if (!currentContract || currentContract.teamName !== playerTeam) {
          return { released: false, reason: 'CONTRACT_CHANGED' };
        }

        teamInfo = latestTeamInfo;
        if (latestRestrictions?.includes('RELEASES')) {
          return { released: false, reason: 'RESTRICTED' };
        }
        if (!canManageTeam(interaction.member, teamInfo)) {
          return { released: false, reason: 'PERMISSION_CHANGED' };
        }
        if (!canReleaseTeamMember(interaction.member, userId, teamInfo)) {
          return { released: false, reason: 'HIERARCHY_CHANGED' };
        }

        const isManager = teamInfo?.manager === userId;
        const isAssistant = teamInfo?.assistantManager === userId;
        const isStaff = isManager || isAssistant;
        const staffRole = isManager ? 'manager' : 'assistant';
        const globalStaffRoleId = isManager ? constants.MANAGER_ROLE_ID : constants.ASSISTANT_MANAGER_ROLE_ID;
        const teamBudget = latestData.team.budget;

        await setBudgetSyncPending(true);
        const release = await database.releasePlayer(userId);
        if (release.deletedCount !== 1) {
          await setBudgetSyncPending(false);
          return { released: false, reason: 'CONTRACT_CHANGED' };
        }
        if (isStaff) {
          const updatedInfo = await database.appointStaff(playerTeam, null, staffRole);
          if (!updatedInfo) throw new Error('Staff position could not be cleared after release.');
          teamInfo = updatedInfo;
        }

        const sheetWrite = await updatePlayerTeamInSheet(robloxData.id, 'F/A', 'PLAYER', playerTeam);
        let newBudget = null;
        let budgetVerified = false;
        if (sheetWrite.success) {
          try {
            const updatedTeam = await getTeamSheetInfo(playerTeam);
            if (!Number.isFinite(updatedTeam?.budget)) {
              throw new Error(`Updated budget for ${playerTeam} could not be read from the Squadsheets.`);
            }
            newBudget = updatedTeam.budget;
            await setBudgetSyncPending(false);
            budgetVerified = true;
          } catch (error) {
            await logCommandResult(interaction, {
              type: 'error',
              title: 'Release Completed With Budget Verification Failure',
              command: 'release',
              details: [
                { label: 'Player', value: `**${displayName}** (\`${userId}\`)` },
                { label: 'Team', value: formattedTeamName },
              ],
              result: 'The Playersheet row was updated, but the resulting team budget could not be verified. The team budget is locked pending staff reconciliation.',
              terminalResult: `Release recorded for ${userId}; budget verification failed for ${playerTeam}.`,
              error,
            });
          }
        }

        return {
          released: true,
          isStaff,
          staffRole,
          globalStaffRoleId,
          teamBudget,
          newBudget,
          budgetVerified,
          sheetWrite,
        };
      });

      if (!releaseResult.released) {
        if (releaseResult.reason === 'HIERARCHY_CHANGED') {
          await logValidationFailure(interaction, {
            title: 'Release Blocked By Management Hierarchy',
            command: 'release',
            details: [
              { label: 'Player', value: `**${displayName}** (\`${userId}\`)` },
              { label: 'Team', value: formattedTeamName },
            ],
            terminalDetails: [
              { label: 'Player', value: `${displayName} (${userId})` },
              { label: 'Team', value: playerTeam },
            ],
            result: 'The player became the team manager while the release was processing; no change was made.',
          });
        }
        const failureMessage = releaseResult.reason === 'RESTRICTED'
          ? `❌ <@${userId}> is currently frozen from being released.`
          : releaseResult.reason === 'PERMISSION_CHANGED'
            ? `❌ You no longer have permission to release players from ${formattedTeamName}.`
            : releaseResult.reason === 'HIERARCHY_CHANGED'
              ? `❌ An Assistant Manager cannot release the Manager of ${formattedTeamName}. Please contact league administration.`
            : releaseResult.reason === 'SHEET_TEAM_MISMATCH'
              ? `❌ ${displayName} is not listed under ${formattedTeamName} in the Playersheet. No release or budget change was made. Contact staff to reconcile the records.`
              : '⚠️ This player’s contract changed while the release was processing. Refresh and try again.';
        return interaction.editReply({
          content: failureMessage,
          flags: MessageFlags.Ephemeral,
        });
      }

      const {
        isStaff,
        staffRole,
        globalStaffRoleId,
        teamBudget,
        newBudget,
        budgetVerified,
        sheetWrite,
      } = releaseResult;
      const staffRoleName = staffRole === 'manager' ? 'Manager' : 'Assistant Manager';
      if (!budgetVerified && !sheetWrite.success) {
        await logCommandResult(interaction, {
          type: 'error',
          title: 'Release Completed With Spreadsheet Sync Failure',
          command: 'release',
          details: [
            { label: 'Player', value: `**${displayName}** (\`${userId}\`)` },
            { label: 'Team', value: formattedTeamName },
            { label: 'Team Budget', value: formatBudgetChange(teamBudget, newBudget, false) },
          ],
          result: 'MongoDB recorded the release, but the Playersheet update failed. The team budget is locked pending staff reconciliation.',
          terminalResult: `Release recorded for ${userId}; Sheets sync failed for ${playerTeam}.`,
        });
      }
      await logCommandResult(interaction, {
        command: 'release',
        title: isStaff ? 'Staff Member Released' : 'Player Released',
        details: [
          { label: 'Player', value: `**${displayName}** (\`${userId}\`)`, terminalValue: `${displayName} (${userId})` },
          { label: 'Team', value: `**${builderHelpers.getFormattedTeamName(playerTeam)}**`, terminalValue: playerTeam },
          { label: 'Team Budget', value: formatBudgetChange(teamBudget, newBudget, budgetVerified), terminalValue: formatBudgetChange(teamBudget, newBudget, budgetVerified) },
          ...(isStaff ? [{ label: 'Staff Position Cleared', value: `\`${staffRoleName}\``, terminalValue: staffRoleName }] : []),
        ],
        result: isStaff
          ? `The player was released from **${builderHelpers.getFormattedTeamName(playerTeam)}** and their ${staffRoleName} position was cleared.`
          : `The player was released from **${builderHelpers.getFormattedTeamName(playerTeam)}**.`,
      });

      const releasedText = `✅ **${displayName}** has been released from ${formattedTeamName}`
      const remainingBudget = budgetVerified
        ? `The team budget has been updated from ${formatCurrency(teamBudget)} to ${formatCurrency(newBudget)}.`
        : 'The release was saved, but the updated team budget could not be confirmed. Staff have been notified.';

      await interaction.editReply({
        content: isStaff
          ? `${releasedText} and their **${staffRoleName}** position has been cleared. ${remainingBudget}`
          : `${releasedText}. ${remainingBudget}`,
        flags: MessageFlags.Ephemeral
      });

      (async () => {
        try {
          const fetchedMember = await safeFetchMember(interaction.guild, userId);
          if (fetchedMember) {
            const rolesToRemove = [teamInfo.roleId];
            if (isStaff) rolesToRemove.push(globalStaffRoleId);

            const roleRemovalResults = await Promise.all(rolesToRemove.map((rId) => safeRoleRemove(fetchedMember, rId)));
            const failedRoleIds = rolesToRemove.filter((_, index) => !roleRemovalResults[index]);
            if (failedRoleIds.length) {
              await logCommandResult(interaction, {
                type: 'error',
                title: 'Release Completed With Role Cleanup Issues',
                command: 'release',
                details: [
                  { label: 'Player', value: `**${displayName}** (\`${userId}\`)`, terminalValue: `${displayName} (${userId})` },
                  { label: 'Team', value: `**${builderHelpers.getFormattedTeamName(playerTeam)}**`, terminalValue: playerTeam },
                  { label: 'Failed Role IDs', value: failedRoleIds.map(roleId => `\`${roleId}\``).join(', '), terminalValue: failedRoleIds.join(', ') },
                ],
                result: 'The release was completed, but one or more Discord roles could not be removed. Manual cleanup may be required.',
                terminalResult: `Release role cleanup failed for ${failedRoleIds.length} role(s).`,
              });
            }
            console.log(
              `[release.js] Stripped ${rolesToRemove.length} role(s) from ${userId}` +
              (isStaff ? ` (including ${staffRoleName} role).` : '.')
            );
          }

          const [updatedTeamInfo, teamCapacity, role] = await Promise.all([
            database.getTeamInfo(playerTeam),
            builderHelpers.getDisplayedPlayersAmount(playerTeam),
            builderHelpers.getTeamRole(interaction.client, playerTeam),
          ]);

          const releaseChannel = await interaction.client.channels
            .fetch(constants.RELEASES_CHANNEL_ID)
            .catch(async (error) => {
              await logCommandResult(interaction, {
                type: 'error',
                title: 'Release Announcement Could Not Be Posted',
                command: 'release',
                details: [
                  { label: 'Player', value: `**${displayName}** (\`${userId}\`)`, terminalValue: `${displayName} (${userId})` },
                  { label: 'Team', value: `**${builderHelpers.getFormattedTeamName(playerTeam)}**`, terminalValue: playerTeam },
                ],
                result: 'The player release succeeded, but the public announcement channel could not be reached.',
                terminalResult: 'Release channel fetch failed after the database release.',
                error,
              });
              return null;
            });
          if (releaseChannel) {
            const releaseEmbed = buildPSLEmbed(interaction.client, role?.color || constants.DEFAULT_EMBED_COLOR)
              .setTitle(`${formattedTeamName} Official Release`)
              .setThumbnail(targetUser.displayAvatarURL({ dynamic: true }))
              .addFields([
                {
                  name: isStaff ? 'Staff Released' : 'Player Released',
                  value: isStaff
                    ? `**${displayName}** has been released from ${formattedTeamName} and their **${staffRoleName}** badge has been revoked. They are now a Free Agent. 📋`
                    : `**${displayName}** has been released from ${formattedTeamName} and is now a Free Agent. 📋`,
                },
                {
                  name: 'Team Capacity',
                  value: `**${teamCapacity}**`,
                },
                {
                  name: 'Team Budget',
                  value: formatBudgetChange(teamBudget, newBudget, budgetVerified),
                },
                ...(!sheetWrite.success
                  ? [{ name: 'Spreadsheet Sync', value: 'Pending staff reconciliation.' }]
                  : []),
              ]);

            const mentions = [
              `<@${userId}>`,
              updatedTeamInfo?.manager ? `<@${updatedTeamInfo.manager}>` : null,
              updatedTeamInfo?.assistantManager ? `<@${updatedTeamInfo.assistantManager}>` : null,
            ]
              .filter(Boolean)
              .join(' ');

            await releaseChannel.send({ content: mentions, embeds: [releaseEmbed] }).catch(async (error) => {
              await logCommandResult(interaction, {
                type: 'error',
                title: 'Release Announcement Could Not Be Posted',
                command: 'release',
                details: [
                  { label: 'Player', value: `**${displayName}** (\`${userId}\`)`, terminalValue: `${displayName} (${userId})` },
                  { label: 'Team', value: `**${builderHelpers.getFormattedTeamName(playerTeam)}**`, terminalValue: playerTeam },
                ],
                result: 'The player release succeeded, but the public announcement could not be sent.',
                terminalResult: 'Release announcement send failed after the database release.',
                error,
              });
            });
          }

          await updateTeamsRoster(interaction.client);
        } catch (backgroundError) {
          await logCommandResult(interaction, {
            type: 'error',
            title: 'Release Follow-Up Failed',
            command: 'release',
            details: [
              { label: 'Player', value: `**${displayName}** (\`${userId}\`)`, terminalValue: `${displayName} (${userId})` },
              { label: 'Team', value: `**${builderHelpers.getFormattedTeamName(playerTeam)}**`, terminalValue: playerTeam },
            ],
            result: 'The player release succeeded, but a follow-up cleanup or roster update failed. Manual review may be required.',
            terminalResult: 'Release follow-up failed.',
            error: backgroundError,
          });
        }
      })();

    } catch (error) {
      await logCommandResult(interaction, {
        type: 'error',
        title: 'Release Command Failed',
        command: 'release',
        details: [
          { label: 'Player', value: `**${displayName}** (\`${userId}\`)`, terminalValue: `${displayName} (${userId})` },
          ...(activeContract ? [{
            label: 'Team',
            value: `**${builderHelpers.getFormattedTeamName(activeContract.teamName)}**`,
            terminalValue: activeContract.teamName,
          }] : []),
        ],
        result: 'The release command failed unexpectedly. Verify the player’s contract and team state before retrying.',
        terminalResult: 'Release command failed.',
        error,
      });
      if (!interaction.replied) {
        interaction.editReply({
          content: '❌ An unexpected error occurred during release.',
          flags: MessageFlags.Ephemeral
        });
      }
    }
  },
};