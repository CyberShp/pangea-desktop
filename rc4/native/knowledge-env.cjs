// Only forward settings selected by the desktop operator. The instance owns
// its cache and tickets, and never accepts a home override from its caller.
module.exports = function knowledgeSettings(source) {
  const settings = {}
  for (const key of [
    'PANGEA_LOCAL_SKILLS_ROOT',
    'PANGEA_CASE_SEMANTIC_CLI', 'PANGEA_CASE_SEMANTIC_MODEL', 'PANGEA_CASE_SEMANTIC_CACHE', 'PANGEA_LIVE_READ_GRANTS',
    'PANGEA_VERIFY_KNOWLEDGE_PACK', 'PANGEA_VERIFY_OFFICIAL_KNOWLEDGE_PACK',
    'PANGEA_TEAM_CONNECTION', 'PANGEA_TEAM_KNOWLEDGE_DIR', 'PANGEA_TEAM_KNOWLEDGE_ROLE', 'PANGEA_TEAM_KNOWLEDGE_ID',
    'PANGEA_REQUIRE_TERMINAL_PROOF', 'PANGEA_REQUIRE_VERIFIED_GUIDES',
    'PANGEA_PRECISION_MODEL', 'PANGEA_PRECISION_OPENCODE', 'PANGEA_PRECISION_UV', 'PANGEA_PRECISION_WHEELHOUSE'
  ]) {
    const value = source[key]?.trim()
    if (value) settings[key] = value
  }
  return settings
}
