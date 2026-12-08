#!/usr/bin/env node
// Built-in stdio MCP server for things a chat shows in the web UI. update_plan puts a live task
// list above the message box (the UI reads the tool call itself, so the server only acknowledges).
// publish_artifact shows a report (an existing file, or HTML/Markdown content) in the chat's
// side panel and the Artifacts gallery.
import { call, serve } from './mcp-stdio.js';

const TOOLS = [
  {
    name: 'update_plan',
    description:
      'Show the user a live task list for the work in this chat. It appears above the message box and updates each time you call it. ' +
      'Use it for multi-step work: call it once with every step when you start, then again whenever a step starts or finishes. Send the whole list each time. ' +
      'Exactly one step should be in_progress while you work; mark all completed when done.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short heading for the list, e.g. "Add dark mode".' },
        steps: {
          type: 'array',
          description: 'Every step, in order.',
          items: {
            type: 'object',
            properties: {
              step: { type: 'string', description: 'What the step does, short.' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
            },
            required: ['step', 'status'],
          },
        },
      },
      required: ['steps'],
    },
  },
  {
    name: 'publish_artifact',
    description:
      'Publish a report, page or document as an artifact: it is listed on the Artifacts page of this web UI and opens in the side panel of this chat when the user is viewing it (or when they next open it); in a project it also appears as a card on the project page. The result\'s note says which; tell the user what it says, not more. ' +
      'This is the Artifact (publish) tool of this UI: use it whenever you would publish or share an artifact, or when you made a report the user should look at. ' +
      'Pass path to publish a file that already exists (HTML, Markdown, SVG, image, PDF or CSV; an HTML file\'s relative CSS, JS and images load too), ' +
      'or content plus format to publish new HTML or Markdown. Call it once per file. Publishing only shows it to the user inside this UI; nothing is shared outside.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'An existing file to publish, absolute or relative to the working directory, e.g. "runs/2026-11-19/report.html".' },
        content: { type: 'string', description: 'The full HTML document or Markdown text to publish, when there is no file yet. Do not pass with path.' },
        format: { type: 'string', enum: ['html', 'markdown', 'svg', 'csv'], description: 'Format of content. Default: html when content starts with "<", else markdown.' },
        title: { type: 'string', description: 'Short name shown to the user, e.g. "Density run 2 report". Also names the file for content.' },
        description: { type: 'string', description: 'One sentence on what it shows.' },
      },
    },
  },
  {
    name: 'notify_user',
    description:
      'Send the user a short update that reaches them away from the screen (their phone, through the Teams bridge when it is set up). It does not wait for an answer. ' +
      'Use it sparingly, for things worth an interruption: a long run finished or failed, or something you are about to wait on. ' +
      'To ask the user something and wait for the answer, use AskUserQuestion instead; that also reaches their phone.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'One or two plain sentences, e.g. "Nightly build finished: 3 tests fail in auth, details in the chat."' } },
      required: ['text'],
    },
  },
  {
    name: 'follow_in_teams',
    description:
      "Follow this chat in Microsoft Teams (through the user's Teams bridge), or stop. While followed, your results (in a project thread: your replies to the user; in a project chat: the coordinator's posts) are also posted to this chat's own thread in the user's Teams channel, even while they use the web UI, and their replies there come back here. " +
      'Use it only when the user asks, in any words: "keep me posted in Teams", "update me on my phone", "follow this in Teams" (on), or "stop updating me in Teams" (on: false). It is the same as the user typing /teams or /teams off. You need no Teams MCP for this.',
    inputSchema: {
      type: 'object',
      properties: { on: { type: 'boolean', description: 'true (default) to follow, false to stop.' } },
    },
  },
  {
    name: 'teams_updates',
    description:
      "Send the user a periodic status update about this chat in Microsoft Teams (through their Teams bridge): every N minutes, what you are running and what not, in this chat's Teams thread (in a project chat: every thread's state and open decisions). Separate from follow_in_teams, which posts results. " +
      'Use only when the user asks, in any words: "update me every 30 minutes", "send me a status every hour in Teams" (every_minutes), or "stop the periodic updates" (every_minutes: 0). Same as the user typing /teams update every 30m or /teams update off.',
    inputSchema: { type: 'object', properties: { every_minutes: { type: 'number', description: 'Minutes between updates (5 to 1440; default 15). 0 stops them.' } } },
  },
  {
    name: 'suggest_tasks',
    description:
      'Suggest follow-up work you noticed outside the current task (a bug nearby, a missing test, a refactor) as cards the user can start with one click: in a new chat of its own (Start session), or here (Do it here). ' +
      'Use it instead of doing unrequested work yourself, and instead of a list at the end of your reply. Each task needs a short title and a self-contained prompt that a fresh chat could act on (what, where, why, how to check). At most 5. It does not wait for the user: carry on or end your turn.',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Short, verb first, e.g. "Fix the flaky login test".' },
              prompt: { type: 'string', description: 'The full instructions for whoever does it, self-contained.' },
            },
            required: ['title', 'prompt'],
          },
        },
      },
      required: ['tasks'],
    },
  },
  {
    name: 'report_review',
    description:
      'Show the findings of a code review you just did as a card: grouped by file, each with Fix this one, a walk-through that jumps to its line in the diff, and Apply fixes for the open ones. ' +
      'Call it once at the end of a review, with every finding (none: an empty list and a summary). Still write your usual short summary in the reply.',
    inputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'One or two sentences: what you reviewed and the verdict.' },
        findings: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              file: { type: 'string', description: 'Path relative to the working folder.' },
              line: { type: 'number', description: 'Line in the new version of the file, when there is one.' },
              severity: { type: 'string', enum: ['high', 'medium', 'low'] },
              title: { type: 'string', description: 'The problem in one line.' },
              detail: { type: 'string', description: 'Why it matters and how to fix it, briefly.' },
            },
            required: ['file', 'title'],
          },
        },
      },
      required: ['findings'],
    },
  },
];

serve('ui', TOOLS, (name, a = {}) => {
  if (name === 'publish_artifact') return call('POST', '/internal/artifacts/publish', a);
  if (name === 'notify_user') return call('POST', '/internal/notify', a);
  if (name === 'follow_in_teams') return call('POST', '/internal/teams-follow', a);
  if (name === 'teams_updates') return call('POST', '/internal/teams-updates', a);
  if (name === 'report_review') {
    const n = (Array.isArray(a.findings) ? a.findings : []).filter((f) => f?.file && f?.title).length;
    return { content: [{ type: 'text', text: `Shown to the user as a Code review card with ${n} finding${n === 1 ? '' : 's'}. Don't fix them unless the user asks (Fix this one and Apply fixes arrive as their messages).` }] };
  }
  if (name === 'suggest_tasks') {
    const tasks = (Array.isArray(a.tasks) ? a.tasks : []).filter((t) => t?.title && t?.prompt).slice(0, 5);
    if (!tasks.length) throw new Error('tasks is required: a list of {title, prompt}.');
    return { content: [{ type: 'text', text: `Shown to the user as ${tasks.length} card${tasks.length > 1 ? 's' : ''} with Start session and Do it here. Don't start them yourself; if the user picks Do it here, the prompt arrives as their message.` }] };
  }
  if (name !== 'update_plan') throw new Error(`Unknown tool ${name}`);
  const steps = Array.isArray(a.steps) ? a.steps : [];
  if (!steps.length) throw new Error('steps is required: a list of {step, status}.');
  const done = steps.filter((s) => s.status === 'completed').length;
  return { content: [{ type: 'text', text: `Plan shown to the user (${done}/${steps.length} done).` }] };
});
