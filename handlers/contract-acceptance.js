const { ActionRowBuilder, ButtonBuilder, MessageFlags } = require('discord.js');
const constants = require('../config/constants');
const { buildPSLEmbed } = require('../utils/embed-helpers');
const {
  validateSheetContract,
  getContractData,
  getTeamSheetInfo,
  restorePlayerSheetState,
  updatePlayerTeamInSheet,
  formatCurrency,
  formatBudgetChange,
} = require('../utils/spreadsheet-helpers');
const { getAlreadyContractedFailureMessage } = require('../utils/acceptance-failure-message');
const { getRobloxUserProfile } = require('../utils/roblox-helpers');
const { safeFetchMember, safeRoleAdd } = require('../utils/discord-helpers');
const { logError } = require('../utils/error-handler');
const { logValidationFailure, logCommandResult } = require('../utils/log-helpers');
const { getTransferWindowContractState } = require('../utils/transfer-window-permissions');

const CONTRACT_BUTTON_ACTIONS = new Set([
  'accept',
  'refuse',
  'emergencyaccept',
  'emergencyrefuse',
]);

function isContractAcceptanceButton(customId) {
  const parts = customId.split('_');
  return parts.length === 4 && CONTRACT_BUTTON_ACTIONS.has(parts[0]);
}

function buildLockedRow(existingComponents = []) {
  return existingComponents.map((row) => {
    const newRow = new ActionRowBuilder();
    newRow.addComponents(
      row.components.map((component) => ButtonBuilder.from(component).setDisabled(true))
    );
    return newRow;
  });
}

