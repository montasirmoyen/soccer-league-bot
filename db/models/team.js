const mongoose = require('mongoose');

const teamSchema = new mongoose.Schema({
  name: { type: String, required: true, unique: true },
  roleId: { type: String, required: true },
  manager: { type: String, default: null },
  assistantManager: { type: String, default: null },
  emergencyContractsUsed: { type: Number, default: 0 },
  budgetSyncPending: { type: Boolean, default: false },
  budgetLockToken: { type: String, default: null },
  budgetLockExpiresAt: { type: Date, default: null },
});

module.exports = mongoose.model('Team', teamSchema);