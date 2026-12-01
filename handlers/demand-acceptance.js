const { ActionRowBuilder, ButtonBuilder, EmbedBuilder, MessageFlags } = require('discord.js');
const constants = require('../config/constants');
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
const { safeFetchMember, safeRoleRemove } = require('../utils/discord-helpers');
const { logError } = require('../utils/error-handler');
const { logCommandResult, logValidationFailure } = require('../utils/log-helpers');

const DECISION_ROLE_IDS = [
  constants.SENIOR_MODERATOR_ROLE_ID,
  constants.LEAD_MODERATOR_ROLE_ID,
  constants.SUPERVISOR_ROLE_ID,
  constants.OVERSEER_ROLE_ID,
  constants.CHAIRMAN_ROLE_ID
];

function markStateUncertain(message) {
  const error = new Error(message);
  error.stateMayHaveChanged = true;
  return error;
}

function parseDemandButton(customId) {
  const match = /^demand_(accept|reject)_(\d+)_(.+)$/.exec(customId);
  if (!match) return null;

  return {
    action: match[1],
    playerId: match[2],
    teamName: match[3].toUpperCase(),
  };
}

function isDemandButton(customId) {
  return Boolean(parseDemandButton(customId)) || ['accept_button', 'reject_button'].includes(customId);
}

function buildButtonRows(existingComponents = [], disabled) {
  return existingComponents.map((row) => {
    const newRow = new ActionRowBuilder();
    newRow.addComponents(
      row.components.map((component) => ButtonBuilder.from(component).setDisabled(disabled))
    );
    return newRow;
  });
}

