import { useEffect, useState } from 'react';
import { api } from './api.js';

// The models this account can use, as the claude CLI reports them (fetched once per page load).
let cache = null;
let inflight = null;

export function loadModels() {
  if (cache) return Promise.resolve(cache);
  inflight ||= api('/api/claude/models')
    .then((r) => (cache = (r.models || []).map((m) => ({ ...m, id: m.value === 'default' ? '' : m.value }))))
    .catch(() => {
      inflight = null;
      return [];
    });
  return inflight;
}

export function useModels() {
  const [models, setModels] = useState(cache || []);
  useEffect(() => {
    let live = true;
    loadModels().then((m) => live && setModels(m));
    return () => {
      live = false;
    };
  }, []);
  return models;
}

const bare = (id) => (id || '').replace(/\[.*\]$/, '');

/** The model entry for a picked id, or for the model actually running. */
export function findModel(models, id, active) {
  if (id) return models.find((m) => m.id === id) || models.find((m) => m.resolvedModel === bare(id));
  const def = models.find((m) => m.id === '');
  const resolved = bare(active) || def?.resolvedModel;
  return models.find((m) => m.id && m.resolvedModel === resolved) || def;
}

/**
 * The name of the model actually running when it is not the one picked (e.g. "Opus" picked, but the
 * CLI reports Fable), else null. Only when both are known as concrete model ids.
 */
export function runningOther(models, id, active) {
  const run = bare(active);
  if (!id || !/^claude-/i.test(run)) return null;
  const pick = models.find((m) => m.id === id);
  const want = pick?.resolvedModel || (/^claude-/i.test(id) ? bare(id) : null);
  if (!want || want === run) return null;
  const hit = models.find((m) => m.id && m.resolvedModel === run && !m.id.startsWith('claude-')) || models.find((m) => m.resolvedModel === run);
  return hit?.displayName || run.replace(/^claude-/, '');
}

/** "Opus 5.5": the versioned name to show on buttons (what runs, when that differs from the pick). */
export function modelLabel(models, id, active) {
  const other = runningOther(models, id, active);
  if (other) return other;
  const m = findModel(models, id, active);
  if (m && m.id) return m.displayName;
  if (id) return id.replace(/^claude-/, '');
  return active ? bare(active).replace(/^claude-/, '') : 'Model';
}
