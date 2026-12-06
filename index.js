require('dotenv').config();

const {
  Client,
  Collection,
  GatewayIntentBits,
  ActivityType,
  Events,
  MessageFlags
} = require('discord.js');
const { loadCommands } = require('./bot/load-commands');
const { registerCommands } = require('./bot/register-commands');
const { startHealthServer } = require('./web/health-server');
const database = require('./db/database');
const { BOT_TOKEN } = require('./config/constants');
const { safeReply, safeDeferReply } = require('./utils/discord-helpers');
const { logError, replyWithError } = require('./utils/error-handler');
const { logCommandResult } = require('./utils/log-helpers');
const { registerGroupRankingHandler } = require('./handlers/group-ranking');
const {
  createContractAcceptanceHandler,
  isContractAcceptanceButton,
} = require('./handlers/contract-acceptance');
const {
  createDemandAcceptanceHandler,
  isDemandButton,
} = require('./handlers/demand-acceptance');
const guildMemberRemoveEvent = require('./handlers/guild-member-remove');
const { updateTeamsRoster } = require('./utils/roster-updater');
const { updateLeagueStatusEmbed } = require('./commands/league-status');
const { updateTransferWindowEmbed } = require('./commands/transfer-window');

class UserFacingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UserFacingError';
  }
}

class TimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TimeoutError';
  }
}

const TIMERS = {
  DEFAULT_COMMAND_COOLDOWN_MS: 2000,
  MANAGING_COMMAND_COOLDOWN_MS: 4000,
  BUTTON_COOLDOWN_MS: 1000,
  COMMAND_EXECUTION_TIMEOUT_MS: 60000,
  TEAM_BUDGET_COMMAND_TIMEOUT_MS: 5 * 60 * 1000,
  CONTRACT_COMMAND_TIMEOUT_MS: 2 * 60 * 1000,
  ROSTER_COMMAND_TIMEOUT_MS: 2 * 60 * 1000,
  MATCH_NOTIFICATION_TIMEOUT_MS: 10 * 60 * 1000,
  BULK_DM_TIMEOUT_MS: 14 * 60 * 1000,
  GROUP_SYNC_COMMAND_TIMEOUT_MS: 14 * 60 * 1000,
  ACCEPT_FLOW_TIMEOUT_MS: 5 * 60 * 1000,
  GUILD_FETCH_TIMEOUT_MS: 15000,
  NOTIFICATION_TIMEOUT_MS: 5000,
  PLAYER_OPERATION_LOCK_MS: 15 * 60 * 1000,
  CLEANUP_INTERVAL_MS: 10 * 60 * 1000,
};

const COMMAND_EXECUTION_TIMEOUTS = {
  appoint: TIMERS.TEAM_BUDGET_COMMAND_TIMEOUT_MS,
  release: TIMERS.TEAM_BUDGET_COMMAND_TIMEOUT_MS,
  disband: TIMERS.TEAM_BUDGET_COMMAND_TIMEOUT_MS,
  contract: TIMERS.CONTRACT_COMMAND_TIMEOUT_MS,
  'emergency-contract': TIMERS.CONTRACT_COMMAND_TIMEOUT_MS,
  roster: TIMERS.ROSTER_COMMAND_TIMEOUT_MS,
  'view-profile': TIMERS.ROSTER_COMMAND_TIMEOUT_MS,
  'match-inform': TIMERS.MATCH_NOTIFICATION_TIMEOUT_MS,
  dm: TIMERS.BULK_DM_TIMEOUT_MS,
  'group-sync': TIMERS.GROUP_SYNC_COMMAND_TIMEOUT_MS,
};

const MANAGING_COMMANDS = [
  'contract', 'emergency-contract', 'release', 'scout', 'scrim', 'appoint', 'disband', 'match=inform', 'group-sync'
];

const userCooldowns = new Map();
const buttonCooldowns = new Map();
const playerOperations = new Map();
const inFlightCommands = new Map();

function hasUserCooldown(userId, command) {
  const key = `${userId}:${command}`;
  const data = userCooldowns.get(key);
  if (!data) return false;
  if (Date.now() < data.coolUntilMs) return true;
  userCooldowns.delete(key);
  return false;
}

