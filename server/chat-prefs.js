// Server-side chat settings that background work needs (the browser's own prefs live in
// localStorage): auto-archive after a PR merges or closes, where worktrees go and their branch
// prefix. Stored in ~/.claude-web/chat-prefs.json.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const FILE = () => path.join(config.dataDir, 'chat-prefs.json');
const DEFAULTS = { autoArchive: false, worktreeDir: '', branchPrefix: 'claude/' };
let cache = null;

export function chatPrefs() {
  if (cache) return cache;
  try {
    cache = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(FILE(), 'utf8')) };
  } catch {
    cache = { ...DEFAULTS };
  }
  return cache;
}

/** Saves the known keys of `patch`, cleaned up. Returns the new prefs. */
export function setChatPrefs(patch = {}) {
  const next = { ...chatPrefs() };
  if (typeof patch.autoArchive === 'boolean') next.autoArchive = patch.autoArchive;
  if (typeof patch.worktreeDir === 'string') next.worktreeDir = patch.worktreeDir.trim();
  if (typeof patch.branchPrefix === 'string') {
    // A git ref prefix: letters, digits and - _ . /, ending in / or -; empty means the default.
    let p = patch.branchPrefix.trim().replace(/[^\w./-]+/g, '-').replace(/^[/.-]+/, '').replace(/\.\.+/g, '.');
    if (p && !/[/-]$/.test(p)) p += '/';
    next.branchPrefix = p || DEFAULTS.branchPrefix;
  }
  if (next.worktreeDir && !path.isAbsolute(next.worktreeDir)) throw new Error('The worktree folder must be a full path (or empty for the default)');
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(FILE(), JSON.stringify(next, null, 2));
  cache = next;
  return next;
}
