const { Events } = require('discord.js');
const { getRobloxUserProfile, getGroupMembership, updateGroupRoleset } = require('../utils/roblox-helpers');
const { buildPSLEmbed } = require('../utils/embed-helpers');
const { updatePlayerTeamInSheet } = require('../utils/spreadsheet-helpers');
const { updateTeamsRoster } = require('../utils/roster-updater');
const { logError } = require('../utils/error-handler');
const builderHelpers = require('../utils/builder-helpers');
const database = require('../db/database');
const constants = require('../config/constants');

const ROLE_IDS_TO_NOT_REMOVE = ['655167005', '467994038'];
const UNASSIGN_INTERVAL = 600;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

module.exports = {
  name: Events.GuildMemberRemove,

  async execute(member) {
    if (member.guild.id !== constants.GUILD_ID) return;

    const userId = member.user.id;
    const tag = member.user.tag;
    const displayName = member.displayName;
    let rosterNeedsUpdate = false;

    try {
      let robloxData = null;
      try {
        robloxData = await getRobloxUserProfile(displayName);
      } catch (error) {
        await logError(error, member.client, {
          action: 'RESOLVE_ROBLOX_ID_ON_MEMBER_LEAVE',
          userId,
        });
      }

      let staffClearance = null;
      const staffPosition = await database.isUserStaffAnywhere(userId);
      if (staffPosition) {
        const teamInfo = await database.getTeamInfo(staffPosition.name);
        if (teamInfo) {
          const isManager = teamInfo.manager === userId;
          const isAssistant = teamInfo.assistantManager === userId;
          const staffRole = isManager ? 'manager' : 'assistant';
          const roleLabel = isManager ? 'Manager' : 'Assistant Manager';
          const updatedInfo = await database.appointStaff(staffPosition.name, null, staffRole);
          if (!updatedInfo) throw new Error(`Could not clear the ${roleLabel} position for ${staffPosition.name}.`);
          staffClearance = {
            teamName: staffPosition.name,
            teamInfo,
            isManager,
            isAssistant,
            roleLabel,
          };
          rosterNeedsUpdate = true;
        }
      }

      const activeContract = await database.getContractedTeam(userId);
      if (activeContract) {
        const releaseResult = await database.withTeamBudgetLock(activeContract.teamName, async ({
          setBudgetSyncPending,
          wasBudgetSyncPending,
        }) => {
          if (!wasBudgetSyncPending) await setBudgetSyncPending(true);
          const release = await database.releasePlayer(userId);
          if (release.deletedCount !== 1) {
            if (!wasBudgetSyncPending) await setBudgetSyncPending(false);
            return { released: false };
          }

          if (!robloxData?.id) {
            await logError(
              new Error('The player was released in MongoDB, but their numeric Roblox ID could not be resolved for the Playersheet update.'),
              member.client,
              { action: 'SHEETS_SYNC_AFTER_MEMBER_LEAVE', teamName: activeContract.teamName, userId }
            );
            return { released: true, sheetSynced: false };
          }

          const sheetWrite = await updatePlayerTeamInSheet(
            robloxData.id,
            'F/A',
            'PLAYER',
            activeContract.teamName
          );
          if (sheetWrite.success) {
            if (!wasBudgetSyncPending) {
              await setBudgetSyncPending(false);
            } else {
              await logError(
                new Error('The Playersheet row was updated, but a prior team budget sync issue still requires staff reconciliation.'),
                member.client,
                { action: 'SHEETS_SYNC_AFTER_MEMBER_LEAVE', teamName: activeContract.teamName, userId }
              );
            }
          } else {
            await logError(new Error(sheetWrite.reason), member.client, {
              action: 'SHEETS_SYNC_AFTER_MEMBER_LEAVE',
              teamName: activeContract.teamName,
              userId,
            });
          }
          return { released: true, sheetSynced: sheetWrite.success };
        }, { allowPendingSync: true });

        if (!releaseResult.released) return;
        console.log(`[guild-member-remove.js] Released ${tag} (${userId}) from ${activeContract.teamName}.`);
        rosterNeedsUpdate = true;

        const releasesChannel = await member.client.channels.fetch(constants.RELEASES_CHANNEL_ID).catch(() => null);
        if (releasesChannel) {
          const [teamInfo, role] = await Promise.all([
            database.getTeamInfo(activeContract.teamName).catch(() => null),
            builderHelpers.getTeamRole(member.client, activeContract.teamName).catch(() => null)
          ]);
          const isManager = teamInfo?.manager === userId;
          const isAssistant = teamInfo?.assistantManager === userId;

          const formattedTeamName = `**${builderHelpers.getFormattedTeamName(activeContract.teamName)}**`;
          const staffMentions = [
            teamInfo?.manager && !isManager ? `<@${teamInfo.manager}>` : null,
            teamInfo?.assistantManager && !isAssistant ? `<@${teamInfo.assistantManager}>` : null
          ].filter(Boolean);
          const mentionContent = staffMentions.length > 0 ? staffMentions.join(' ') : null;

          const embed = buildPSLEmbed(member.client, role?.color || constants.DEFAULT_EMBED_COLOR)
            .setTitle(`${formattedTeamName} Automatic Release`)
            .setThumbnail(member.user.displayAvatarURL({ dynamic: true }))
            .addFields({
              name: 'Player Released',
              value: `**${displayName}** has left the server and has been automatically released from ${formattedTeamName}. 📋`,
            })

          await releasesChannel.send({ content: mentionContent || undefined, embeds: [embed] }).catch(console.warn);
        }
      }

      if (staffClearance) {
        const { teamName, teamInfo, isManager, isAssistant, roleLabel } = staffClearance;
        console.log(`[guild-member-remove.js] Cleared ${roleLabel} for ${teamName} (user: ${userId}).`);

        const appointmentsChannel = await member.client.channels.fetch(constants.APPOINTMENTS_CHANNEL_ID).catch(() => null);
        if (appointmentsChannel) {
          const role = await builderHelpers.getTeamRole(member.client, teamName).catch(() => null);
          const formattedTeamName = `**${builderHelpers.getFormattedTeamName(teamName)}**`;
          const staffMentions = [
            teamInfo.manager && !isManager ? `<@${teamInfo.manager}>` : null,
            teamInfo.assistantManager && !isAssistant ? `<@${teamInfo.assistantManager}>` : null,
            teamInfo.roleId ? `<@&${teamInfo.roleId}>` : null,
          ].filter(Boolean);
          const mentionContent = staffMentions.length > 0 ? staffMentions.join(' ') : null;

          const embed = buildPSLEmbed(member.client, role?.color || constants.DEFAULT_EMBED_COLOR)
            .setTitle(`${formattedTeamName} Automatic Staff Clearance`)
            .setThumbnail(member.user.displayAvatarURL({ dynamic: true }))
            .addFields({
              name: 'Position Cleared',
              value: `**${displayName}** has left the server and their **${roleLabel}** position for ${formattedTeamName} has been automatically vacated. 📋`,
            });

          await appointmentsChannel.send({ content: mentionContent || undefined, embeds: [embed] }).catch(console.warn);
        }
      }

      let userResponse = robloxData;
      if (!userResponse) {
        try {
          userResponse = await getRobloxUserProfile(displayName);
        } catch (error) {
          await logError(error, member.client, {
            action: 'RESOLVE_ROBLOX_ID_FOR_GROUP_CLEANUP',
            userId,
          });
        }
      }
      if (userResponse) {
        const robloxUserId = userResponse.id;
        const groupMembership = await getGroupMembership(constants.ROBLOX_GROUP_ID, robloxUserId);

        if (!groupMembership) {
          console.log(`[guild-member-remove.js] Roblox account ${displayName} (${robloxUserId}) is not in group ${constants.ROBLOX_GROUP_ID}; no roles to unassign.`);
        } else {
          const userRoleIds = (Array.isArray(groupMembership.roles) ? groupMembership.roles : [])
            .map(rolePath => rolePath.split('/').pop());
          const roleIdsToRemove = userRoleIds.filter(roleId => !ROLE_IDS_TO_NOT_REMOVE.includes(roleId));

          for (const roleId of roleIdsToRemove) {
            await updateGroupRoleset(constants.ROBLOX_GROUP_ID, groupMembership.path, roleId, 'unassignRole');
            await sleep(UNASSIGN_INTERVAL);
          }

          console.log(`[guild-member-remove.js] Unassigned ${roleIdsToRemove.length} roles from Roblox user ${displayName} (${robloxUserId})`);
        }
      }

      if (rosterNeedsUpdate) {
        await updateTeamsRoster(member.client);
      }

    } catch (error) {
      console.error(`[guild-member-remove.js] Error processing leave for ${tag} (${userId}): ${error}`);
    }
  },
};