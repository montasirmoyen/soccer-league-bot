require('dotenv').config();
const { google } = require('googleapis');
const { MessageFlags } = require('discord.js');

const constants = require('../config/constants');
const { GOOGLE_CREDENTIALS } = process.env;

const SHEETS_REQUEST_TIMEOUT_MS = 30000;

if (!constants.SPREADSHEET_ID) throw new Error('SPREADSHEET_ID is required.');
if (!GOOGLE_CREDENTIALS) throw new Error('GOOGLE_CREDENTIALS is required.');

let serviceAccountKeys;
try {
  serviceAccountKeys = JSON.parse(GOOGLE_CREDENTIALS);
} catch {
  throw new Error('GOOGLE_CREDENTIALS must contain valid service-account JSON.');
}

if (!serviceAccountKeys || typeof serviceAccountKeys !== 'object') {
  throw new Error('GOOGLE_CREDENTIALS must contain a service-account JSON object.');
}
if (serviceAccountKeys.private_key) {
  serviceAccountKeys.private_key = serviceAccountKeys.private_key.replace(/\\n/g, '\n');
}
if (!serviceAccountKeys.client_email || !serviceAccountKeys.private_key) {
  throw new Error('GOOGLE_CREDENTIALS is missing the service-account email or private key.');
}

const auth = new google.auth.JWT({
  email: serviceAccountKeys.client_email,
  key: serviceAccountKeys.private_key,
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  quotaProjectId: serviceAccountKeys.project_id,
});

const sheets = google.sheets({ version: 'v4', auth });

function parseCurrency(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value === null || value === undefined) return null;

  const rawValue = String(value).trim();
  if (!rawValue) return null;

  const accountingNegative = /^\(.*\)$/.test(rawValue);
  const normalized = (accountingNegative ? rawValue.slice(1, -1) : rawValue)
    .replace(/[$,\s]/g, '');
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(normalized)) return null;

  const amount = Number(normalized);
  if (!Number.isFinite(amount)) return null;
  return accountingNegative ? -Math.abs(amount) : amount;
}

