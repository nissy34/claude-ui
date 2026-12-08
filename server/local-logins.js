// Saved passwords for local MCP sign-in pages (local-signin.js finds the server behind a page):
// which origin a page's password is saved under, moving old entries to the server's name, and which
// entries no longer belong to any configured MCP server.
//
// Before, every local entry was saved under a fingerprint of the server's exact command ("mcp:<hash>"),
// so a new version (a new commit hash in the command) made a new entry and the old one stopped matching.
// Now a server from the user's own config is saved under its name ("mcp:server/<name>"). Old entries move:
// - when their server shows its page again with the same command (exact: same fingerprint), or
// - when their label (the command as it was shown) matches exactly one configured server, versions left
//   out. If that name already has an entry, the newer of the two is kept.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { homeConfigPath } from './claude-admin.js';
import { mcpNameOf } from './vault.js';

const LEGACY = /^mcp:[0-9a-f]{64}$/;
// A folder's local-scope server is only that folder's: its key carries the folder.
const folderTag = (folder) => crypto.createHash('sha256').update(String(folder)).digest('hex').slice(0, 12);
const namedOrigin = (name, folder) => `mcp:server/${name}${folder ? '@' + folderTag(folder) : ''}`;
export const localOrigin = (who) => (who.name ? namedOrigin(who.name, who.folder) : `mcp:${who.key}`);

/** Every MCP server in the user's own config: user scope and each folder's local scope.
 *  null when the config can't be read: then nothing is called unused. */
export function configuredServers(file = homeConfigPath()) {
  let home;
  try {
    home = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!home || typeof home !== 'object') return null;
  const out = [];
  for (const [name, config] of Object.entries(home.mcpServers || {})) out.push({ name, scope: 'user', config });
  for (const [folder, p] of Object.entries(home.projects || {})) for (const [name, config] of Object.entries(p?.mcpServers || {})) out.push({ name, scope: 'local', folder, config });
  return out;
}

const bare = (c) => path.basename(String(c)).replace(/\.(exe|cmd|bat|js|mjs|cjs)$/i, '');
// The command as local-signin.js showed it in an old entry's label: paths shortened to their last part.
const shownTokens = (cfg) => [path.basename(String(cfg.command)), ...(Array.isArray(cfg.args) ? cfg.args : []).map((a) => (String(a).includes('/') ? path.basename(String(a)) : String(a)))];
// A token without its version: pkg.git@<ref>, pkg@1.2.3, pkg==1.2 all become pkg(.git).
const unversioned = (t) => t.replace(/(?<=[^@/\s])@[^\s#@/]*/g, '').replace(/(==|~=|>=|<=)[^\s#;]*/g, '');

/** Is an old entry's label the command of this configured server, any version? */
export function labelMatches(label, cfg) {
  if (!cfg?.command || typeof cfg !== 'object' || (cfg.type && cfg.type !== 'stdio')) return false;
  const lt = String(label || '').split(' ');
  const cut = String(label || '').length >= 79; // labels were cut at 80 characters (then trimmed): the last word may be partial
  const rt = shownTokens(cfg).map(unversioned);
  for (let i = 0; i < lt.length; i++) {
    if (bare(lt[i]) !== bare(rt[0])) continue; // the command, or the #! script it ran through (node npx …)
    const a = lt.slice(i).map(unversioned);
    const last = a.length - 1;
    if (cut ? a.length > 1 && a.length <= rt.length && a.every((x, j) => (j < last ? x === rt[j] : x && rt[j].startsWith(x))) : a.length === rt.length && a.every((x, j) => x === rt[j])) return true;
  }
  return false;
}

/** Move old fingerprint entries to their server's name where that is clear; merge duplicates. */
export function tidyLocal(v, servers = configuredServers()) {
  if (!servers) return;
  for (const site of v.status().sites.filter((s) => LEGACY.test(s.origin))) {
    const hits = servers.filter((s) => labelMatches(site.label, s.config));
    const ids = new Set(hits.map((s) => namedOrigin(s.name, s.folder)));
    if (ids.size !== 1) continue; // none, or two servers with the same command (differing in env, or folders): can't tell
    adopt(v, site.origin, [...ids][0], hits[0].name, site.updated);
  }
}

/** Move the entry at `from` to `to` (label: its new label, or keep the old one); if `to` already has
 *  one, keep the newer and drop the other. */
export function adopt(v, from, to, label, updated) {
  const sites = v.status().sites;
  const old = sites.find((s) => s.origin === from);
  const have = sites.find((s) => s.origin === to);
  if (!old) return;
  if (!have) return v.rekey(from, to, label);
  if ((updated ?? old.updated ?? 0) > (have.updated || 0)) {
    v.removeMany([have.id]);
    v.rekey(from, to, label);
  } else v.removeMany([old.id]);
}

/** Status for the UI: each local entry says which MCP server it is for, and whether that still exists. */
export function withMcp(status, servers = configuredServers()) {
  const known = servers && new Set(servers.map((s) => namedOrigin(s.name, s.folder)));
  return {
    ...status,
    sites: (status.sites || []).map((s) => {
      const name = mcpNameOf(s.origin);
      if (name) return { ...s, mcp: { name: name.split('@')[0], unused: !!known && !known.has(s.origin) } };
      // An exact-command entry: one saved now is a repo's server, in use; an old one is unused when its
      // command (its label) is no configured server's.
      if (LEGACY.test(s.origin)) return { ...s, mcp: { exact: true, unused: !!servers && !s.exact && !servers.some((x) => labelMatches(s.label, x.config)) } };
      return s;
    }),
  };
}

/** Ids of the local entries no configured MCP server uses. */
export const unusedIds = (status, servers) => withMcp(status, servers).sites.filter((s) => s.mcp?.unused).map((s) => s.id);
