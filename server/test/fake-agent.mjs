#!/usr/bin/env node
// Test peer for both stdio protocols. No account, network or model required.
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const cwd = process.env.CLAUDE_CONFIG_DIR;
const versionFile = cwd ? join(cwd, 'fake-agent-version.txt') : '';
const readVersion = (fallback) => (versionFile && existsSync(versionFile) ? readFileSync(versionFile, 'utf8').trim() || fallback : fallback);

if (process.argv[2] === 'update') {
  const delayFile = cwd ? join(cwd, 'fake-upgrade-delay') : '';
  const delay = delayFile && existsSync(delayFile) ? Number(readFileSync(delayFile, 'utf8').trim()) || 300 : 0;
  process.stdout.write('\x1b[32mUpdating CLI...\x1b[0m\n');
  if (delay > 0) await new Promise(r => setTimeout(r, delay));
  while (cwd && existsSync(join(cwd, 'fake-upgrade-paused'))) await new Promise(r => setTimeout(r, 20));
  if (cwd && existsSync(join(cwd, 'fake-upgrade-fail'))) {
    process.stderr.write('Error: manual upgrade required\n');
    process.exit(1);
  }
  const nextFile = cwd ? join(cwd, 'fake-upgrade-next-version') : '';
  const next = nextFile && existsSync(nextFile) ? readFileSync(nextFile, 'utf8').trim() || '1.6.0' : '1.6.0';
  if (versionFile) writeFileSync(versionFile, next);
  process.stdout.write(`Updated to ${next}\n`);
  process.exit(0);
}
if (process.argv[2] === 'models') {
  console.log('gemini-high\tGemini (High)\ngemini-low\tGemini (Low)');
  process.exit(0);
}
if (process.argv[2] === 'usage' && process.argv[3] === '--json') {
  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-12-27T00:01:02Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9, reset_time: '2026-12-20T04:56:04Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.8, reset_time: '2026-12-22T04:30:45Z' },
              { id: '3p-5h', window: '5h', remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  }));
  process.exit(0);
}
const acp = process.argv[2] === 'acp';
const version = readVersion(acp ? '1.5.30' : '0.169.0');
const emit = o => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
const reply = (id, result = {}) => emit({ id, result });
const notify = (method, params) => emit({ method, params });
const options = [
  { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'accept-edits' }, { value: 'auto' }, { value: 'plan' }] },
  { id: 'model', currentValue: 'gemini', options: [{ value: 'gemini', name: 'Gemini' }] },
  { id: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] },
];
const agyMeta = { antigravity: { tier: { name: 'Google AI Ultra', id: 'g1-ultra-tier' } } };
let pending;
function finish(text, cancelled = false) {
  const { id, turnId, threadId, sessionId } = pending;
  pending = undefined;
  if (acp) {
    if (text) notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
    reply(id, { stopReason: cancelled ? 'cancelled' : 'end_turn' });
  } else {
    if (text) {
      notify('item/agentMessage/delta', { threadId, turnId, itemId: 'answer', delta: text });
      notify('item/completed', { threadId, turnId, item: { id: 'answer', type: 'agentMessage', text } });
    }
    notify('turn/completed', { threadId, turn: { id: turnId, status: cancelled ? 'interrupted' : 'completed' } });
  }
}
let notifyURL;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params: p, result } = JSON.parse(line);
  if (!method) {
    if (pending) finish(result?.action ? JSON.stringify(result) : (result?.decision ?? result?.outcome?.optionId ?? 'cancelled'));
    continue;
  }
  notifyURL = p?.mcpServers?.find(s => s.name === 'binary_notify')?.url ?? p?.config?.['mcp_servers.binary_notify']?.url ?? notifyURL;
  switch (method) {
    case 'initialize':
      reply(id, acp ? { agentInfo: { version }, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, fork: {}, resume: {}, close: {} } } }
        : { userAgent: `test/${version}` });
      break;
    case 'initialized': break;
    case 'account/read': reply(id, { requiresOpenaiAuth: existsSync(join(cwd, 'signed-out')) }); break;
    case 'account/rateLimits/read': reply(id, { rateLimits: {
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1800000000 },
      secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1800500000 }, planType: 'plus' } }); break;
    case 'model/list': reply(id, { data: [{ model: 'gpt', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }, { model: 'gpt-6.3-astra', isDefault: true, serviceTiers: [{ id: 'priority', name: 'Fast' }], supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'persistent' }] }] }); break;
    case 'thread/list': reply(id, { data: [{ id: 'shared', name: 'Terminal', cwd, updatedAt: 1000, source: 'exec' }] }); break;
    case 'session/list': reply(id, { sessions: [{ sessionId: 'shared', title: 'CLI', cwd, updatedAt: new Date(1000000).toISOString() }] }); break;
    case 'thread/turns/list': {
      if (p.threadId === 'kid1') {
        reply(id, { data: [{ id: 'k1', startedAt: 1000, items: [{ id: 'done', type: 'agentMessage', text: 'child answer' }] }] });
        break;
      }
      const turn = n => ({ id: 't' + n, items: [{ id: 'message', type: 'agentMessage', text: 'page ' + n }] });
      reply(id, p.cursor ? { data: [turn(2), turn(1)] } : { data: [turn(3), turn(2)], nextCursor: 'older' });
      break;
    }
    case 'thread/start': case 'thread/fork': reply(id, { thread: { id: randomUUID() } }); break;
    case 'session/new': case 'session/fork': {
      const sessionId = randomUUID();
      reply(id, { sessionId, configOptions: options, _meta: agyMeta });
      notify('session/update', { sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [
        { name: 'plan', description: 'Plan carefully' },
        { name: 'compact', description: 'Compact context', input: { hint: 'optional focus' } },
      ] } });
      break;
    }
    case 'session/load':
      for (const sessionUpdate of ['user_message_chunk','agent_message_chunk','user_message_chunk','agent_message_chunk']) {
        notify('session/update', { sessionId: p.sessionId, update: { sessionUpdate, content: { type: 'text', text: 'again' } } });
      }
      notify('session/update', { sessionId: p.sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [
        { name: 'plan', description: 'Plan carefully' },
      ] } });
      reply(id, { configOptions: options, _meta: agyMeta });
      break;
    case 'turn/start': case 'session/prompt': {
      const text = (p.input ?? p.prompt)[0].text;
      if (text === 'exit') process.exit(1);
      if (acp && pending) reply(pending.id, { stopReason: 'end_turn' });
      const turnId = randomUUID();
      pending = { id, turnId, threadId: p.threadId, sessionId: p.sessionId };
      if (!acp) {
        reply(id, { turn: { id: turnId } });
        notify('turn/started', { threadId: p.threadId, turn: { id: turnId } });
        notify('item/completed', { threadId: p.threadId, turnId, item: { id: 'prompt', type: 'userMessage', content: p.input } });
      }
      if (text === 'notify user') {
        const response = await fetch(notifyURL, {
          method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: { name: 'notify_user', arguments: { title: 'Review', message: 'Please check the plan.' } } }),
        });
        finish((await response.json()).result.content[0].text);
      } else if (text === 'report speed') {
        finish(p.serviceTierForTurn ?? 'inherited');
      } else if (text === 'report process') {
        finish(`${version} pid=${process.pid}`);
      } else if (text === 'report mode') {
        finish(acp ? String(process.argv.includes('--dangerously-skip-permissions')) :
          [p.approvalsReviewer, p.approvalPolicy, p.sandboxPolicy.type, p.effort].join('/'));
      } else if (text === 'ask') {
        // Both processes use ID zero. They also offer a wider permission first.
        emit(acp ? { method: 'session/request_permission', id: 0, params: {
          sessionId: p.sessionId, toolCall: { title: 'Test', kind: 'execute' }, options: [
            { kind: 'allow_always', optionId: 'persistent' }, { kind: 'allow_once', optionId: 'once' },
            { kind: 'reject_once', optionId: 'deny' },
          ] } } : { method: 'item/commandExecution/requestApproval', id: 0, params: {
            threadId: p.threadId, turnId, command: 'echo test', availableDecisions: ['acceptForSession','accept','decline'] } });
      } else if (text === 'question') {
        const update = (u) => notify('session/update', { sessionId: p.sessionId, update: { toolCallId: 'call_q', ...u } });
        const rawInput = { questions: [
          { question: 'Mode?', is_multi_select: false, options: ['Option A, fast', 'Option B'] },
          { question: 'Extras?', is_multi_select: true, options: ['One, first', 'Two'] },
        ] };
        update({ sessionUpdate: 'tool_call', name: 'ask_question', status: 'in_progress', rawInput });
        emit({ method: 'elicitation/create', id: 'q1', params: {
          sessionId: p.sessionId, toolCallId: 'call_q', mode: 'form', message: 'The agent has 2 questions.',
          requestedSchema: { type: 'object', properties: {
            q1: { type: 'string', title: 'Mode?', oneOf: [{ const: '1', title: 'Option A, fast' }, { const: '2', title: 'Option B' }] },
            q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Mode?' },
            q2: { type: 'array', title: 'Extras?', items: { anyOf: [{ const: '1', title: 'One, first' }, { const: '2', title: 'Two' }] } },
            q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Extras?' },
          } },
        } });
      } else if (text === 'spawn') {
        // A subagent: Codex reports its thread on this connection; agy only its tool call.
        if (acp) {
          const update = (u) => notify('session/update', { sessionId: p.sessionId, update: { toolCallId: 'call_1', ...u } });
          update({ sessionUpdate: 'tool_call', name: 'invoke_subagent', status: 'pending',
            rawInput: { Prompt: 'Find the bug', Role: 'Bug Hunter', TypeName: 'research' } });
          update({ sessionUpdate: 'tool_call_update', status: 'completed' });
        } else {
          notify('item/completed', { threadId: p.threadId, turnId, item: { id: 'spawn', type: 'subAgentActivity',
            kind: 'started', agentThreadId: 'kid1', agentPath: '/root/rules', model: 'gpt', startedAtMs: 5000 } });
          notify('thread/status/changed', { threadId: 'kid1', status: { type: 'active', activeFlags: [] } });
        }
        finish('spawned');
      } else if (text === 'meta-updates') {
        notify('session/update', { sessionId: p.sessionId, update: { sessionUpdate: 'session_info_update', title: 'Refactored Auth Flow' } });
        notify('session/update', { sessionId: p.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' } });
        notify('session/update', { sessionId: p.sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [
          { name: 'goal', description: 'Run until done' },
          { name: '/usage', description: 'Check usage' },
        ] } });
        finish('updated');
      } else if (text === 'bgtask') {
        const home = process.env.HOME;
        const sys = join(home, '.gemini', 'antigravity-cli', 'brain', p.sessionId, '.system_generated');
        mkdirSync(join(sys, 'logs'), { recursive: true });
        mkdirSync(join(sys, 'tasks'), { recursive: true });
        const ts = new Date().toISOString();
        appendFileSync(join(sys, 'logs', 'transcript.jsonl'), [
          { step_index: 0, type: 'PLANNER_RESPONSE', created_at: ts, tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run dev', toolSummary: 'Dev server' } }] },
          { step_index: 1, type: 'RUN_COMMAND', status: 'RUNNING', created_at: ts, content: `Tool is running as a background task with task id: ${p.sessionId}/task-7\n` },
        ].map(s => JSON.stringify(s)).join('\n') + '\n');
        writeFileSync(join(sys, 'tasks', 'task-7.log'), 'server listening on :3000\nready\n');
        const update = (u) => notify('session/update', { sessionId: p.sessionId, update: { toolCallId: 'call_bg', ...u } });
        update({ sessionUpdate: 'tool_call', name: 'run_command', status: 'in_progress', rawInput: { CommandLine: 'npm run dev', toolSummary: 'Dev server' } });
        update({ sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: `Tool is running as a background task with task id: ${p.sessionId}/task-7` });
        finish('started bg');
      } else if (text === 'bgtask-stop') {
        const home = process.env.HOME;
        const sys = join(home, '.gemini', 'antigravity-cli', 'brain', p.sessionId, '.system_generated');
        const ts = new Date().toISOString();
        appendFileSync(join(sys, 'logs', 'transcript.jsonl'), JSON.stringify({
          step_index: 2, type: 'SYSTEM_MESSAGE', created_at: ts,
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${ts} sender=${p.sessionId}/task-7 priority=MESSAGE_PRIORITY_HIGH content=Task id "${p.sessionId}/task-7" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
        }) + '\n');
        finish('stopped bg');
      } else if (text === 'supplement') {
        setTimeout(() => finish('reply supplement'), 100);
      } else if (text !== 'hold') finish('reply ' + text);
      break;
    }
    case 'turn/interrupt': reply(id); finish('', true); break;
    case 'session/cancel': finish('', true); break;
    case 'turn/steer': reply(id); finish('steered ' + p.input[0].text); break;
    case 'session/close':
      if (cwd && p?.sessionId) writeFileSync(join(cwd, `closed-${p.sessionId}`), 'ok');
      reply(id, {});
      break;
    case 'session/set_config_option': case 'thread/resume': case 'session/resume': case 'thread/name/set': reply(id, acp ? { _meta: agyMeta } : {}); break;
    default: emit({ id, error: { code: -32601, message: method } });
  }
}
