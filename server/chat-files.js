// The chat's own files the UI edits: a file from the Files pane, the folder's CLAUDE.md /
// CLAUDE.local.md (Instructions) and Claude Code's auto memory for the folder (Memory), like
// Desktop's Environment card.
import fs from 'node:fs';
import path from 'node:path';
import { writeFileSafe } from './git.js';
import { memoryDir } from './project-memory.js';

const INSTRUCTION_FILES = ['CLAUDE.md', 'CLAUDE.local.md'];
const MEMORY_NAME = /^[\w.-]+\.md$/;

function readText(file) {
  try {
    const st = fs.statSync(file);
    return { exists: true, content: fs.readFileSync(file, 'utf8').slice(0, 200_000), mtimeMs: Math.floor(st.mtimeMs) };
  } catch {
    return { exists: false, content: '', mtimeMs: 0 };
  }
}

export function mountChatFiles(app, { wrap, getSessionById, workRoots, pickRoot }) {
  const folderOf = (s) => {
    if (s.meta.noFolder || !s.meta.cwd) throw new Error('This chat has no folder');
    return s.meta.cwd;
  };

  // Files pane: save an edit (refuses when the file changed on disk since it was loaded, unless force).
  app.put(
    '/api/file',
    wrap(async (req, res) => {
      const s = getSessionById(req.body?.session);
      const root = pickRoot(workRoots(s), req.body?.root);
      res.json(writeFileSafe(root.path, String(req.body?.path || ''), req.body?.content, { mtimeMs: Number(req.body?.mtimeMs) || 0, force: !!req.body?.force, isNew: !!req.body?.isNew }));
    })
  );

  app.get(
    '/api/sessions/:id/instructions',
    wrap(async (req, res) => {
      const s = getSessionById(req.params.id);
      const dir = folderOf(s);
      const mem = memoryDir(dir);
      let notes = [];
      try {
        notes = fs
          .readdirSync(mem)
          .filter((f) => MEMORY_NAME.test(f))
          .map((f) => ({ name: f, size: fs.statSync(path.join(mem, f)).size }))
          .sort((a, b) => (a.name === 'MEMORY.md' ? -1 : b.name === 'MEMORY.md' ? 1 : a.name.localeCompare(b.name)));
      } catch {}
      res.json({
        folder: dir,
        instructions: INSTRUCTION_FILES.map((name) => ({ name, ...readText(path.join(dir, name)) })),
        memory: { dir: mem, files: notes },
      });
    })
  );

  app.get(
    '/api/sessions/:id/memory-file',
    wrap(async (req, res) => {
      const s = getSessionById(req.params.id);
      const name = String(req.query.name || '');
      if (!MEMORY_NAME.test(name)) throw new Error('Bad file name');
      res.json({ name, ...readText(path.join(memoryDir(folderOf(s)), name)) });
    })
  );

  app.put(
    '/api/sessions/:id/instructions',
    wrap(async (req, res) => {
      const s = getSessionById(req.params.id);
      const dir = folderOf(s);
      const { kind, name, content, mtimeMs, force, isNew } = req.body || {};
      if (kind === 'memory') {
        if (!MEMORY_NAME.test(String(name))) throw new Error('Bad file name');
        const mem = memoryDir(dir);
        fs.mkdirSync(mem, { recursive: true });
        return res.json(writeFileSafe(mem, name, content, { mtimeMs, force, isNew: !!isNew }));
      }
      if (!INSTRUCTION_FILES.includes(name)) throw new Error('Only CLAUDE.md and CLAUDE.local.md can be edited here');
      res.json(writeFileSafe(dir, name, content, { mtimeMs, force, isNew: !!isNew }));
    })
  );
}
