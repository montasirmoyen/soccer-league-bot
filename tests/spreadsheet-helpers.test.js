const test = require('node:test');
const assert = require('node:assert/strict');

process.env.SPREADSHEET_ID = 'test-spreadsheet-id';
process.env.DEVELOPMENT_SPREADSHEET_ID = 'test-spreadsheet-id';
process.env.GOOGLE_CREDENTIALS = JSON.stringify({
  client_email: 'test@example.com',
  private_key: 'unused-test-key',
});

const {
  formatCurrency,
  formatBudgetChange,
  isPlayerAssignedToTeam,
  normalizeRobloxId,
  parseCurrency,
  safeSheetsError,
} = require('../utils/spreadsheet-helpers');

test('parseCurrency keeps negative values including accounting notation', () => {
  assert.equal(parseCurrency('-$325,000'), -325000);
  assert.equal(parseCurrency('($325,000)'), -325000);
  assert.equal(parseCurrency('($1,200.50)'), -1200.5);
  assert.equal(parseCurrency('$845,000'), 845000);
});

test('parseCurrency rejects missing and malformed financial values', () => {
  assert.equal(parseCurrency(''), null);
  assert.equal(parseCurrency('N/A'), null);
  assert.equal(parseCurrency(Number.POSITIVE_INFINITY), null);
});

test('formatCurrency uses en-US formatting and places the negative sign before dollars', () => {
  assert.equal(formatCurrency(845000), '$845,000');
  assert.equal(formatCurrency(-325000), '-$325,000');
  assert.equal(formatCurrency(null), 'N/A');
});

test('budget change is not presented as applied when Sheets did not sync', () => {
  assert.equal(
    formatBudgetChange(1000000, 1775000, false),
    'Not updated — spreadsheet sync pending; staff notified.',
  );
  assert.equal(formatBudgetChange(1000000, 1775000, true), '$1,000,000 ➔ $1,775,000');
});

test('normalizeRobloxId accepts only numeric identifiers', () => {
  assert.equal(normalizeRobloxId('00012345'), '12345');
  assert.equal(normalizeRobloxId(12345), '12345');
  assert.equal(normalizeRobloxId('0'), null);
  assert.equal(normalizeRobloxId('mutable-display-name'), null);
});

test('budget adjustments require the Playersheet team to match the contract team', () => {
  assert.equal(isPlayerAssignedToTeam({ currentTeam: 'BRAZIL' }, 'Brazil'), true);
  assert.equal(isPlayerAssignedToTeam({ currentTeam: 'F/A' }, 'Brazil'), false);
  assert.equal(isPlayerAssignedToTeam({ currentTeam: 'ARGENTINA' }, 'Brazil'), false);
  assert.equal(isPlayerAssignedToTeam(null, 'Brazil'), false);
});

test('safeSheetsError preserves useful network diagnostics without leaking configured secrets', () => {
  const credentials = process.env.GOOGLE_CREDENTIALS;
  const error = safeSheetsError('read', {
    code: 'ETIMEDOUT',
    message: `Request to https://example.test/${process.env.SPREADSHEET_ID} failed with ${credentials}`,
  });

  assert.match(error.message, /ETIMEDOUT/);
  assert.doesNotMatch(error.message, new RegExp(process.env.SPREADSHEET_ID));
  assert.doesNotMatch(error.message, new RegExp(credentials.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(error.message, /\[redacted URL\]/);
});

test('safeSheetsError includes the Google API status and sanitized response message', () => {
  const error = safeSheetsError('read', {
    response: {
      status: 400,
      data: {
        error: {
          status: 'INVALID_ARGUMENT',
          message: `Invalid range for ${process.env.SPREADSHEET_ID}`,
        },
      },
    },
  });

  assert.match(error.message, /HTTP 400/);
  assert.match(error.message, /INVALID_ARGUMENT/);
  assert.doesNotMatch(error.message, new RegExp(process.env.SPREADSHEET_ID));
});
