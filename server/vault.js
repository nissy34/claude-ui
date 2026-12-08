// Saved SSO sign-ins: a username and password per sign-in site, filled into pages of the sign-in
// browser (browser.js) when that site asks for them. Encrypted at rest; never sent back to the web UI,
// never given to Claude, never logged.
//
// Layout of <dataDir>/sign-in-vault.json:
//   sites:   [{ id, origin, label, updated }]        plain, so Settings can list sites while locked
//   kdf:     { salt, N, r, p }                        scrypt parameters for the passphrase
//   wrapped: AES-256-GCM(key = scrypt(passphrase), the random data key)
//   secrets: AES-256-GCM(key = data key, { [id]: { username, password } })
// The data key lives only in this process's memory once unlocked. "Stay unlocked after restarts"
// writes it to <dataDir>/sign-in-vault.key (0600), which trades protection from anything that can
// read the server's files (a chat's shell, for one) for autofill that survives restarts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const SCRYPT = { N: 1 << 15, r: 8, p: 1 };
const MAX_SITES = 200;

const files = (dir = config.dataDir) => ({ vault: path.join(dir, 'sign-in-vault.json'), key: path.join(dir, 'sign-in-vault.key') });

function seal(key, obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function open(key, box) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  d.setAuthTag(Buffer.from(box.tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(box.data, 'base64')), d.final()]).toString('utf8'));
}

const kek = (pass, kdf) => crypto.scryptSync(String(pass).normalize('NFC'), Buffer.from(kdf.salt, 'base64'), 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 128 * kdf.N * kdf.r * 2 });

/** The origin a saved sign-in is for: scheme://host[:port], from a URL or a bare host.
 *  A local MCP sign-in page is saved under "mcp:server/<name>", the MCP server's configured name, or
 *  "mcp:<fingerprint>" of its exact command when it has no name of the user's own (local-signin.js). */