function formatCurrency(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return 'N/A';
  const formattedAmount = `$${Math.abs(amount).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  return amount < 0 ? `-${formattedAmount}` : formattedAmount;
}

function formatBudgetChange(before, after, synchronized) {
  if (!synchronized) return 'Budget update could not be verified — spreadsheet sync pending; staff notified.';
  return `${formatCurrency(before)} ➔ ${formatCurrency(after)}`;
}

function normalizeRobloxId(value) {
  const id = String(value ?? '').trim();
  if (!/^\d+$/.test(id)) return null;
  const normalized = id.replace(/^0+(?=\d)/, '');
  return normalized === '0' ? null : normalized;
}

function isPlayerAssignedToTeam(player, teamName) {
  return Boolean(player?.currentTeam && teamName
    && String(player.currentTeam).trim().toUpperCase() === String(teamName).trim().toUpperCase());
}

function safeSheetsError(operation, error) {
  const isObject = error !== null && typeof error === 'object';
  const response = isObject ? error.response : null;
  const status = response?.status;
  const apiStatus = response?.data?.error?.status;
  const apiMessage = response?.data?.error?.message;
  const errorCode = isObject ? error.code || error.cause?.code : null;
  const originalMessage = isObject ? error.message : String(error ?? '');
  const safeMessage = redactSensitiveDetails(originalMessage);
  const details = [
    status ? `HTTP ${status}` : null,
    apiStatus,
    apiMessage ? redactSensitiveDetails(apiMessage) : null,
    errorCode,
    !status && !apiMessage && safeMessage ? safeMessage : null,
  ].filter(Boolean).join(', ');
  return new Error(`Google Sheets ${operation} failed${details ? ` (${details})` : ''}.`);
}

function redactSensitiveDetails(value) {
  let safeValue = String(value ?? '')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted URL]')
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[redacted key]');

  for (const secret of [constants.SPREADSHEET_ID, GOOGLE_CREDENTIALS]) {
    if (secret) safeValue = safeValue.split(secret).join('[redacted]');
  }

  return safeValue.slice(0, 300);
}

async function fetchSheetRange(range) {
  try {
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: constants.SPREADSHEET_ID,
      range,
    }, { timeout: SHEETS_REQUEST_TIMEOUT_MS });
    return response.data.values || [];
  } catch (error) {
    const safeError = safeSheetsError(`read of "${range}"`, error);
    console.error(`❌ [Google Sheets] ${safeError.message}`);
    throw safeError;
  }
}

function findPlayerInRows(playerRows, robloxId) {
  const query = normalizeRobloxId(robloxId);
  if (!query) return null;

  const rowIndex = playerRows.findIndex((row) => {
    return row && normalizeRobloxId(row[2]) === query;
  });

  if (rowIndex === -1) return null;

  const row = playerRows[rowIndex];
  const baseWage = parseCurrency(row[12]);
  const penalty = parseCurrency(row[13]);
  const totalWage = parseCurrency(row[14]);
  return {
    rowNumber: rowIndex + 15,
    class: String(row[0] ?? '').trim() || 'N/A',
    robloxId: normalizeRobloxId(row[2]),
    username: String(row[4] ?? '').trim() || null,
    ovr: String(row[5] ?? '').trim() || 'N/A',
    currentTeam: String(row[8] ?? '').trim() || 'F/A',
    role: String(row[10] ?? '').trim() || 'PLAYER',
    baseWage,
    penalty,
    totalWage,
  };
}

async function getPlayerSheetInfo(robloxId) {
  if (!normalizeRobloxId(robloxId)) return null;
  const playerRows = await fetchSheetRange("'[PSL26] Playersheet'!E15:V");
  return findPlayerInRows(playerRows, robloxId);
}

async function getTeamSheetInfo(teamName) {
  if (!teamName) return null;
  const squadGrid = await fetchSheetRange("'[PSL26] Squadsheets'!A1:ZZ200");
  const teamQuery = String(teamName).trim().toLowerCase();

  for (let r = 0; r < squadGrid.length; r++) {
    const row = squadGrid[r];
    if (!row) continue;

    for (let c = 0; c < row.length; c++) {
      if (String(row[c] ?? '').trim().toLowerCase() === teamQuery) {
        const budgetLabel = String(squadGrid[r + 17]?.[c - 7] ?? '').trim().toLowerCase();
        if (budgetLabel === 'budget') {
          return {
            name: String(row[c]).trim(),
            expenses: parseCurrency(squadGrid[r + 16]?.[c - 4]),
            budget: parseCurrency(squadGrid[r + 17]?.[c - 4]),
            status: String(squadGrid[r + 18]?.[c - 4] ?? 'UNKNOWN').trim(),
          };
        }
      }
    }
  }

  return null;
}

async function getContractData(robloxId, teamName) {
  if (!normalizeRobloxId(robloxId)) {
    throw new Error('A numeric Roblox ID is required for spreadsheet lookups.');
  }
  if (!teamName) throw new Error('A team name is required for spreadsheet lookups.');

  let response;
  try {
    response = await sheets.spreadsheets.values.batchGet({
      spreadsheetId: constants.SPREADSHEET_ID,
      ranges: [
        "'[PSL26] Playersheet'!E15:V",
        "'[PSL26] Squadsheets'!A1:ZZ200",
      ],
    }, { timeout: SHEETS_REQUEST_TIMEOUT_MS });
  } catch (error) {
    const safeError = safeSheetsError('contract data read', error);
    console.error(`❌ [Google Sheets] ${safeError.message}`);
    throw safeError;
  }

  const playerRows = response.data.valueRanges?.[0]?.values || [];
  const squadGrid = response.data.valueRanges?.[1]?.values || [];

  const player = findPlayerInRows(playerRows, robloxId);
  const teamQuery = String(teamName).trim().toLowerCase();
  let team = null;

  for (let r = 0; r < squadGrid.length; r++) {
    const row = squadGrid[r];
    if (!row) continue;

    for (let c = 0; c < row.length; c++) {
      const cellValue = String(row[c] ?? '').trim().toLowerCase();
      if (cellValue === teamQuery) {
        const budgetLabel = String(squadGrid[r + 17]?.[c - 7] ?? '').trim().toLowerCase();
        if (budgetLabel === 'budget') {
          const rawExpenses = squadGrid[r + 16]?.[c - 4];
          const rawBudget = squadGrid[r + 17]?.[c - 4];
          const rawStatus = squadGrid[r + 18]?.[c - 4] || 'UNKNOWN';

          team = {
            name: String(row[c]).trim(),
            expenses: parseCurrency(rawExpenses),
            budget: parseCurrency(rawBudget),
            status: String(rawStatus).trim(),
          };
          break;
        }
      }
    }
    if (team) break;
  }

  return { player, team };
}

async function validateSheetContract({
  interaction = null,
  command,
  playerRobloxId,
  playerDisplayName,
  userId,
  teamName,
  formattedTeamName,
  logValidationFailure,
}) {
  const baseDetails = [
    { label: 'Target', value: `**${playerDisplayName}** (\`${userId}\`)` },
    { label: 'Team', value: formattedTeamName },
  ];

  const baseTerminalDetails = [
    { label: 'Target', value: `${playerDisplayName} (${userId})` },
    { label: 'Team', value: teamName },
  ];

  if (!normalizeRobloxId(playerRobloxId)) {
    if (interaction && logValidationFailure) {
      await logValidationFailure(interaction, {
        title: 'Roblox ID Unavailable',
        command,
        details: baseDetails,
        terminalDetails: baseTerminalDetails,
        result: 'The player could not be matched by numeric Roblox ID; no change was made.',
      });
    } else {
      console.warn(`⚠️ [Google Sheets] Numeric Roblox ID unavailable for "${playerDisplayName}" during "${command}".`);
    }

    if (interaction) {
      await interaction.editReply({
        content: `❌ Could not verify <@${userId}> because their numeric Roblox ID is unavailable. Please contact staff.`,
        flags: MessageFlags.Ephemeral,
      });
    }
    return { valid: false };
  }

  const { player, team } = await getContractData(playerRobloxId, teamName);

  if (!player || !Number.isFinite(player.totalWage) || player.totalWage < 0) {
    if (interaction && logValidationFailure) {
      await logValidationFailure(interaction, {
        title: player ? 'Player Wage Unavailable' : 'Player Not Found',
        command,
        details: baseDetails,
        terminalDetails: baseTerminalDetails,
        result: player
          ? 'The player wage is missing, invalid, or negative in the Playersheet; no change was made.'
          : 'The selected player was not found in the Playersheet; no change was made.',
      });
    } else {
      console.warn(`⚠️ [Google Sheets] Player "${playerDisplayName}" (${userId}) not found during "${command}".`);
    }

    if (interaction) {
      await interaction.editReply({
        content: player
          ? `❌ Wage data for <@${userId}> is unavailable in the Playersheet. Please contact staff.`
          : `❌ <@${userId}> was not found in the Playersheet. Please ensure they are registered correctly.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    return { valid: false };
  }

  if (!team || !Number.isFinite(team.budget)) {
    if (interaction && logValidationFailure) {
      await logValidationFailure(interaction, {
        title: team ? 'Team Budget Unavailable' : 'Team Not Found',
        command,
        details: baseDetails,
        terminalDetails: baseTerminalDetails,
        result: 'The team was not found in the Squadsheets; no change was made.',
      });
    } else {
      console.warn(`⚠️ [Google Sheets] Team "${teamName}" not found during "${command}".`);
    }

    if (interaction) {
      await interaction.editReply({
        content: team
          ? `❌ Budget data for **${formattedTeamName}** is unavailable in the Squadsheets. Please contact staff.`
          : `❌ The team **${formattedTeamName}** was not found in the Squadsheets. Please ensure it is registered correctly.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    return { valid: false };
  }

  return { valid: true, player, team };
}

async function updatePlayerTeamInSheet(robloxId, newTeamName, newRoleName, expectedCurrentTeam = null) {
  try {
    if (!normalizeRobloxId(robloxId)) {
      return { success: false, reason: 'A numeric Roblox ID is required for spreadsheet writes.' };
    }
    if (typeof newTeamName !== 'string' || !newTeamName.trim()) {
      return { success: false, reason: 'A non-empty team name is required for spreadsheet writes.' };
    }
    const playerRows = await fetchSheetRange("'[PSL26] Playersheet'!E15:V");
    const player = findPlayerInRows(playerRows, robloxId);
    if (!player) return { success: false, reason: 'Player was not found by Roblox ID.' };
    if (expectedCurrentTeam && !isPlayerAssignedToTeam(player, expectedCurrentTeam)) {
      return {
        success: false,
        reason: `Player is not currently assigned to the expected team "${expectedCurrentTeam}".`,
      };
    }

    const targetTeamCell = `'[PSL26] Playersheet'!M${player.rowNumber}`;
    const targetRoleCell = `'[PSL26] Playersheet'!O${player.rowNumber}`;
    const formattedTeamValue = String(newTeamName).trim().toUpperCase();
    const formattedRoleValue = String(newRoleName ?? '').trim().toUpperCase() || 'PLAYER';

    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: constants.SPREADSHEET_ID,
      requestBody: {
        valueInputOption: 'USER_ENTERED',
        data: [
          { range: targetTeamCell, values: [[formattedTeamValue]] },
          { range: targetRoleCell, values: [[formattedRoleValue]] },
        ],
      },
    }, { timeout: SHEETS_REQUEST_TIMEOUT_MS });

    return { success: true, cells: [targetTeamCell, targetRoleCell], values: [formattedTeamValue, formattedRoleValue] };
  } catch (error) {
    const safeError = safeSheetsError('player team write', error);
    console.error(`❌ [Google Sheets] ${safeError.message}`);
    return { success: false, reason: safeError.message };
  }
}

