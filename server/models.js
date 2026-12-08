// The models this account can use, as the CLI reports them (initialize control request: the
// same list the SDK's supportedModels() returns). Cached, refreshed by chats as they start.
import { spawn } from 'node:child_process';
import { config } from './config.js';
import { claudeEnv, onGatewayChange, withGatewayArgs } from './gateway.js';
import { resolveCommand } from './launch.js';

let cache = null;
let cachedAt = 0;
let inflight = null;
let generation = 0; // bumped when the gateway switches: lists from processes started before it are stale

/** Pass to setModels with a list from a process started now, so a list from before a gateway switch is dropped. */
export function modelsGeneration() {
  return generation;
}

export function setModels(list, gen = generation) {
  if (gen !== generation) return;
  cache = list.map((x) => ({
    value: x.value,
    resolvedModel: x.resolvedModel || x.value,
    displayName: x.displayName || x.value,
    description: x.description || '',
    efforts: x.supportedEffortLevels || [],
  }));
  cachedAt = Date.now();
}

/** The last model list seen (no CLI call); null until a chat or Settings asked once. */
export function cachedModels() {
  return cache;
}

/**
 * Start the CLI just long enough to answer the initialize control request (no prompt, no turn), in
 * `cwd`, and return its answer ({commands, models, ...}) or null. MCP servers are left out
 * (--strict-mcp-config): they're slow to start, and can open sign-ins. Hooks are off too: nobody
 * started a chat, so a folder's hooks shouldn't run.
 */
export function probeCli(cwd = config.projectsRoot, { addDirs = [], timeoutMs = 20_000 } = {}) {
  return new Promise((resolve) => {
    // In gateway mode (CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY) the CLI adds the gateway's
    // Claude models to this list, marked "From gateway".
    const env = claudeEnv();
    const cmd = resolveCommand(config.claudeBin, withGatewayArgs([...config.claudeArgs, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--settings', JSON.stringify({ disableAllHooks: true }), ...addDirs.flatMap((d) => ['--add-dir', d])]));
    let p;
    try {
      p = spawn(cmd.file, cmd.args, { env, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {
      return resolve(null);
    }
    let buf = '';
    const done = (v) => {
      clearTimeout(t);
      try {
        p.kill();
      } catch {}
      resolve(v);
    };
    const t = setTimeout(() => done(null), timeoutMs);
    p.on('error', () => done(null));
    p.on('close', () => done(null));
    p.stdin.on('error', () => {});
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'control_response' && msg.response?.request_id === 'probe') return done(msg.response.subtype === 'error' ? null : msg.response.response || null);
        } catch {}
      }
    });
    p.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'probe', request: { subtype: 'initialize' } }) + '\n');
  });
}

async function fetchFromCli() {
  return (await probeCli())?.models || null;
}

// Switching the gateway on or off changes what the account can use.
onGatewayChange(() => {
  generation++;
  cache = null;
  cachedAt = 0;
});

export async function getModels() {
  if (cache && Date.now() - cachedAt < 30 * 60_000) return cache;
  const gen = generation;
  inflight ||= fetchFromCli().then((list) => {
    inflight = null;
    if (list) setModels(list, gen);
    return cache;
  });
  return (await inflight) || cache || [];
}
