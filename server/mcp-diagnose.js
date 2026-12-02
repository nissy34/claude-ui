#!/usr/bin/env node
// Built-in stdio MCP server for "Ask about this chat" helpers (server/diagnose.js). Read-only: every
// tool forwards to the main server's /internal/diagnose/* API about the helper's target session.
import { call, serve } from './mcp-stdio.js';

const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });
const TOOLS = [
  {
    name: 'overview',
    description: "The target's state as the server sees it: process, model, permission mode, waiting permission prompts and forms, queued messages, background tasks, MCP servers, CLI stderr, PR, and for project sessions the project, thread status, checklist and open decisions. Also claude-ui's commit. Start here.",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'events',
    description: "The target's event log: the rows the UI shows (user messages, assistant text, tool calls and results, permission prompts and answers, turn ends, errors, notices), newest last, each with its index and time.",
    inputSchema: {
      type: 'object',
      properties: {
        grep: str('Only rows matching this case-insensitive regular expression.'),
        kinds: { type: 'array', items: { type: 'string' }, description: 'Only these kinds: user, block, tool_result, perm, perm_done, result, error, notice, …' },
        before: num('Only rows before this index (to page back).'),
        limit: num('How many rows (default 80, at most 400).'),
      },
    },
  },
  {
    name: 'transcript',
    description: "The target's raw Claude Code transcript (.jsonl the CLI writes), one line per entry, newest last. Use when the UI log and what the CLI did may differ (subagents, meta messages, compaction).",
    inputSchema: { type: 'object', properties: { grep: str('Only lines matching this regular expression.'), before: num('Only lines before this index.'), limit: num('How many lines (default 60, at most 300).') } },
  },
  {
    name: 'project_events',
    description: "For a project thread or coordinator: the project's event log (user messages, wakes delivered, posts, decisions, thread status, PR updates, failures). For a thread, only events about it unless all is true.",
    inputSchema: { type: 'object', properties: { grep: str('Only events matching this regular expression.'), limit: num('How many events (default 80, at most 400).'), all: { type: 'boolean', description: 'Every project event, not only the ones about the target.' } } },
  },
  {
    name: 'server_logs',
    description: "The claude-ui server log (this run and the end of the previous one): errors, CLI exits with their stderr, failed API calls, sign-ins, restarts.",
    inputSchema: {
      type: 'object',
      properties: {
        grep: str('Only lines matching this regular expression.'),
        level: { type: 'string', enum: ['warn', 'error'], description: 'Only warnings and errors, or only errors.' },
        target_only: { type: 'boolean', description: "Only lines that mention the target's session id." },
        limit: num('How many lines (default 150, at most 1000).'),
      },
    },
  },
];

serve('diagnose', TOOLS, (name, a = {}) => call('POST', `/internal/diagnose/${name}`, a));