async function restorePlayerSheetState(robloxId, previousTeamName, previousRoleName, updatedTeamName, budgetTeamName) {
  const previousTeam = String(previousTeamName || 'F/A').trim().toUpperCase();
  const previousRole = String(previousRoleName || 'PLAYER').trim().toUpperCase();
  let player = await getPlayerSheetInfo(robloxId);
  if (!player) throw new Error('Player could not be found while verifying the Playersheet rollback.');

  const alreadyRestored = isPlayerAssignedToTeam(player, previousTeam)
    && String(player.role || 'PLAYER').trim().toUpperCase() === previousRole;
  if (!alreadyRestored) {
    if (!isPlayerAssignedToTeam(player, updatedTeamName)) {
      throw new Error('Playersheet team changed unexpectedly; rollback was not attempted.');
    }

    const sheetWrite = await updatePlayerTeamInSheet(
      robloxId,
      previousTeam,
      previousRole,
      updatedTeamName,
    );
    if (!sheetWrite.success) {
      throw new Error(sheetWrite.reason || 'Playersheet rollback failed.');
    }
  }

  player = await getPlayerSheetInfo(robloxId);
  if (!player
    || !isPlayerAssignedToTeam(player, previousTeam)
    || String(player.role || 'PLAYER').trim().toUpperCase() !== previousRole) {
    throw new Error('Playersheet rollback could not be verified.');
  }

  const team = await getTeamSheetInfo(budgetTeamName);
  if (!Number.isFinite(team?.budget)) {
    throw new Error(`Restored budget for ${budgetTeamName} could not be read from the Squadsheets.`);
  }
  return team;
}

module.exports = {
  parseCurrency,
  formatCurrency,
  formatBudgetChange,
  normalizeRobloxId,
  isPlayerAssignedToTeam,
  safeSheetsError,
  fetchSheetRange,
  getPlayerSheetInfo,
  getTeamSheetInfo,
  getContractData,
  validateSheetContract,
  updatePlayerTeamInSheet,
  restorePlayerSheetState,
};