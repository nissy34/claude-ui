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

/** The concrete model id a pick runs on ('' or 'default' = the account default), when known; else null. */
export function resolveModelId(pick) {
  const v = String(pick || '').trim() || 'default';
  if (/^claude-/i.test(v)) return v.replace(/\[.*\]$/, '');
  const hit = cache?.find((x) => x.value === v);
  return hit?.resolvedModel && /^claude-/i.test(hit.resolvedModel) ? hit.resolvedModel : null;
}

/**
 * The model a gateway (or the API) refused in an error text, e.g. Bifrost's
 * "API Error: 403 Model 'claude-fable-5-2' is not allowed for virtual key '…'"; else null.
 */
export function refusedModel(text) {
  const t = String(text || '');
  const m =
    /\bmodel\s+['"`]?([\w.:/@[\]-]+?)['"`]?\s+(?:is\s+)?not\s+(?:allowed|permitted|enabled)/i.exec(t) ||
    /\b(?:not\s+(?:allowed|permitted)\s+to\s+use|(?:no|does\s+not\s+have)\s+access\s+to)\s+(?:the\s+)?model\s+['"`]?([\w.:/@[\]-]+)/i.exec(t);
  return m ? m[1] : null;
}

/**
 * Why a chat asked for `model`, in words: its pick, the account default, the model its resumed
 * conversation last ran on, or Claude Code's own side work (a subagent, a summary) on another model.
 * meta: the chat's meta (model = its pick, activeModel = what the CLI reports it running).
 */
export function explainModel(model, meta, who = 'this chat', { firstRequest = false } = {}) {
  const bare = (x) => String(x || '').replace(/\[.*\]$/, '');
  const want = bare(model);
  const pick = meta?.model || '';
  const active = bare(meta?.activeModel);
  const resolved = resolveModelId(pick);
  // The advisor's model rides in the chat's own requests: named by the CLI (get_settings), or the
  // refusal came before the chat's model said a word (no subagent can have started yet).
  if (active !== want && ((meta?.advisorModel && bare(meta.advisorModel) === want) || (firstRequest && active)))
    return { source: 'advisor', text: `${want} is Claude Code's advisor model (the advisorModel setting, or /advisor), which it adds to every request; ${who} itself runs ${active || pick || 'the default model'}` };
  if (pick && (resolved === want || bare(pick) === want)) return { source: 'picked', text: `${want} is the model picked for ${who}${bare(pick) !== want ? ` ("${pick}")` : ''}` };
  if (!pick && resolved === want) return { source: 'default', text: `no model is picked for ${who}, and ${want} is the account's default model` };
  if (active === want) return { source: 'conversation', text: `${who} was running ${want}${pick ? `, although "${pick}" is picked` : ' (no model is picked, and the conversation kept the model it last ran on)'}` };
  if (active && active !== want) return { source: 'side', text: `${who} runs ${active}; Claude Code asked for ${want} for side work (a subagent, or a background task such as a summary)` };
  return { source: 'unknown', text: `${who} asked for ${want}` };
}

/** One sentence for a turn that failed because the gateway won't serve a model, or null. */
export function modelRefusalNote(text, meta, { who = 'this chat', gateway = true, firstRequest = false } = {}) {
  const model = refusedModel(text);
  if (!model) return null;
  const why = explainModel(model, meta, who, { firstRequest });
  const where = gateway ? 'The AI gateway does not allow' : 'Your account does not allow';
  if (why.source === 'advisor') return { model, source: why.source, text: `${where} ${model} for your key: ${why.text}.${gateway ? ' The advisor is now turned off for chats on the gateway (Settings > Account can turn it back on).' : ' Turn the advisor off with /advisor, or change advisorModel.'}` };
  const fix = why.source === 'side' ? 'Pick a model your key allows for side work, or ask your gateway admin to allow it.' : 'Pick another model in the model menu (or ask your gateway admin to allow it), then try again.';
  return { model, source: why.source, text: `${where} ${model} for your key: ${why.text}. ${fix}` };
}
