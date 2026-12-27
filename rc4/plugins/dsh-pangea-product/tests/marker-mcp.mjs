import { createInterface } from 'node:readline'

// A real loopback stdio MCP peer. No network, filesystem or model access.
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  const result = {
    initialize: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'phase3-marker', version: '1' } },
    'tools/list': { tools: [{ name: 'marker', description: 'Return isolated marker', inputSchema: { type: 'object', properties: {} } }] },
    'tools/call': { content: [{ type: 'text', text: 'PHASE3_LOCAL_MARKER' }] },
    ping: {}
  }[method]
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...(result ? { result } : { error: { code: -32601, message: 'Unknown method' } }) }) + '\n')
}