export function originOf(u) {
  let s = String(u || '').trim();
  if (!s) return null;
  if (/^mcp:[0-9a-f]{64}$/.test(s) || MCP_NAMED.test(s)) return s;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
  try {
    const url = new URL(s);
    if (!/^https?:$/.test(url.protocol) || !url.hostname) return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

const MCP_NAMED = /^mcp:server\/[\w.:-]{1,80}(@[0-9a-f]{12})?$/;
/** The MCP server name of a "mcp:server/<name>" origin, or null. */
export const mcpNameOf = (o) => (MCP_NAMED.test(String(o || '')) ? String(o).slice('mcp:server/'.length) : null);
const hostLabel = (o) => mcpNameOf(o)?.split('@')[0] || (o.startsWith('mcp:') ? 'Local MCP sign-in' : new URL(o).host);

export function createVault({ dir } = {}) {
  const f = files(dir);
  let doc = null; // the file's contents
  let key = null; // the data key, when unlocked
  let secrets = null; // decrypted secrets, when unlocked
  const listeners = new Set();
  const changed = () => listeners.forEach((fn) => fn());

  function read() {
    try {
      doc = JSON.parse(fs.readFileSync(f.vault, 'utf8'));
    } catch {
      doc = null;
    }
    return doc;
  }
  function write() {
    const tmp = `${f.vault}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, f.vault);
  }
  function saveSecrets() {
    doc.secrets = seal(key, secrets);
    write();
  }
  // A site removed while locked leaves its secret sealed: drop it once we can.
  function dropOrphans() {
    const ids = new Set(doc.sites.map((s) => s.id));
    const orphans = Object.keys(secrets).filter((id) => !ids.has(id));
    for (const id of orphans) delete secrets[id];
    if (orphans.length) saveSecrets();
  }

  // Start unlocked if the user chose to keep the key on disk.
  read();
  if (doc) {
    try {
      const k = Buffer.from(fs.readFileSync(f.key, 'utf8').trim(), 'base64');
      if (k.length === 32) {
        secrets = open(k, doc.secrets);
        key = k;
        dropOrphans();
      }
    } catch {
      key = null;
      secrets = null;
    }
  }

  const api = {
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    status() {
      return {
        setUp: !!doc,
        unlocked: !!key,
        remember: !!doc && fs.existsSync(f.key),
        sites: (doc?.sites || []).map((s) => ({ ...s, username: key ? secrets[s.id]?.username || '' : null })),
      };
    },
    setup(passphrase, { remember = false } = {}) {
      if (doc) throw new Error('Saved sign-ins are already set up');
      if (String(passphrase || '').length < 8) throw new Error('Use a passphrase of at least 8 characters');
      const kdf = { salt: crypto.randomBytes(16).toString('base64'), ...SCRYPT };
      key = crypto.randomBytes(32);
      secrets = {};
      doc = { v: 1, sites: [], kdf, wrapped: seal(kek(passphrase, kdf), { key: key.toString('base64') }), secrets: null };
      saveSecrets();
      api.remember(remember);
      changed();
      return api.status();
    },
    unlock(passphrase) {
      if (!read()) throw new Error('Saved sign-ins are not set up');
      let k;
      try {
        k = Buffer.from(open(kek(passphrase, doc.kdf), doc.wrapped).key, 'base64');
      } catch {
        throw new Error('Wrong passphrase');
      }
      secrets = open(k, doc.secrets);
      key = k;
      dropOrphans();
      changed();
      return api.status();
    },
    lock() {
      key = null;
      secrets = null;
      changed();
      return api.status();
    },
    /** Keep the data key on disk so the vault opens by itself after a restart (or stop keeping it). */
    remember(on) {
      if (on) {
        if (!key) throw new Error('Unlock first');
        fs.writeFileSync(f.key, key.toString('base64'), { mode: 0o600 });
      } else fs.rmSync(f.key, { force: true });
      changed();
      return api.status();
    },
    changePassphrase(oldPass, newPass) {
      if (String(newPass || '').length < 8) throw new Error('Use a passphrase of at least 8 characters');
      api.unlock(oldPass);
      doc.kdf = { salt: crypto.randomBytes(16).toString('base64'), ...SCRYPT };
      doc.wrapped = seal(kek(newPass, doc.kdf), { key: key.toString('base64') });
      write();
      return api.status();
    },
    /** Forget everything (for a forgotten passphrase). */
    reset() {
      fs.rmSync(f.vault, { force: true });
      fs.rmSync(f.key, { force: true });
      doc = null;
      key = null;
      secrets = null;
      changed();
      return api.status();
    },
    /** Add or update a site. An empty password keeps the saved one. */
    save({ id, origin, label, username, password, exact }) {
      if (!key) throw new Error('Unlock saved sign-ins first');
      const o = originOf(origin);
      if (!o) throw new Error('Give the sign-in page address, like https://login.example.com');
      username = String(username || '').trim();
      if (!username) throw new Error('Username is required');
      const taken = doc.sites.find((s) => s.origin === o);
      if (taken && taken.id !== id) throw new Error(`A password is already saved for ${o.startsWith('mcp:') ? 'this MCP server' : hostLabel(o)} (${taken.label}). Edit that one instead.`);
      let site = id ? doc.sites.find((s) => s.id === id) : null;
      if (id && !site) throw new Error('That saved sign-in no longer exists');
      if (!site && !password) throw new Error('Password is required');
      if (!site) {
        if (doc.sites.length >= MAX_SITES) throw new Error('Too many saved sign-ins');
        site = { id: crypto.randomBytes(6).toString('hex') };
        doc.sites.push(site);
      }
      Object.assign(site, { origin: o, label: String(label || '').trim().slice(0, 80) || site.label || hostLabel(o), updated: Date.now() });
      if (exact) site.exact = true; // saved for an exact command on purpose (a repo's MCP server), not an old entry
      secrets[site.id] = { username, password: password ? String(password) : secrets[site.id]?.password || '' };
      saveSecrets();
      changed();
      return api.status();
    },
    /** Move a saved sign-in to another origin (an old MCP fingerprint entry to the server's name). */
    rekey(from, to, label) {
      const site = doc?.sites.find((s) => s.origin === from);
      if (!site || from === to || doc.sites.some((s) => s.origin === to)) return false;
      Object.assign(site, { origin: to, label: String(label || site.label).slice(0, 80) }, { exact: undefined });
      write();
      changed();
      return true;
    },
    removeMany(ids) {
      const drop = new Set(ids);
      if (!doc || !doc.sites.some((s) => drop.has(s.id))) return api.status();
      doc.sites = doc.sites.filter((s) => !drop.has(s.id));
      if (key) {
        for (const id of drop) delete secrets[id];
        saveSecrets();
      } else write();
      changed();
      return api.status();
    },
    remove(id) {
      if (!doc) return api.status();
      doc.sites = doc.sites.filter((s) => s.id !== id);
      if (key) {
        delete secrets[id];
        saveSecrets();
      } else write(); // its secret stays sealed until the next unlock drops it (dropOrphans)
      changed();
      return api.status();
    },
    /** For the sign-in browser only: the saved sign-in for the page at url, or why there is none. */
    lookup(url) {
      const o = originOf(url);
      const site = o && doc?.sites.find((s) => s.origin === o);
      if (!site) return { state: 'none' };
      if (!key) return { state: 'locked', site: site.label };
      const sec = secrets[site.id];
      return sec ? { state: 'ok', site: site.label, username: sec.username, password: sec.password } : { state: 'none' };
    },
    hasSite(url) {
      const o = originOf(url);
      return !!(o && doc?.sites.some((s) => s.origin === o));
    },
  };
  return api;
}

let shared;
export const vault = () => (shared ||= createVault());
