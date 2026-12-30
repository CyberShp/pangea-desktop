// Minimal standalone pangea-verify Topo adapter for a normalized JSON file.
export function adaptTopology(rawInput, context = {}) {
  const data = JSON.parse(rawInput)
  const profile = data.profile ?? data
  if (!profile.id || !profile.name || !profile.nodes || Array.isArray(profile.nodes)) {
    throw new Error("需要规范拓扑的 id、name、nodes")
  }
  return profile
}
