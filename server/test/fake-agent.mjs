#!/usr/bin/env node
// Test peer for both stdio protocols. No account, network or model required.
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const cwd = process.env.CLAUDE_CONFIG_DIR;
const versionFile = cwd ? join(cwd, 'fake-agent-version.txt') : '';
const readVersion = (fallback) => (versionFile && existsSync(versionFile) ? readFileSync(versionFile, 'utf8').trim() || fallback : fallback);

if (process.argv[2] === 'update') {
  const delayFile = cwd ? join(cwd, 'fake-upgrade-delay') : '';
  const delay = delayFile && existsSync(delayFile) ? Number(readFileSync(delayFile, 'utf8').trim()) || 300 : 0;
  process.stdout.write('\x1b[32mUpdating CLI...\x1b[0m\n');
  if (delay > 0) await new Promise(r => setTimeout(r, delay));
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
const acp = process.argv[2] === 'acp';
const emit = o => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
const reply = (id, result = {}) => emit({ id, result });
const notify = (method, params) => emit({ method, params });
const options = [
  { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }] },
  { id: 'model', currentValue: 'gemini', options: [{ value: 'gemini', name: 'Gemini' }] },
  { id: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] },
];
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
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params: p, result } = JSON.parse(line);
  if (!method) {
    if (pending) finish(result?.action ? JSON.stringify(result) : (result?.decision ?? result?.outcome?.optionId ?? 'cancelled'));
    continue;
  }
  switch (method) {
    case 'initialize':
      reply(id, acp ? { agentInfo: { version: readVersion('1.5.30') }, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, fork: {}, resume: {} } } }
        : { userAgent: `test/${readVersion('0.169.0')}` });
      break;
    case 'initialized': break;
    case 'account/read': reply(id, { requiresOpenaiAuth: existsSync(join(cwd, 'signed-out')) }); break;
    case 'account/rateLimits/read': reply(id, { rateLimits: {
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1800000000 },
      secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1800500000 }, planType: 'plus' } }); break;
    case 'model/list': reply(id, { data: [{ model: 'gpt', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }, { model: 'gpt-6.3-astra', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'persistent' }] }] }); break;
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
    case 'session/new': case 'session/fork': reply(id, { sessionId: randomUUID(), configOptions: options }); break;
    case 'session/load':
      for (const sessionUpdate of ['user_message_chunk','agent_message_chunk','user_message_chunk','agent_message_chunk']) {
        notify('session/update', { sessionId: p.sessionId, update: { sessionUpdate, content: { type: 'text', text: 'again' } } });
      }
      reply(id, { configOptions: options });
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
      if (text === 'report mode') {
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
      } else if (text === 'supplement') {
        setTimeout(() => finish('reply supplement'), 100);
      } else if (text !== 'hold') finish('reply ' + text);
      break;
    }
    case 'turn/interrupt': reply(id); finish('', true); break;
    case 'session/cancel': finish('', true); break;
    case 'turn/steer': reply(id); finish('steered ' + p.input[0].text); break;
    case 'session/set_config_option': case 'thread/resume': case 'session/resume': case 'thread/name/set': reply(id); break;
    default: emit({ id, error: { code: -32601, message: method } });
  }
}