function createContractAcceptanceHandler(dependencies) {
  const {
    database,
    builderHelpers,
    updateTeamsRoster,
    withTimeout,
    timers,
    buttonCooldowns,
    playerOperations,
    hasButtonCooldown,
    setButtonCooldown,
    checkPlayerOperationConflict,
    recordPlayerOperation,
    clearPlayerOperation,
  } = dependencies;

  async function fetchTeamAndGuild(client, teamName) {
    const guild = await client.guilds.fetch(constants.GUILD_ID);
    const teamInfo = await database.getTeamInfo(teamName);
    const role = await builderHelpers.getTeamRole(client, teamName);

    return {
      guild,
      teamInfo,
      embedColor: role ? role.color : constants.DEFAULT_EMBED_COLOR,
    };
  }

  async function fetchTeamStaff(teamName) {
    const [manager, assistant] = await Promise.all([
      database.getTeamStaff(teamName, 'manager'),
      database.getTeamStaff(teamName, 'assistantManager'),
    ]);

    return { manager: manager?.manager, assistant: assistant?.assistantManager };
  }

  async function buildStaffMentions(guild, staffManager, staffAssistant) {
    const entries = [
      { id: staffManager, required: false },
      { id: staffAssistant, required: false },
    ].filter((entry) => entry.id);

    const results = await Promise.all(
      entries.map(async ({ id }) => {
        const member = await safeFetchMember(guild, id);
        return member ? `<@${id}>` : null;
      })
    );

    return results.filter(Boolean).join(' ');
  }

  async function postContractToChannel(client, guild, contractEmbed, teamManager, teamAssistant) {
    const contractsChannel = await client.channels.fetch(constants.CONTRACTS_CHANNEL_ID).catch((error) => {
      console.warn(`[contract-acceptance] Could not fetch contracts channel: ${error.message}`);
      return null;
    });
    if (!contractsChannel?.isTextBased?.()) return false;

    const mentions = await buildStaffMentions(guild, teamManager, teamAssistant);
    await contractsChannel.send({ content: mentions, embeds: [contractEmbed] });
    return true;
  }

  async function notifyOfferingStaff(client, issuerId, playerId, teamName, accepted, isEmergency) {
    if (!issuerId) return false;

    try {
      const issuer = await client.users.fetch(issuerId);
      const formattedTeamName = `**${builderHelpers.getFormattedTeamName(teamName)}**`;
      const offerType = isEmergency ? 'emergency contract' : 'contract';
      const responseEmbed = buildPSLEmbed(
        client,
        accepted ? constants.SUCCESS_COLOR : constants.ERROR_COLOR
      )
        .setTitle(accepted ? '🤝 Contract Accepted' : '❌ Contract Refused')
        .setDescription(
          accepted
            ? `<@${playerId}> accepted the ${offerType} offer for ${formattedTeamName}.`
            : `<@${playerId}> refused the ${offerType} offer for ${formattedTeamName}.`
        );

      try {
        await issuer.send({ embeds: [responseEmbed] });
        return true;
      } catch (dmError) {
        console.warn(`[contract-acceptance] Could not send offer response to issuer: ${dmError.message}`);
        return false;
      }
    } catch (dmError) {
      console.warn(`[contract-acceptance] Could not send offer response to issuer: ${dmError.message}`);
      return false;
    }
  }

  async function handleRefusal(interaction, client, teamName, userId, issuerId, isEmergency) {
    const formattedTeamName = `**${builderHelpers.getFormattedTeamName(teamName)}**`;
    const offerType = isEmergency ? 'emergency contract' : 'contract';
    const issuerDisplayName = interaction.user.displayName || interaction.user.username;

    const refuseEmbed = buildPSLEmbed(client, constants.ERROR_COLOR)
      .setTitle('❌ Offer Declined')
      .setDescription(
        `You have declined the ${offerType} offer from ${formattedTeamName} made by **${issuerDisplayName}**.\n\nThis decision is final.`
      );

    await interaction.editReply({ embeds: [refuseEmbed], components: [] }).catch(console.warn);

    await withTimeout(
      notifyOfferingStaff(client, issuerId, userId, teamName, false, isEmergency),
      timers.NOTIFICATION_TIMEOUT_MS,
      'Notification timeout'
    ).catch(console.warn);
  }

  async function processAcceptance(interaction, client, teamName, userId, issuerId, isEmergency) {
    const formattedTeamName = `**${builderHelpers.getFormattedTeamName(teamName)}**`;
    const playerGuild = await client.guilds.fetch(constants.GUILD_ID);
    const playerMember = await safeFetchMember(playerGuild, userId);
    const playerDisplayName = playerMember?.displayName;

    if (!playerDisplayName) {
      throw new Error(`Could not resolve the server display name for player ${userId}.`);
    }

    const failWithEmbed = async (title, description) => {
      await interaction.editReply({
        embeds: [
          buildPSLEmbed(client, constants.DEFAULT_EMBED_COLOR)
            .setTitle(title)
            .setDescription(description),
        ],
        components: [],
      })
        .catch(console.warn);
    };

    try {
      const robloxData = await getRobloxUserProfile(playerDisplayName);
      const sheetCheck = await validateSheetContract({
        interaction,
        command: 'contract-acceptance',
        playerRobloxId: robloxData?.id,
        playerDisplayName,
        userId,
        teamName,
        formattedTeamName,
        logValidationFailure,
      });

      if (!sheetCheck.valid) return;

      const { guild, teamInfo, embedColor } = await withTimeout(
        fetchTeamAndGuild(client, teamName),
        timers.GUILD_FETCH_TIMEOUT_MS,
        'Guild fetch timeout'
      );

      const targetMember = await guild.members.fetch(userId);
      const acceptance = await database.withTeamBudgetLock(teamName, async ({ setBudgetSyncPending }) => {
        const [
          latestData,
          contractState,
          isLeagueOpen,
          activeContract,
          squadSize,
          latestTeamInfo,
          individualContractsUsed,
        ] = await Promise.all([
          getContractData(robloxData.id, teamName),
          getTransferWindowContractState(teamName),
          database.getLeagueState(),
          database.getContractedTeam(userId),
          database.getPlayersByTeam(teamName),
          database.getTeamInfo(teamName),
          database.getIndividualContractsCount(userId),
        ]);

        if (!latestData.player || !latestData.team
          || !Number.isFinite(latestData.player.totalWage)
          || latestData.player.totalWage < 0
          || !Number.isFinite(latestData.team.budget)) {
          throw new Error('Current player wage or team budget is unavailable; contract acceptance was not committed.');
        }

        if (isEmergency && latestTeamInfo?.emergencyContractsUsed >= constants.MAX_EMERGENCY_CONTRACTS_PER_TEAM) {
          return { accepted: false, reason: 'EMERGENCY_LIMIT' };
        }
        if (contractState.isDenied && !isEmergency) {
          return { accepted: false, reason: 'TEAM_DENIED' };
        }
        if (isEmergency && (contractState.isWindowOpen || contractState.isAllowedWhileClosed)) {
          return { accepted: false, reason: contractState.isWindowOpen ? 'WINDOW_OPEN' : 'TEAM_ALLOWED' };
        }
        if (!isEmergency && !contractState.isWindowOpen && !contractState.isAllowedWhileClosed) {
          return { accepted: false, reason: 'WINDOW_CLOSED' };
        }
        if (activeContract) {
          return { accepted: false, reason: 'ALREADY_CONTRACTED', activeContract };
        }
        if (squadSize.length >= constants.MAX_ROSTER_SIZE) {
          return { accepted: false, reason: 'ROSTER_FULL' };
        }

        const currentTeamBudget = latestData.team.budget;
        const previousTeamName = latestData.player.currentTeam || 'F/A';
        const previousRoleName = latestData.player.role || 'PLAYER';

        await setBudgetSyncPending(true);
        const rollbackSheetUpdate = async () => {
          try {
            await restorePlayerSheetState(
              robloxData.id,
              previousTeamName,
              previousRoleName,
              teamName,
              teamName,
            );
            await setBudgetSyncPending(false);
            return true;
          } catch (error) {
            await logError(error, client, {
              userId,
              teamName,
              action: 'ROLLBACK_CONTRACT_SHEET_UPDATE',
            });
            return false;
          }
        };

        const sheetWrite = await updatePlayerTeamInSheet(robloxData.id, teamName, 'PLAYER', previousTeamName);
        if (!sheetWrite.success) {
          const rollbackSucceeded = await rollbackSheetUpdate();
          return {
            accepted: false,
            reason: rollbackSucceeded ? 'SHEET_WRITE_FAILED' : 'BUDGET_ROLLBACK_FAILED',
            sheetWrite,
            currentTeamBudget,
          };
        }

        let newTeamBudget;
        try {
          const updatedTeam = await getTeamSheetInfo(teamName);
          if (!Number.isFinite(updatedTeam?.budget)) {
            throw new Error(`Updated budget for ${teamName} could not be read from the Squadsheets.`);
          }
          newTeamBudget = updatedTeam.budget;
        } catch (error) {
          await logError(error, client, {
            userId,
            teamName,
            action: 'VERIFY_TEAM_BUDGET_AFTER_CONTRACT',
          });
          const rollbackSucceeded = await rollbackSheetUpdate();
          return {
            accepted: false,
            reason: rollbackSucceeded ? 'BUDGET_UNAVAILABLE' : 'BUDGET_ROLLBACK_FAILED',
            currentTeamBudget,
            sheetWrite,
          };
        }

        if (newTeamBudget < 0) {
          const rollbackSucceeded = await rollbackSheetUpdate();
          return {
            accepted: false,
            reason: rollbackSucceeded ? 'INSUFFICIENT_BUDGET' : 'BUDGET_ROLLBACK_FAILED',
            currentTeamBudget,
            resultingTeamBudget: newTeamBudget,
            sheetWrite,
          };
        }

        let updatedTeamInfo = latestTeamInfo;
        try {
          await database.contractPlayer(userId, teamName, isLeagueOpen);
          if (isEmergency) {
            updatedTeamInfo = await database.incrementEmergencyContract(teamName);
            if (!updatedTeamInfo) throw new Error('Emergency contract count could not be updated.');
          }
        } catch (error) {
          const activeContract = await database.getContractedTeam(userId).catch(() => null);
          if (!activeContract) {
            if (isLeagueOpen) {
              await database.setIndividualContractsCount(userId, individualContractsUsed);
            }
            await rollbackSheetUpdate();
          }
          throw error;
        }
        await setBudgetSyncPending(false);

        return {
          accepted: true,
          isLeagueOpen,
          updatedTeamInfo,
          currentTeamBudget,
          newTeamBudget,
          budgetVerified: true,
          sheetWrite,
        };
      });

      if (!acceptance.accepted) {
        if (acceptance.reason === 'INSUFFICIENT_BUDGET') {
          const { currentTeamBudget, resultingTeamBudget } = acceptance;
          await logValidationFailure(interaction, {
            title: 'Official Budget Would Become Negative',
            command: 'contract-acceptance',
            details: [
              { label: 'Player', value: `**${playerDisplayName}** (\`${userId}\`)` },
              { label: 'Team', value: formattedTeamName },
              { label: 'Budget Before', value: formatCurrency(currentTeamBudget) },
              { label: 'Official Budget After Update', value: formatCurrency(resultingTeamBudget) },
            ],
            result: 'The spreadsheet calculated a negative team budget after the proposed signing. The Playersheet was restored and the contract was not recorded.',
          });
          return interaction.editReply({
            content: `❌ ${formattedTeamName} cannot accept this contract because the official spreadsheet budget would become **${formatCurrency(resultingTeamBudget)}** (current: **${formatCurrency(currentTeamBudget)}**). No contract was recorded.`,
            flags: MessageFlags.Ephemeral,
          });
        }

        const failureMessages = {
          SHEET_WRITE_FAILED: 'The Playersheet update failed, so the contract was not recorded. Try again after staff verifies the spreadsheet.',
          BUDGET_UNAVAILABLE: 'The official updated budget could not be read, so the contract was not recorded. Staff have been notified.',
          BUDGET_ROLLBACK_FAILED: 'The budget could not be verified and the Playersheet could not be safely restored. Staff reconciliation is required.',
          EMERGENCY_LIMIT: `${formattedTeamName} has used all available emergency contract spots.`,
          TEAM_DENIED: `${formattedTeamName} is currently **denied from regular contracts**.`,
          WINDOW_OPEN: 'The transfer window **opened** while you were reviewing this offer. Use a regular contract instead.',
          TEAM_ALLOWED: `${formattedTeamName} is allowed to offer contracts freely while the transfer window is closed. Use a regular contract instead.`,
          WINDOW_CLOSED: 'The transfer window is **closed** and this team is not on the allowed list.',
          ALREADY_CONTRACTED: getAlreadyContractedFailureMessage(
            acceptance.activeContract,
            builderHelpers.getFormattedTeamName
          ),
          ROSTER_FULL: `${formattedTeamName}'s roster has since reached its limit.`,
        };
        return failWithEmbed('❌ Contract Failed', failureMessages[acceptance.reason] || 'The contract could not be accepted.');
      }

      const {
        isLeagueOpen,
        updatedTeamInfo,
        currentTeamBudget,
        newTeamBudget,
        budgetVerified,
      } = acceptance;

      if (!budgetVerified) {
        await logCommandResult(interaction, {
          type: 'error',
          title: 'Contract Accepted With Budget Sync Issue',
          command: 'contract-response',
          commandLabel: 'Contract response buttons',
          details: [
            { label: 'Player', value: `**${targetMember.displayName}** (\`${userId}\`)` },
            { label: 'Team', value: formattedTeamName },
            { label: 'Team Budget', value: formatBudgetChange(currentTeamBudget, newTeamBudget, false) },
          ],
          result: 'MongoDB recorded the contract, but the spreadsheet update or resulting budget could not be verified. The team budget is locked pending staff reconciliation.',
          terminalResult: `Contract recorded for ${userId}; budget sync requires reconciliation for ${teamName}.`,
        });
      }

      const offeringStaff = issuerId
        ? await client.users.fetch(issuerId).catch(() => null)
        : null;
      const offeringStaffDisplayName = offeringStaff?.globalName || offeringStaff?.username || 'Unknown user';

      await logCommandResult(interaction, {
        command: 'contract-response',
        commandLabel: 'Contract response buttons',
        title: isEmergency ? 'Emergency Contract Accepted' : 'Contract Accepted',
        details: [
          { label: 'Player', value: `**${targetMember.displayName}** (\`${userId}\`)`, terminalValue: `${targetMember.displayName} (${userId})` },
          { label: 'Team', value: formattedTeamName, terminalValue: teamName },
          { label: 'Team Budget', value: formatBudgetChange(currentTeamBudget, newTeamBudget, budgetVerified), terminalValue: formatBudgetChange(currentTeamBudget, newTeamBudget, budgetVerified) },
          { label: 'Offer Issuer', value: `**${offeringStaffDisplayName}** (\`${issuerId}\`)`, terminalValue: `${offeringStaffDisplayName} (${issuerId})` },
          { label: 'Contract Type', value: isEmergency ? 'Emergency' : 'Regular', terminalValue: isEmergency ? 'Emergency' : 'Regular' },
        ],
        result: `The player accepted the ${isEmergency ? 'emergency ' : ''}contract offer and was registered with **${builderHelpers.getFormattedTeamName(teamName)}**.`,
        terminalResult: `${targetMember.displayName} (${userId}) accepted a ${isEmergency ? 'emergency ' : ''}contract with ${teamName}.`,
      });

      const roleAdded = await safeRoleAdd(targetMember, teamInfo.roleId);
      if (!roleAdded) {
        await logCommandResult(interaction, {
          type: 'error',
          title: 'Contract Accepted With Role Assignment Failure',
          command: 'contract-response',
          commandLabel: 'Contract response buttons',
          details: [
            { label: 'Player', value: `**${playerDisplayName}** (\`${userId}\`)`, terminalValue: `${playerDisplayName} (${userId})` },
            { label: 'Team', value: formattedTeamName, terminalValue: teamName },
          ],
          result: 'The contract was recorded, but the player’s Discord team role could not be assigned. Manual role cleanup may be required.',
          terminalResult: `Contract recorded for ${userId} at ${teamName}, but team role assignment failed.`,
        });
      }

      const successEmbed = buildPSLEmbed(client, embedColor)
        .setTitle(isEmergency ? '🚨 Emergency Contract Accepted!' : '✅ Contract Accepted!')
        .setDescription(
          isEmergency
            ? `You have officially joined ${formattedTeamName} via an emergency contract! Good luck! 🏆`
            : `Welcome to ${formattedTeamName}! You are now an officially registered squad member. Good luck in this season! 🏆`
        )
        .addFields(
          { name: 'Team Budget', value: formatBudgetChange(currentTeamBudget, newTeamBudget, budgetVerified) },
          ...(budgetVerified ? [] : [{ name: 'Spreadsheet Sync', value: 'Pending staff reconciliation.' }]),
        );

      await interaction.editReply({ embeds: [successEmbed], components: [] }).catch(console.warn);

      const followUpResults = await Promise.all([
        (async () => {
          try {
            const { manager, assistant } = await fetchTeamStaff(teamName);
            const capacityText = await builderHelpers.getDisplayedPlayersAmount(teamName);
            const contractsText = isLeagueOpen
              ? await builderHelpers.getDisplayedPlayerContractsAmount(userId)
              : null;

            const contractEmbed = buildPSLEmbed(client, embedColor)
              .setTitle(
                isEmergency
                  ? `🚨 ${formattedTeamName} Emergency Contract`
                  : `${formattedTeamName} Official Contract`
              )
              .setThumbnail(interaction.user.displayAvatarURL());

            const displayName = targetMember.displayName;
            const contractFields = [
              {
                name: 'Player Contracted',
                value: isEmergency
                  ? `**${displayName}** has accepted an emergency contract with ${formattedTeamName}! 🚨`
                  : `**${displayName}** has officially joined ${formattedTeamName}! 🎉`,
              },
              { name: 'Team Capacity', value: `**${capacityText}**` },
              { name: 'Team Budget', value: formatBudgetChange(currentTeamBudget, newTeamBudget, budgetVerified) },
            ];
            if (!budgetVerified) {
              contractFields.push({ name: 'Spreadsheet Sync', value: 'Pending staff reconciliation.' });
            }

            if (isEmergency) {
              const emergencyContractsUsed = updatedTeamInfo?.emergencyContractsUsed ?? (teamInfo?.emergencyContractsUsed + 1);
              contractFields.push({
                name: 'Emergency Contracts Used',
                value: `**${emergencyContractsUsed}/${constants.MAX_EMERGENCY_CONTRACTS_PER_TEAM}**`,
              });
            }

            if (isLeagueOpen) {
              contractFields.push({ name: 'Individual Contracts Used', value: `**${contractsText}**` });
            }

            contractEmbed.addFields(contractFields);
            return await postContractToChannel(client, guild, contractEmbed, manager, assistant);
          } catch (err) {
            await logError(err, client, { userId, teamName, action: 'POST_CONTRACT_TO_CHANNEL' });
            return false;
          }
        })(),
        (async () => {
          try {
            return await notifyOfferingStaff(client, issuerId, userId, teamName, true, isEmergency);
          } catch (err) {
            await logError(err, client, { userId, teamName, action: 'NOTIFY_OFFERING_STAFF' });
            return false;
          }
        })(),
        (async () => {
          try {
            await updateTeamsRoster(client);
            return true;
          } catch (err) {
            await logError(err, client, { userId, teamName, action: 'UPDATE_TEAMS_ROSTER' });
            return false;
          }
        })(),
      ]);
      if (followUpResults.some(result => !result)) {
        await logCommandResult(interaction, {
          type: 'error',
          title: 'Contract Accepted With Follow-Up Issues',
          command: 'contract-response',
          commandLabel: 'Contract response buttons',
          details: [
            { label: 'Player', value: `**${playerDisplayName}** (\`${userId}\`)`, terminalValue: `${playerDisplayName} (${userId})` },
            { label: 'Team', value: formattedTeamName, terminalValue: teamName },
          ],
          result: 'The contract was recorded, but one or more staff notifications, contract announcements, or roster updates failed.',
          terminalResult: `Contract recorded for ${userId} at ${teamName}, but a follow-up operation failed.`,
        });
      }
    } catch (error) {
      await logCommandResult(interaction, {
        type: 'error',
        title: 'Contract Acceptance Failed',
        command: 'contract-response',
        commandLabel: 'Contract response buttons',
        details: [
          { label: 'Player', value: `**${playerDisplayName}** (\`${userId}\`)`, terminalValue: `${playerDisplayName} (${userId})` },
          { label: 'Team', value: formattedTeamName, terminalValue: teamName },
          { label: 'Contract Type', value: isEmergency ? 'Emergency' : 'Regular', terminalValue: isEmergency ? 'Emergency' : 'Regular' },
        ],
        result: 'The contract acceptance failed unexpectedly. The contract state may have partially changed; verify it before retrying.',
        terminalResult: `Contract acceptance failed for ${userId} at ${teamName}; verify resulting state before retrying.`,
        error,
      });
      await logError(error, client, {
        userId,
        teamName,
        action: isEmergency ? 'EMERGENCY_ACCEPTANCE_FLOW' : 'ACCEPTANCE_FLOW',
        context: 'PROCESS_ACCEPTANCE_ERROR',
      });

      await interaction.editReply({ content: '❌ Error processing your contract. Please contact staff.', components: [] }).catch(console.warn);
    }
  }

  async function handleButtonInteraction(interaction, client) {
    if (!isContractAcceptanceButton(interaction.customId)) return false;

    const [action, teamName, targetPlayerId, issuerId] = interaction.customId.split('_');
    const userId = interaction.user.id;

    if (userId !== targetPlayerId) {
      return interaction.reply({ content: '❌ This button is not for you.', flags: MessageFlags.Ephemeral });
    }

    const teamInfo = await database.getTeamInfo(teamName);
    if (!teamInfo) {
      console.log('[contract-acceptance] Team not found in database:', teamName);
      return interaction.reply({ content: '❌ The team for this contract offer does not exist.', flags: MessageFlags.Ephemeral });
    }

    const messageId = interaction.message.id;
    if (hasButtonCooldown(userId, messageId)) {
      return interaction.reply({ content: '⏳ You already responded to this offer.', flags: MessageFlags.Ephemeral });
    }

    setButtonCooldown(userId, messageId);

    const lockedComponents = buildLockedRow(interaction.message.components);
    try {
      await interaction.update({ components: lockedComponents });
    } catch (updateError) {
      console.warn('[contract-acceptance] Could not lock buttons:', updateError.message);
      return;
    }

    const conflict = checkPlayerOperationConflict(userId);
    if (conflict) {
      await interaction.editReply({ content: '❌ Another action is already processing. Please try again.', components: [] }).catch(console.warn);
      return;
    }

    recordPlayerOperation(userId, action, teamName);

    const isEmergency = action.startsWith('emergency');
    const isRefuse = action === 'refuse' || action === 'emergencyrefuse';
    let acceptanceContinuesInBackground = false;

    try {
      if (isRefuse) {
        await handleRefusal(interaction, client, teamName, userId, issuerId, isEmergency);
      } else {
        const acceptancePromise = Promise.resolve().then(
          () => processAcceptance(interaction, client, teamName, userId, issuerId, isEmergency)
        );
        acceptanceContinuesInBackground = true;
        acceptancePromise.then(
          () => clearPlayerOperation(userId),
          () => clearPlayerOperation(userId)
        );
        await withTimeout(
          acceptancePromise,
          timers.ACCEPT_FLOW_TIMEOUT_MS,
          'Acceptance flow took too long'
        );
      }
    } catch (error) {
      const acceptanceTimedOut = error?.name === 'TimeoutError';
      await logError(error, client, { userId, teamName, action, context: 'BUTTON_INTERACTION_ERROR' });
      await interaction.editReply({
        content: acceptanceTimedOut
          ? '⏳ Your contract acceptance is still processing. Do not submit another offer for now; wait for the result or contact staff.'
          : '❌ An error occurred processing your response. Please contact staff.',
        components: [],
      }).catch(console.warn);
    } finally {
      if (!acceptanceContinuesInBackground) clearPlayerOperation(userId);
    }
  }

  return { handleButtonInteraction, handleRefusal, processAcceptance };
}

module.exports = { createContractAcceptanceHandler, buildLockedRow, isContractAcceptanceButton };