function setUserCooldown(userId, command, cooldownMs = TIMERS.DEFAULT_COMMAND_COOLDOWN_MS) {
  userCooldowns.set(`${userId}:${command}`, { coolUntilMs: Date.now() + cooldownMs });
}

function hasButtonCooldown(userId, messageId) {
  const key = `${userId}:${messageId}`;
  const timestamp = buttonCooldowns.get(key);
  if (!timestamp) return false;
  if (Date.now() - timestamp < TIMERS.BUTTON_COOLDOWN_MS) return true;
  buttonCooldowns.delete(key);
  return false;
}

function setButtonCooldown(userId, messageId) {
  buttonCooldowns.set(`${userId}:${messageId}`, Date.now());
}

function checkPlayerOperationConflict(playerId) {
  const existing = playerOperations.get(playerId);
  if (!existing) return null;
  if (existing.expiresAt > Date.now()) return existing;
  playerOperations.delete(playerId);
  return null;
}

function recordPlayerOperation(playerId, operation, teamName) {
  playerOperations.set(playerId, {
    operation,
    teamName,
    expiresAt: Date.now() + TIMERS.PLAYER_OPERATION_LOCK_MS,
  });
}

function clearPlayerOperation(playerId) {
  playerOperations.delete(playerId);
}

function cleanupExpiredEntries() {
  const now = Date.now();
  for (const [key, data] of userCooldowns) {
    if (now >= data.coolUntilMs) userCooldowns.delete(key);
  }
  for (const [key, timestamp] of buttonCooldowns) {
    if (now - timestamp >= TIMERS.BUTTON_COOLDOWN_MS) buttonCooldowns.delete(key);
  }
  for (const [key, data] of playerOperations) {
    if (now >= data.expiresAt) playerOperations.delete(key);
  }
}

function withTimeout(promise, ms, timeoutMessage) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new TimeoutError(timeoutMessage)),
      ms,
    );

    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });
}

async function safeRespond(interaction, payload) {
  const sent = await safeReply(interaction, payload);
  if (!sent) {
    console.error('❌ Failed to send response to user.');
  }
}

