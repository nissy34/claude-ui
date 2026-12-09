// /reload-mcp [server]: reload MCP servers in a running chat or thread without restarting Claude, so a
// server added or changed in Settings (or by `claude mcp add`) is picked up and the conversation goes
// on. Handled by the web UI, never sent to Claude. The server side is mcpReload in server/mcp-admin.js.
import { api } from '../api.js';

export const RELOAD_MCP_COMMAND = { name: 'reload-mcp', description: 'Reload plugins, skills and MCP servers without restarting: picks up what was added, removed or changed since this chat started', argumentHint: '[server]' };

/** The server name ('' for all) for "/reload-mcp [server]", null for anything else. */
export function reloadMcpCommand(text, own = false) {
  const re = own ? /^\/claude-ui:reload-mcp(?:\s+(\S+))?\s*$/i : /^\/(?:claude-ui:)?reload-mcp(?:\s+(\S+))?\s*$/i;
  const m = re.exec(String(text || '').trim());
  return m ? m[1] || '' : null;
}

/** The chat (or thread) shows the outcome as a notice row. */
export const reloadMcp = (sessionId, name) => api(`/api/sessions/${sessionId}/mcp/reload`, { method: 'POST', body: { name: name || undefined } });