function createDemandAcceptanceHandler(dependencies) {
  const {
    database,
    builderHelpers,
    updateTeamsRoster,
    withTimeout,
    timers,
    checkPlayerOperationConflict,
    recordPlayerOperation,
    clearPlayerOperation,
  } = dependencies;

  function hasDecisionPermission(member) {
    return DECISION_ROLE_IDS.some((roleId) => member?.roles?.cache?.has(roleId));
  }

  async function sendPlayerDM(client, playerId, embed) {
    try {
      const player = await client.users.fetch(playerId);
      await player.send({ embeds: [embed] });
      return true;
    } catch (error) {
      console.warn(`[demand-acceptance] Could not DM ${playerId}: ${error.message}`);
      return false;
    }
  }

  async function updateDemandRequest(interaction, decision, handlerDisplayName) {
    try {
      const embeds = interaction.message.embeds.map((embed, index) => {
        if (index !== 0) return EmbedBuilder.from(embed);

        return EmbedBuilder.from(embed).addFields(
          { name: 'Staff Responsible', value: handlerDisplayName }
        );
      });

      await interaction.message.edit({ embeds, components: [] });
      return true;
    } catch (error) {
      console.warn('[demand-acceptance] Could not update demand request:', error.message);
      return false;
    }
  }

  async function expireRequest(interaction, client, playerId, teamName, reason) {
    await database.clearPendingDemand(playerId, teamName);

    const formattedTeamName = `**${builderHelpers.getFormattedTeamName(teamName)}**`;
    const expirationEmbed = buildPSLEmbed(client, constants.WARNING_COLOR)
      .setTitle('⚠️ Demand Request Expired')
      .setDescription(
        `Your demand request for ${formattedTeamName} expired because ${reason}. ` +
        'You may submit a new request if you become eligible again.'
      );

    await sendPlayerDM(client, playerId, expirationEmbed);
    await interaction.editReply({
      content: '⚠️ This demand request expired because the player\'s contract status changed.',
      components: [],
    }).catch(console.warn);
  }

  async function validateRequest(playerId, teamName) {
    const [teamInfo, activeContract, demandsUsed] = await Promise.all([
      database.getTeamInfo(teamName),
      database.getContractedTeam(playerId),
      database.getPlayerDemandsCount(playerId),
    ]);

    if (!teamInfo) return { reason: 'the team no longer exists' };
    if (!activeContract) return { reason: 'the player no longer has an active contract' };
    if (activeContract.teamName !== teamName) return { reason: 'the player changed teams' };
    if (teamInfo.manager === playerId || teamInfo.assistantManager === playerId) {
      return { reason: 'the player is now a team manager or assistant manager' };
    }
    if (demandsUsed >= constants.MAX_DEMANDS_PER_PLAYER) {
      return { reason: 'the player has already used their demand' };
    }

    return { teamInfo, activeContract, demandsUsed };
  }

  async function postAcceptedDemand(client, player, member, teamName, demandsUsed, handlerDisplayName, budgetBefore, budgetAfter, sheetSynced) {
    const demandChannel = await client.channels.fetch(constants.DEMANDS_CHANNEL_ID).catch(() => null);
    if (!demandChannel?.isTextBased?.()) return false;

    const role = await builderHelpers.getTeamRole(client, teamName);
    const teamCapacity = await builderHelpers.getDisplayedPlayersAmount(teamName);
    const updatedTeamInfo = await database.getTeamInfo(teamName);
    const formattedTeamName = `**${builderHelpers.getFormattedTeamName(teamName)}**`;
    const displayName = member.displayName;
    const demandEmbed = buildPSLEmbed(client, role?.color || constants.DEFAULT_EMBED_COLOR)
      .setTitle(`${formattedTeamName} Official Demand`)
      .setThumbnail(player.displayAvatarURL({ dynamic: true }))
      .addFields([
        {
          name: 'Player Demanded Release',
          value: `**${displayName}** has been granted a demand from ${formattedTeamName} and is now a free agent. 📋`,
        },
        {
          name: 'Team Capacity',
          value: `**${teamCapacity}**`,
        },
        {
          name: 'Team Budget',
          value: formatBudgetChange(budgetBefore, budgetAfter, sheetSynced),
        },
        ...(!sheetSynced
          ? [{ name: 'Spreadsheet Sync', value: 'Pending staff reconciliation.' }]
          : []),
        {
          name: 'Demands Used',
          value: `**${demandsUsed}/${constants.MAX_DEMANDS_PER_PLAYER}**`,
        },
        {
          name: 'Staff Responsible',
          value: `**${handlerDisplayName}**`,
        },
      ]);

    const mentions = [
      updatedTeamInfo?.manager ? `<@${updatedTeamInfo.manager}>` : null,
      updatedTeamInfo?.assistantManager ? `<@${updatedTeamInfo.assistantManager}>` : null,
    ].filter(Boolean).join(' ');

    await demandChannel.send({ content: mentions, embeds: [demandEmbed] });
    return true;
  }

  async function processAccepted(interaction, client, playerId, teamName, player, handlerDisplayName) {
    const member = await safeFetchMember(interaction.guild, playerId);
    if (!member) throw new Error('Demandee could not be found in the guild.');

    const robloxData = await getRobloxUserProfile(member.displayName);
    const sheetCheck = await validateSheetContract({
      interaction,
      command: 'demand-review',
      playerRobloxId: robloxData?.id,
      playerDisplayName: member.displayName,
      userId: playerId,
      teamName,
      formattedTeamName: `**${builderHelpers.getFormattedTeamName(teamName)}**`,
      logValidationFailure,
    });

    if (!sheetCheck.valid) return false;

    const acceptance = await database.withTeamBudgetLock(teamName, async ({ setBudgetSyncPending }) => {
      const [latestData, currentContract, latestTeamInfo, latestDemandsUsed] = await Promise.all([
        getContractData(robloxData.id, teamName),
        database.getContractedTeam(playerId),
        database.getTeamInfo(teamName),
        database.getPlayerDemandsCount(playerId),
      ]);
      if (!latestData.player || !latestData.team
        || !Number.isFinite(latestData.player.totalWage)
        || latestData.player.totalWage < 0
        || !Number.isFinite(latestData.team.budget)) {
        throw new Error('Current player wage or team budget is unavailable; demand acceptance was not committed.');
      }
      if (!currentContract || currentContract.teamName !== teamName) {
        return { accepted: false };
      }
      if (!isPlayerAssignedToTeam(latestData.player, teamName)) {
        return { accepted: false, reason: 'SHEET_TEAM_MISMATCH' };
      }
      if (!latestTeamInfo
        || latestTeamInfo.manager === playerId
        || latestTeamInfo.assistantManager === playerId
        || latestDemandsUsed >= constants.MAX_DEMANDS_PER_PLAYER) {
        return { accepted: false };
      }

      const budgetBefore = latestData.team.budget;
      await setBudgetSyncPending(true);

      let release;
      try {
        release = await database.releasePlayer(playerId);
      } catch {
        throw markStateUncertain('MongoDB release status is uncertain; staff reconciliation is required.');
      }
      if (release.deletedCount !== 1) {
        await setBudgetSyncPending(false);
        return { accepted: false };
      }

      let updatedHistory;
      try {
        updatedHistory = await database.acceptPendingDemand(playerId, teamName);
      } catch {
        throw markStateUncertain('Demand history update status is uncertain; staff reconciliation is required.');
      }
      if (!updatedHistory) {
        try {
          const restoredContract = await database.contractPlayer(playerId, teamName, false);
          if (!restoredContract) {
            throw markStateUncertain('Pending demand could not be completed and the player contract could not be restored.');
          }
        } catch {
          throw markStateUncertain('Pending demand could not be completed and the player contract could not be restored.');
        }
        await setBudgetSyncPending(false);
        return { accepted: false };
      }

      const sheetWrite = await updatePlayerTeamInSheet(robloxData.id, 'F/A', undefined, teamName);
      let budgetAfter = null;
      let budgetVerified = false;
      if (sheetWrite.success) {
        try {
          const updatedTeam = await getTeamSheetInfo(teamName);
          if (!Number.isFinite(updatedTeam?.budget)) {
            throw new Error(`Updated budget for ${teamName} could not be read from the Squadsheets.`);
          }
          budgetAfter = updatedTeam.budget;
          await setBudgetSyncPending(false);
          budgetVerified = true;
        } catch (error) {
          await logError(error, client, {
            playerId,
            teamName,
            action: 'VERIFY_TEAM_BUDGET_AFTER_DEMAND_RELEASE',
          });
        }
      }

      return {
        accepted: true,
        updatedHistory,
        latestTeamInfo,
        budgetBefore,
        budgetAfter,
        budgetVerified,
        sheetWrite,
      };
    });

    if (!acceptance.accepted) {
      if (acceptance.reason === 'SHEET_TEAM_MISMATCH') {
        await logValidationFailure(interaction, {
          title: 'Demand Rejected: Playersheet Team Mismatch',
          command: 'demand-review',
          details: [
            { label: 'Player', value: `**${member.displayName}** (\`${playerId}\`)` },
            { label: 'Team', value: `**${builderHelpers.getFormattedTeamName(teamName)}**` },
          ],
          result: 'The player is not listed under this team in the Playersheet; no release or budget change was made.',
        });
        return { accepted: false, reason: 'SHEET_TEAM_MISMATCH' };
      }
      return false;
    }

    const {
      updatedHistory,
      latestTeamInfo,
      budgetBefore,
      budgetAfter,
      budgetVerified,
      sheetWrite,
    } = acceptance;
    const roleRemoved = latestTeamInfo?.roleId
      ? await safeRoleRemove(member, latestTeamInfo.roleId)
      : false;

    await logCommandResult(interaction, {
      command: 'demand-review',
      commandLabel: 'Demand review buttons',
      title: 'Demand Request Accepted',
      details: [
        { label: 'Player', value: `**${member.displayName}** (\`${playerId}\`)`, terminalValue: `${member.displayName} (${playerId})` },
        { label: 'Team', value: `**${builderHelpers.getFormattedTeamName(teamName)}**`, terminalValue: teamName },
        { label: 'Team Budget', value: formatBudgetChange(budgetBefore, budgetAfter, budgetVerified), terminalValue: formatBudgetChange(budgetBefore, budgetAfter, budgetVerified) },
        { label: 'Decision', value: 'Accepted', terminalValue: 'Accepted' },
        { label: 'Demands Used', value: `${updatedHistory.demandsUsed}/${constants.MAX_DEMANDS_PER_PLAYER}`, terminalValue: `${updatedHistory.demandsUsed}/${constants.MAX_DEMANDS_PER_PLAYER}` },
      ],
      result: `The demand request was accepted by **${handlerDisplayName}**. The player was released from **${builderHelpers.getFormattedTeamName(teamName)}**.`,
      terminalResult: `Demand accepted for ${member.displayName} (${playerId}) from ${teamName}.`,
    });

    if (!budgetVerified) {
      await logCommandResult(interaction, {
        type: 'error',
        title: 'Demand Accepted With Spreadsheet Sync Failure',
        command: 'demand-review',
        commandLabel: 'Demand review buttons',
        details: [
          { label: 'Player', value: `**${member.displayName}** (\`${playerId}\`)` },
          { label: 'Team', value: `**${builderHelpers.getFormattedTeamName(teamName)}**` },
          { label: 'Team Budget', value: formatBudgetChange(budgetBefore, budgetAfter, false) },
        ],
        result: 'MongoDB recorded the release, but the spreadsheet update or resulting budget could not be verified. The team budget is locked pending staff reconciliation.',
        terminalResult: `Demand release recorded for ${playerId}; budget sync requires reconciliation for ${teamName}.`,
      });
    }

    const formattedTeamName = `**${builderHelpers.getFormattedTeamName(teamName)}**`;
    const acceptanceEmbed = buildPSLEmbed(client, constants.SUCCESS_COLOR)
      .setTitle('✅ Demand Accepted')
      .setDescription(
        `Your demand request for ${formattedTeamName} was accepted. ` +
        'You have been released from your contract and are now a free agent.'
      )
      .addFields(
        { name: 'Staff Responsible', value: handlerDisplayName },
        { name: 'Team Budget', value: formatBudgetChange(budgetBefore, budgetAfter, budgetVerified) },
        ...(!budgetVerified
          ? [{ name: 'Spreadsheet Sync', value: 'Pending staff reconciliation.' }]
          : []),
      );

    const dmSent = await sendPlayerDM(client, playerId, acceptanceEmbed);
    await interaction.editReply({
      content: '✅ Demand accepted and processed successfully.',
      components: [],
    }).catch(console.warn);

    const requestUpdated = await updateDemandRequest(interaction, 'Accepted', handlerDisplayName);
    let announcementPosted = false;
    try {
      announcementPosted = await postAcceptedDemand(
        client,
        player,
        member,
        teamName,
        updatedHistory.demandsUsed,
        handlerDisplayName,
        budgetBefore,
        budgetAfter,
        budgetVerified
      );
    } catch (error) {
      await logError(error, client, { playerId, teamName, action: 'POST_ACCEPTED_DEMAND' });
    }

    let rosterUpdated = true;
    try {
      await updateTeamsRoster(client);
    } catch (error) {
      rosterUpdated = false;
      await logError(error, client, { playerId, teamName, action: 'UPDATE_TEAMS_ROSTER_AFTER_DEMAND' });
    }

    const followUpIssues = [];
    if (!dmSent) followUpIssues.push('The player notification could not be delivered.');
    if (!requestUpdated) followUpIssues.push('The demand review message could not be updated.');
    if (!announcementPosted) followUpIssues.push('The public demand announcement channel was unavailable.');
    if (!roleRemoved) followUpIssues.push('The player’s team role could not be removed.');
    if (!budgetVerified) followUpIssues.push('The Playersheet update or resulting budget could not be verified; staff reconciliation is required.');
    if (!rosterUpdated) followUpIssues.push('The public roster could not be refreshed.');
    if (followUpIssues.length) {
      await logCommandResult(interaction, {
        type: 'error',
        title: 'Demand Accepted With Follow-Up Issues',
        command: 'demand-review',
        commandLabel: 'Demand review buttons',
        details: [
          { label: 'Player', value: `**${member.displayName}** (\`${playerId}\`)`, terminalValue: `${member.displayName} (${playerId})` },
          { label: 'Team', value: `**${builderHelpers.getFormattedTeamName(teamName)}**`, terminalValue: teamName },
          { label: 'Follow-Up Issues', value: followUpIssues.join('\n'), terminalValue: followUpIssues.join('; ') },
        ],
        result: 'The demand was accepted and the player was released, but one or more notifications or announcements failed.',
        terminalResult: `Demand accepted for ${teamName}; follow-up issues: ${followUpIssues.join('; ')}.`,
      });
    }
    return true;
  }

  async function processRejected(interaction, client, playerId, teamName, player, handlerDisplayName) {
    const clearedHistory = await database.clearPendingDemand(playerId, teamName);
    if (!clearedHistory) throw new Error('Pending demand could not be cleared.');

    await logCommandResult(interaction, {
      command: 'demand-review',
      commandLabel: 'Demand review buttons',
      title: 'Demand Request Rejected',
      details: [
        { label: 'Player', value: `**${player.displayName || player.username}** (\`${playerId}\`)`, terminalValue: `${player.displayName || player.username} (${playerId})` },
        { label: 'Team', value: `**${builderHelpers.getFormattedTeamName(teamName)}**`, terminalValue: teamName },
        { label: 'Decision', value: 'Rejected', terminalValue: 'Rejected' },
      ],
      result: `The demand request was rejected by **${handlerDisplayName}**. The player's contract remains active with **${builderHelpers.getFormattedTeamName(teamName)}**.`,
      terminalResult: `Demand rejected for ${player.displayName || player.username} (${playerId}) at ${teamName}.`,
    });

    const formattedTeamName = `**${builderHelpers.getFormattedTeamName(teamName)}**`;
    const refusalEmbed = buildPSLEmbed(client, constants.ERROR_COLOR)
      .setTitle('❌ Demand Refused')
      .setDescription(
        `Your demand request for ${formattedTeamName} was refused. ` +
        'Your contract remains active and this decision is final.'
      )
      .addFields({ name: 'Staff Responsible', value: handlerDisplayName });

    const dmSent = await sendPlayerDM(client, playerId, refusalEmbed);
    await interaction.editReply({
      content: '❌ Demand refused. The player has been notified.',
      components: [],
    }).catch(console.warn);
    const requestUpdated = await updateDemandRequest(interaction, 'Denied', handlerDisplayName);
    const followUpIssues = [];
    if (!dmSent) followUpIssues.push('The player notification could not be delivered.');
    if (!requestUpdated) followUpIssues.push('The demand review message could not be updated.');
    if (followUpIssues.length) {
      await logCommandResult(interaction, {
        type: 'error',
        title: 'Demand Rejected With Follow-Up Issues',
        command: 'demand-review',
        commandLabel: 'Demand review buttons',
        details: [
          { label: 'Player', value: `**${player.displayName || player.username}** (\`${playerId}\`)`, terminalValue: `${player.displayName || player.username} (${playerId})` },
          { label: 'Team', value: `**${builderHelpers.getFormattedTeamName(teamName)}**`, terminalValue: teamName },
          { label: 'Follow-Up Issues', value: followUpIssues.join('\n'), terminalValue: followUpIssues.join('; ') },
        ],
        result: 'The demand was rejected, but one or more notifications or review-message updates failed.',
        terminalResult: `Demand rejected for ${teamName}; follow-up issues: ${followUpIssues.join('; ')}.`,
      });
    }
  }

  async function handleButtonInteraction(interaction, client) {
    const parsed = parseDemandButton(interaction.customId);
    if (!parsed) {
      if (['accept_button', 'reject_button'].includes(interaction.customId)) {
        await interaction.reply({
          content: '⚠️ This older demand request cannot be processed. Please submit a new demand request if eligible.',
          flags: MessageFlags.Ephemeral,
        });
        return true;
      }
      return false;
    }

    if (interaction.guildId !== constants.GUILD_ID || !hasDecisionPermission(interaction.member)) {
      await interaction.reply({
        content: '❌ You do not have permission to process demand requests.',
        flags: MessageFlags.Ephemeral,
      });
      return true;
    }

    const { action, playerId, teamName } = parsed;
    const userId = interaction.user.id;
    const handlerDisplayName = interaction.member?.displayName || interaction.user.globalName || interaction.user.username;
    let playerDisplayName = interaction.guild.members.cache.get(playerId)?.displayName || 'Unknown user';
    if (checkPlayerOperationConflict(playerId)) {
      await interaction.reply({
        content: '⏳ Another action is already processing for this player.',
        flags: MessageFlags.Ephemeral,
      });
      return true;
    }

    const originalComponents = interaction.message.components;
    const claimedHistory = await database.claimPendingDemand(playerId, teamName);
    if (!claimedHistory) {
      await interaction.reply({
        content: '⚠️ This demand request has already been processed or expired.',
        flags: MessageFlags.Ephemeral,
      });
      return true;
    }

    try {
      await interaction.update({ components: buildButtonRows(originalComponents, true) });
    } catch (error) {
      let restoreError;
      try {
        await database.restorePendingDemand(playerId, teamName);
      } catch (error) {
        restoreError = error;
      }
      console.warn('[demand-acceptance] Could not lock buttons:', error.message);
      await logCommandResult(interaction, {
        type: 'error',
        title: restoreError ? 'Demand Review Lock and Recovery Failed' : 'Demand Review Could Not Start',
        command: 'demand-review',
        commandLabel: 'Demand review buttons',
        details: [
          { label: 'Player', value: `**${playerDisplayName}** (\`${playerId}\`)`, terminalValue: `${playerDisplayName} (${playerId})` },
          { label: 'Team', value: `**${builderHelpers.getFormattedTeamName(teamName)}**`, terminalValue: teamName },
          { label: 'Attempted Decision', value: action === 'accept' ? 'Accept' : 'Reject', terminalValue: action },
        ],
        result: restoreError
          ? 'The demand review could not start and the request could not be restored for later review.'
          : 'The demand review could not start; no decision was applied.',
        terminalResult: restoreError
          ? 'Demand review could not start and pending state restoration failed.'
          : 'Demand review could not start.',
        error: restoreError || error,
      });
      return true;
    }

    recordPlayerOperation(playerId, `demand_${action}`, teamName);

    try {
      const validation = await withTimeout(
        validateRequest(playerId, teamName),
        timers.ACCEPT_FLOW_TIMEOUT_MS,
        'Demand validation took too long'
      );
      if (validation.reason) {
        await expireRequest(interaction, client, playerId, teamName, validation.reason);
        return true;
      }

      const player = await client.users.fetch(playerId);
      playerDisplayName = player.displayName || player.username;
      if (action === 'accept') {
        const accepted = await processAccepted(
          interaction,
          client,
          playerId,
          teamName,
          player,
          handlerDisplayName
        );
        if (accepted?.reason === 'SHEET_TEAM_MISMATCH') {
          const restoredHistory = await database.restorePendingDemand(playerId, teamName);
          if (!restoredHistory) {
            throw new Error('Pending demand could not be restored after Playersheet team mismatch.');
          }
          await interaction.editReply({
            content: `❌ You are not listed under **${builderHelpers.getFormattedTeamName(teamName)}** in the Playersheet. No release or budget change was made. Contact staff to reconcile the records.`,
            components: buildButtonRows(originalComponents, false),
          }).catch(console.warn);
          return true;
        }
        if (accepted === false) {
          const restoredHistory = await database.restorePendingDemand(playerId, teamName);
          if (!restoredHistory) {
            throw new Error('Pending demand could not be restored after spreadsheet validation failed.');
          }
          await interaction.editReply({
            components: buildButtonRows(originalComponents, false),
          }).catch(console.warn);
        }
      } else {
        await processRejected(interaction, client, playerId, teamName, player, handlerDisplayName);
      }
    } catch (error) {
      let restoreError;
      if (!error.stateMayHaveChanged) {
        try {
          await database.restorePendingDemand(playerId, teamName);
        } catch (recoveryError) {
          restoreError = recoveryError;
        }
      }
      const reconciliationRequired = Boolean(restoreError || error.stateMayHaveChanged);
      await logCommandResult(interaction, {
        type: 'error',
        commandLabel: 'Demand review buttons',
        title: reconciliationRequired ? 'Demand Processing Requires Reconciliation' : 'Demand Processing Failed',
        command: 'demand-review',
        details: [
          { label: 'Player', value: `**${playerDisplayName}** (\`${playerId}\`)`, terminalValue: `${playerDisplayName} (${playerId})` },
          { label: 'Team', value: `**${builderHelpers.getFormattedTeamName(teamName)}**`, terminalValue: teamName },
          { label: 'Attempted Decision', value: action === 'accept' ? 'Accept' : 'Reject', terminalValue: action },
        ],
        result: reconciliationRequired
          ? 'Demand processing failed and the player/team state may have changed. The request remains locked for staff reconciliation.'
          : 'Demand processing failed. The player/team state may already have changed; verify it before retrying.',
        terminalResult: reconciliationRequired
          ? 'Demand processing requires staff reconciliation before another decision.'
          : 'Demand processing failed; verify resulting state before retrying.',
        error: restoreError || error,
      });
      await logError(error, client, {
        userId: playerId,
        teamName,
        action: `DEMAND_${action.toUpperCase()}`,
        context: 'DEMAND_BUTTON_INTERACTION_ERROR',
      });
      await interaction.editReply({
        content: reconciliationRequired
          ? '❌ An error occurred processing this demand. Staff must reconcile the player and spreadsheet state before retrying.'
          : '❌ An error occurred processing this demand. The request remains available for review.',
        components: reconciliationRequired
          ? buildButtonRows(originalComponents, true)
          : buildButtonRows(originalComponents, false),
      }).catch(console.warn);
    } finally {
      clearPlayerOperation(playerId);
    }

    return true;
  }

  return { handleButtonInteraction };
}

module.exports = {
  createDemandAcceptanceHandler,
  isDemandButton,
  parseDemandButton,
};