async function bootstrap() {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  });
  client.commands = new Collection();

  startHealthServer();

  await database.connectMongo();
  console.log('✅ Connected to MongoDB');

  await database.seedTeamsIfNeeded();

  const allTeams = await database.getAllTeams();
  if (!allTeams?.length) {
    console.error('❌ No teams found in the database after seeding. Exiting.');
    process.exit(1);
  }

  const commands = loadCommands(client);
  await registerCommands(commands);

  registerGroupRankingHandler(client);

  const contractAcceptance = createContractAcceptanceHandler({
    database,
    builderHelpers: require('./utils/builder-helpers'),
    updateTeamsRoster,
    withTimeout,
    timers: TIMERS,
    buttonCooldowns,
    playerOperations,
    hasButtonCooldown,
    setButtonCooldown,
    checkPlayerOperationConflict,
    recordPlayerOperation,
    clearPlayerOperation,
  });

  const demandAcceptance = createDemandAcceptanceHandler({
    database,
    builderHelpers: require('./utils/builder-helpers'),
    updateTeamsRoster,
    withTimeout,
    timers: TIMERS,
    checkPlayerOperationConflict,
    recordPlayerOperation,
    clearPlayerOperation,
  });

  client.on(guildMemberRemoveEvent.name, (...args) => guildMemberRemoveEvent.execute(...args));

  setInterval(cleanupExpiredEntries, TIMERS.CLEANUP_INTERVAL_MS).unref();

  client.once(Events.ClientReady, async () => {
    console.log(`\n🤖 Bot online as: ${client.user.tag} (${client.user.id})`);
    client.user.setPresence({
      status: 'online',
      activities: [{
        name: '/help',
        type: ActivityType.Watching
      }],
    });
    updateTeamsRoster(client);
    updateLeagueStatusEmbed(client, await database.getLeagueState());
    updateTransferWindowEmbed(client, await database.getTransferWindowState());
  });

  client.on('interactionCreate', async (interaction) => {
    if (interaction.isButton()) {
      if (isContractAcceptanceButton(interaction.customId)) {
        await contractAcceptance.handleButtonInteraction(interaction, client);
      } else if (isDemandButton(interaction.customId)) {
        await demandAcceptance.handleButtonInteraction(interaction, client);
      }
      return;
    }

    if (!interaction.isChatInputCommand()) return;

    const userId = interaction.user.id;
    const command = interaction.commandName;
    const executionKey = `${userId}:${command}`;
    const cooldown = MANAGING_COMMANDS.includes(command)
      ? TIMERS.MANAGING_COMMAND_COOLDOWN_MS
      : TIMERS.DEFAULT_COMMAND_COOLDOWN_MS;

    if (inFlightCommands.has(executionKey)) {
      return safeReply(interaction, {
        content: `⏳ Your previous /${command} request is still running. Please wait for it to finish before trying again.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (hasUserCooldown(userId, command)) {
      return safeReply(interaction, {
        content: `⏳ Please wait before using /${command} again.`,
        flags: MessageFlags.Ephemeral
      });
    }

    console.log(`\n⚡ /${interaction.commandName} by ${interaction.user.tag} (${interaction.user.id})`);

    const commandData = client.commands.get(interaction.commandName);
    if (!commandData) return;

    const inFlightToken = {};
    inFlightCommands.set(executionKey, inFlightToken);
    let commandExecution;
    try {
      if (!interaction.deferred && !interaction.replied && interaction.commandName !== 'announce') {
        await safeDeferReply(interaction, { flags: MessageFlags.Ephemeral });
      }

      commandExecution = Promise.resolve().then(() => commandData.execute(interaction));
      inFlightCommands.set(executionKey, commandExecution);
      const clearInFlightCommand = () => {
        if (inFlightCommands.get(executionKey) === commandExecution) {
          inFlightCommands.delete(executionKey);
        }
      };
      commandExecution.then(
        () => {
          clearInFlightCommand();
          setUserCooldown(userId, command, cooldown);
        },
        clearInFlightCommand
      );

      await withTimeout(
        commandExecution,
        COMMAND_EXECUTION_TIMEOUTS[command] || TIMERS.COMMAND_EXECUTION_TIMEOUT_MS,
        'Command took too long to execute'
      );

    } catch (error) {
      if (!commandExecution && inFlightCommands.get(executionKey) === inFlightToken) {
        inFlightCommands.delete(executionKey);
      }

      if (error instanceof UserFacingError) {
        await logError(error, client, { userId, command, context: 'USER_FACING_COMMAND_ERROR' });
        return await replyWithError(interaction, error);
      }

      if (error instanceof TimeoutError) {
        console.warn(`⏱️  /${command} timed out for ${interaction.user.tag}`);
        await logCommandResult(interaction, {
          type: 'error',
          title: 'Command Still Running After Response Timeout',
          command,
          result: 'The response wait limit expired, but the command continues running. Verify its final result before retrying.',
          terminalResult: 'The response wait limit expired while the command was still running.',
          error,
        });
        await safeRespond(interaction, {
          content: '⏳ This command is taking longer than expected and is still running. Please do not retry until it finishes or staff confirm the result.',
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      await logCommandResult(interaction, {
        type: 'error',
        title: 'Unexpected Command Failure',
        command,
        result: 'The command failed unexpectedly. Technical details were recorded in the terminal.',
        terminalResult: 'Command failed unexpectedly.',
        error,
      });
      await logError(error, client, { userId, command, context: 'SLASH_COMMAND_EXECUTION_ERROR' });
      await safeRespond(interaction, {
        content: '❌ Something went wrong on our end. Please try again, and open a ticket if it keeps happening.',
        flags: MessageFlags.Ephemeral
      });
    }
  });

  await client.login(BOT_TOKEN);
}

bootstrap().catch((startupError) => {
  console.error(`❌ Startup failed: ${startupError}`);
  process.exit(1);
});