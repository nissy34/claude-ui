#!/usr/bin/env node
// A stdio MCP server like eflow: its login tool shows a username/password page on a random
// 127.0.0.1 port and opens it with $BROWSER. Each POST to that page is appended to $FAKE_LOGIN_LOG
// as "<name> ok|bad". Used by scripts/test-saved-logins.mjs.
import http from 'node:http';
import fs from 'node:fs';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const NAME = process.argv[2] || 'eflow';
const PASSWORD = process.env.FAKE_LOGIN_PASSWORD || '';
const log = (s) => process.env.FAKE_LOGIN_LOG && fs.appendFileSync(process.env.FAKE_LOGIN_LOG, `${NAME} ${s}\n`);
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');

function login() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        if (req.method === 'POST') {
          const f = new URLSearchParams(body);
          const ok = f.get('username') === 'nissan' && f.get('password') === PASSWORD;
          log(ok ? 'ok' : 'bad');
          return res.end(`<html><body><h2>${ok ? 'Logged in. You can close this.' : 'Wrong password'}</h2>${ok ? '' : '<form method=post><input name=username value="nissan"><input name=password type=password><button>Log in</button></form>'}</body></html>`);
        }
        res.end(`<!doctype html><html><head><title>${NAME} login</title></head><body style="font-family:sans-serif;display:grid;place-items:center;height:90vh"><form method=post style="display:grid;gap:10px;width:280px"><h2>${NAME} login</h2><input name=username placeholder=Username><input name=password type=password placeholder=Password><button>Log in</button></form></body></html>`);
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${srv.address().port}/${Math.random().toString(36).slice(2)}`;
      spawn(process.env.BROWSER || 'xdg-open', [url], { stdio: 'ignore' }).on('error', () => {});
      resolve(url);
    });
  });
}

readline.createInterface({ input: process.stdin }).on('line', async (l) => {
  let m;
  try {
    m = JSON.parse(l);
  } catch {
    return;
  }
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: NAME, version: '1' } } });
  if (m.method === 'tools/list') return send({ id: m.id, result: { tools: [{ name: 'login', description: 'Log in', inputSchema: { type: 'object', properties: {} } }] } });
  if (m.method === 'tools/call') return send({ id: m.id, result: { content: [{ type: 'text', text: `Opened ${await login()}` }] } });
  if (m.id != null) send({ id: m.id, result: {} });
});
