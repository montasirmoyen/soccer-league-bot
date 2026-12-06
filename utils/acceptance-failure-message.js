function getAlreadyContractedFailureMessage(activeContract, formatTeamName) {
  const activeTeamName = activeContract?.teamName;
  if (!activeTeamName) {
    return 'An active contract was detected, but its team could not be confirmed. Please contact staff.';
  }

  return `You are already registered with **${formatTeamName(activeTeamName)}**.`;
}

module.exports = { getAlreadyContractedFailureMessage };
