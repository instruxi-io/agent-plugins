// `node --test test/dispatch/tail.test.mjs`: `enforcer dispatch tail` (src/dispatch/tail.mjs, plan WP1.1). It follows the dispatcher's
// readable log and a worker's live stream as plain lines, and redacts every line BEFORE it is printed (a live stream is redacted on
// disk only when its worker exits). State directories are made in a temp directory, the way the dispatcher writes them. No network,
// no model: the one test that goes through a Graph Watch Lite home talks to a fake app on 127.0.0.1.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOT } from '../../hooks/claude/paths.mjs';
import { redactFile } from '../../src/dispatch/logs.mjs';
import { routeMeta } from '../../src/dispatch/run.mjs';
import {
  Follower,
  LineRedactor,
  StreamFormatter,
  currentLog,
  liveDispatcher,
  main,
  parseTailArgs,
  plain,
  routeTokenVars,
  runningWorkers,
  tail,
} from '../../src/dispatch/tail.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmp = () => mkdtempSync(join(tmpdir(), 'dtail-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const after = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms).unref());
async function until(what, f, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) if (f()) return;
  throw new Error(`timed out: ${what}`);
}
/** A made-up key, shaped like none of the patterns in src/graph/redact.mjs: only the literal match can find it. */
const KEY = 'zq-fake-key-7f3a91c0d4e8b256';

/** A state directory as the dispatcher leaves it: dispatcher.log, logs/, pids.json. */
function stateDir() {
  const state = tmp();
  mkdirSync(join(state, 'logs'));
  return state;
}
const log = (state, name, text) => appendFileSync(join(state, name), text);
const stream = (state, name, text) => appendFileSync(join(state, 'logs', name), text);
const ev = (o) => `${JSON.stringify(o)}\n`;
const said = (text) => ev({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const tool = (id, name, input) => ev({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const result = (id, content, is_error = false) => ev({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content }] } });
const pids = (state, o) => writeFileSync(join(state, 'pids.json'), JSON.stringify(o));
/** A stream that keeps what is written to it (an EventEmitter, as the process's own are). */
function sink() {
  const s = Object.assign(new EventEmitter(), {
    text: '',
    write(/** @type {string} */ chunk, /** @type {(() => void) | undefined} */ cb) {
      s.text += chunk;
      cb?.();
      return true;
    },
  });
  return s;
}
const ago = (path, ms) => utimesSync(path, new Date(Date.now() - ms), new Date(Date.now() - ms));

/** `tail` with --no-follow: {code, out, err}. */
async function once(state, opts = {}) {
  let out = '';
  let err = '';
  const code = await tail({ state, graph: 'g1', follow: false, out: (s) => (out += s), err: (s) => (err += s), isAlive: () => false, ...opts });
  return { code, out, err };
}
/** `tail` following, polling every 10 ms: {out(), err(), stop() -> exit code}. */
function follow(state, opts = {}) {
  let out = '';
  let err = '';
  const ac = new AbortController();
  const done = tail({ state, graph: 'g1', pollMs: 10, out: (s) => (out += s), err: (s) => (err += s), signal: ac.signal, isAlive: () => false, ...opts });
  return {
    out: () => out,
    err: () => err,
    stop: async () => {
      ac.abort();
      return done;
    },
  };
}

// ---- redaction: the requirement of the package

test('a stream line that holds the key is shown redacted: the literal key, a bearer token, an env assignment', async () => {
  const state = stateDir();
  stream(
    state,
    'prep.1.jsonl',
    tool('t1', 'Bash', { command: `curl -H "X-API-Key: ${KEY}" http://127.0.0.1:7717/api` }) +
      result('t1', `Authorization: Bearer abcdef1234567890SECRET and OTHER_TOKEN=hunter2hunter2 and ENFORCER_API_KEY=${KEY}`, true) +
      said(`the key is ${KEY}, and a worker token ag_0123456789abcdefghij`),
  );
  const r = await once(state, { node: 'prep', secrets: [KEY] });
  assert.equal(r.code, 0);
  assert.ok(!r.out.includes(KEY), r.out);
  assert.ok(!r.out.includes('abcdef1234567890SECRET'), r.out);
  assert.ok(!r.out.includes('ag_0123456789'), r.out);
  assert.match(r.out, /> Bash: curl -H "X-API-Key: \[redacted:apikey\]/);
  assert.match(r.out, /! Bash failed: Authorization: Bearer \[redacted:bearer\] and OTHER_TOKEN=\[redacted:env\] and ENFORCER_API_KEY=\[redacted:secret\]/);
  assert.match(r.out, /the key is \[redacted:secret\], and a worker token \[redacted:secret\]/);
});

test('a key that straddles the cut of a long tool call or error is not shown in part either', async () => {
  const state = stateDir();
  const near = (n) => 'x'.repeat(n - 6) + KEY; // the key starts a few characters before the 200-character cut of a tool call
  stream(
    state,
    'prep.1.jsonl',
    tool('t1', 'Bash', { command: near(200) }) +
      tool('t2', 'Bash', { command: near(190) }) +
      result('t2', `${'y'.repeat(293)}${KEY} and more`, true) +
      ev({ type: 'result', subtype: 'error_during_execution', is_error: true, result: `${'z'.repeat(295)}${KEY}` }),
  );
  const r = await once(state, { node: 'prep', secrets: [KEY] });
  for (let n = 3; n <= KEY.length; n++) assert.ok(!r.out.includes(KEY.slice(0, n)), `${KEY.slice(0, n)} is in: ${r.out}`);
  assert.equal(r.out.split('\n').length - 1, 4);
});

test('the key is redacted in the dispatcher log and in a worker line that is not JSON', async () => {
  const state = stateDir();
  log(state, 'dispatcher.log', `12:00:01 launch prep with ${KEY}\n`);
  stream(state, 'prep.1.jsonl', `stderr: could not sign in with ${KEY}\n`);
  const a = await once(state, { secrets: [KEY] });
  assert.equal(a.out, '12:00:01 launch prep with [redacted:secret]\n');
  const b = await once(state, { node: 'prep', secrets: [KEY] });
  assert.equal(b.out, 'stderr: could not sign in with [redacted:secret]\n');
});

const ROUTE_TOKEN = 'rt-qqqq-0123456789abcdef'; // a route provider token, shaped like none of the patterns

test('a route token the running worker reads from a variable tail also has is redacted, bare as the worker echoed it', async () => {
  const state = stateDir();
  pids(state, {
    dispatcher: 7,
    workers: { prep: 8 },
    meta: { prep: { harness: 'claude', route: 'local', endpoint: 'http://gpu1:8000', token_env: 'GPU_TOKEN' } },
  });
  stream(
    state,
    'prep.1.jsonl',
    said(`the provider key is ${ROUTE_TOKEN}`) + tool('t1', 'Bash', { command: `echo ${ROUTE_TOKEN}` }) + `stderr: bad token ${ROUTE_TOKEN}\n`,
  );
  const r = await once(state, { workers: true, isAlive: () => true, env: { GPU_TOKEN: ROUTE_TOKEN } });
  assert.ok(!r.out.includes(ROUTE_TOKEN), r.out);
  assert.equal(r.out, '[prep] the provider key is [redacted:secret]\n[prep] > Bash: echo [redacted:secret]\n[prep] stderr: bad token [redacted:secret]\n');
  // the same state with the variable missing here: what tail cannot know, it cannot hide (the patterns are all that is left)
  const none = await once(state, { workers: true, isAlive: () => true, env: {} });
  assert.ok(none.out.includes(ROUTE_TOKEN));
});

test("a route token is learned when its worker starts, before that worker's first line is shown", async () => {
  const state = stateDir();
  const f = follow(state, { workers: true, isAlive: () => true, env: { GPU_TOKEN: ROUTE_TOKEN }, lines: 0 });
  try {
    pids(state, { dispatcher: 7 });
    await until('a dispatcher is seen', () => f.err().includes('dispatcher started'));
    stream(state, 'prep.1.jsonl', said(`token ${ROUTE_TOKEN} first`));
    pids(state, { dispatcher: 7, workers: { prep: 8 }, meta: { prep: { harness: 'claude', token_env: 'GPU_TOKEN' } } });
    await until('the worker line comes out', () => f.out().includes('first'));
    assert.equal(f.out(), '[prep] token [redacted:secret] first\n');
  } finally {
    await f.stop();
  }
});

test('routeTokenVars reads variable names from pids.json, and only well-formed ones', () => {
  const state = stateDir();
  assert.deepEqual(routeTokenVars(state), []);
  pids(state, {
    dispatcher: 1,
    workers: { a: 2, b: 3, c: 4, d: 5 },
    meta: { a: { token_env: 'GPU_TOKEN' }, b: { token_env: 'GPU_TOKEN' }, c: { token_env: 'not a name' }, d: { harness: 'claude' } },
  });
  assert.deepEqual(routeTokenVars(state), ['GPU_TOKEN']);
  pids(state, { dispatcher: 1, meta: 'garbage' });
  assert.deepEqual(routeTokenVars(state), []);
});

test('the dispatcher records the name of the variable a route token is read from in pids.json, never the token', () => {
  const meta = routeMeta({ harness: 'claude', model: 'm', route: 'local', endpoint: { url: 'http://gpu1:8000', api: 'openai', token_env: 'GPU_TOKEN' } });
  assert.equal(meta.token_env, 'GPU_TOKEN');
  assert.ok(!JSON.stringify(meta).includes(ROUTE_TOKEN));
  assert.ok(!('token_env' in routeMeta({ harness: 'claude', route: 'local', endpoint: { url: 'http://gpu1:8000', api: 'openai' } })));
  assert.ok(!('token_env' in routeMeta({ harness: 'claude' })));
});

test('a key split across two chunks of a read is not shown, then shown redacted', async () => {
  const state = stateDir();
  const line = said(`token is ${KEY} ok`);
  const cut = line.indexOf(KEY) + 9; // in the middle of the key
  stream(state, 'prep.1.jsonl', line.slice(0, cut));
  const f = follow(state, { node: 'prep', secrets: [KEY], lines: 0 });
  try {
    await until('it is following', () => f.err().includes('following prep.1.jsonl'));
    await sleep(80); // several polls, with the first half of the line there
    assert.equal(f.out(), '', 'nothing of a half-written line is shown');
    stream(state, 'prep.1.jsonl', line.slice(cut));
    await until('the line comes out', () => f.out().includes('ok'));
    assert.equal(f.out(), 'token is [redacted:secret] ok\n');
    assert.ok(!f.out().includes(KEY.slice(0, 9)), 'not even the first half of the key');
  } finally {
    await f.stop();
  }
});

test('a multi-byte character split across two reads comes out whole', async () => {
  const state = stateDir();
  const line = Buffer.from(`${said('naïve café, 日本語')}`);
  const cut = line.indexOf(0xc3) + 1; // between the two bytes of the ï
  stream(state, 'prep.1.jsonl', line.subarray(0, cut));
  const f = follow(state, { node: 'prep', lines: 0 });
  try {
    await until('it is following', () => f.err().includes('following'));
    await sleep(50);
    stream(state, 'prep.1.jsonl', line.subarray(cut));
    await until('the line comes out', () => f.out().includes('café'));
    assert.equal(f.out(), 'naïve café, 日本語\n');
  } finally {
    await f.stop();
  }
});

test('a private key in plain text is hidden from its BEGIN line to its END line', () => {
  const r = new LineRedactor();
  const shown = [
    'before',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZWQyNTUx',
    'QyNTUxOQAAACDfakefakefakefakefakefakefakefakefake',
    '-----END OPENSSH PRIVATE KEY-----',
    'after',
  ].map((l) => r.line(l));
  assert.deepEqual(shown, ['before', '[redacted:pem]', null, null, null, 'after']);
});

test('a BEGIN line that is only quoted, with no key and no END, does not hide what comes after it', () => {
  const r = new LineRedactor();
  const shown = [
    "19:00:05 scan: grep -- '-----BEGIN OPENSSH PRIVATE KEY-----' found nothing",
    '19:00:06 done step-one exit=0',
    '[step-one] result: success, 2 turns',
  ].map((l) => r.line(l));
  assert.deepEqual(shown, ["19:00:05 scan: grep -- '[redacted:pem]", '19:00:06 done step-one exit=0', '[step-one] result: success, 2 turns']);
});

test('a private key with no END line is hidden while its lines are a key, and not past the first line that is not', () => {
  const body = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZWQyNTUx';
  const r = new LineRedactor();
  const shown = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'Proc-Type: 4,ENCRYPTED',
    'DEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF',
    '',
    body,
    `${body.slice(0, 40)}==`,
    'the key was cut off here',
    'and this is shown too',
  ].map((l) => r.line(l));
  assert.deepEqual(shown, ['[redacted:pem]', null, null, null, null, null, 'the key was cut off here', 'and this is shown too']);
  // and a second key after it is hidden again
  assert.equal(r.line('-----BEGIN PRIVATE KEY-----'), '[redacted:pem]');
  assert.equal(r.line(body), null);
  assert.equal(r.line('-----END PRIVATE KEY-----'), null);
  assert.equal(r.line('after'), 'after');
});

test('what is hidden after a BEGIN line is bounded: a key is not as long as a file', () => {
  const r = new LineRedactor();
  assert.equal(r.line('-----BEGIN PRIVATE KEY-----'), '[redacted:pem]');
  let hidden = 0;
  for (let i = 0; i < 2000 && r.line('QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=') === null; i++) hidden++;
  assert.ok(hidden >= 200 && hidden <= 600, `${hidden} lines hidden`);
});

test('a quoted BEGIN line in the dispatcher log does not silence the dispatcher after it', async () => {
  const state = stateDir();
  log(
    state,
    'dispatcher.log',
    "19:00:05 scan: grep -- '-----BEGIN OPENSSH PRIVATE KEY-----' found nothing\n19:00:06 done step-one exit=0\n19:00:07 launch step-two\n",
  );
  const r = await once(state);
  assert.equal(r.out, "19:00:05 scan: grep -- '[redacted:pem]\n19:00:06 done step-one exit=0\n19:00:07 launch step-two\n");
});

test('escape sequences and control characters in a line never reach the terminal', async () => {
  assert.equal(plain('a\x1b[31mred\x1b[0m \x1b]0;title\x07b\x1b]52;c;ZXZpbA==\x1b\\c\x00d\re\tf'), 'ared bcde\tf');
  const state = stateDir();
  log(state, 'dispatcher.log', 'ok \x1b]52;c;ZXZpbA==\x07 \x1b[2J done\n');
  const r = await once(state);
  assert.equal(r.out, 'ok   done\n');
  assert.ok(!r.out.includes('\x1b'));
});

// ---- the plain lines

test('a Claude Code stream reads as what the worker said, one line per tool call, and its errors', async () => {
  const state = stateDir();
  stream(
    state,
    'prep.1.jsonl',
    ev({ type: 'system', subtype: 'init', model: 'claude-sonnet-x', message: {} }) +
      ev({ type: 'system', subtype: 'hook_started', message: {} }) +
      ev({
        type: 'assistant',
        message: {
          content: [
            { type: 'thinking', thinking: 'secret thoughts' },
            { type: 'text', text: 'I will read the plan.\n\nThen run the tests.' },
            { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test\n  --silent' } },
          ],
        },
      }) +
      result('t1', 'all fine, so not shown') +
      tool('t2', 'Read', { file_path: '/repo/src/a.mjs' }) +
      result('t2', [{ type: 'text', text: 'File not found\nsecond line' }], true) +
      tool('t3', 'mcp__plugin_enforcer_enforcer__graph_report', { graph: 'g1', status: 'succeeded' }) +
      ev({ type: 'result', subtype: 'success', num_turns: 3, total_cost_usd: 0.0312, result: 'done' }) +
      'not json: a harness error\n',
  );
  const r = await once(state, { node: 'prep' });
  assert.equal(
    r.out,
    [
      'session started (claude-sonnet-x)',
      'I will read the plan.',
      'Then run the tests.',
      '> Bash: npm test --silent',
      '> Read: /repo/src/a.mjs',
      '! Read failed: File not found',
      '> graph_report: {"graph":"g1","status":"succeeded"}',
      'result: success, 3 turns, $0.03',
      'not json: a harness error',
      '',
    ].join('\n'),
  );
});

test('an error result and a failed turn read as errors; Codex, Gemini and Grok streams read the same way', () => {
  const lines = (events) => {
    const f = new StreamFormatter();
    return [...events.flatMap((e) => f.line(typeof e === 'string' ? e : JSON.stringify(e))), ...f.end()];
  };
  assert.deepEqual(lines([{ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'hit the cap', num_turns: 9 }]), [
    '! result: error_max_turns: hit the cap',
  ]);
  assert.deepEqual(
    lines([
      { type: 'thread.started', thread_id: 't' },
      { type: 'item.completed', item: { type: 'agent_message', text: 'on it' } },
      { type: 'item.completed', item: { type: 'command_execution', command: 'ls /nope', exit_code: 2, aggregated_output: 'ls: cannot access\nmore' } },
      {
        type: 'item.completed',
        item: { type: 'mcp_tool_call', server: 'enforcer', tool: 'graph_report', arguments: { status: 'succeeded' }, status: 'completed' },
      },
      { type: 'turn.failed', error: { message: 'stream disconnected' } },
    ]),
    [
      'session started',
      'on it',
      '> Bash: ls /nope',
      '! Bash failed (exit 2): ls: cannot access',
      '> graph_report: {"status":"succeeded"}',
      '! turn failed: stream disconnected',
    ],
  );
  assert.deepEqual(
    lines([
      { type: 'init', session_id: 's', model: 'gemini-x' },
      { type: 'message', role: 'assistant', content: 'Hel' },
      { type: 'message', role: 'assistant', content: 'lo there.' },
      { type: 'tool_use', tool_name: 'run_shell_command', tool_id: 'a', parameters: { command: 'false' } },
      { type: 'tool_result', tool_id: 'a', status: 'error', output: 'exit 1' },
      { type: 'result', status: 'success', stats: {} },
    ]),
    ['session started (gemini-x)', 'Hello there.', '> Bash: false', '! Bash failed: exit 1', 'result: success'],
  );
  assert.deepEqual(lines([{ sessionId: 's', text: 'all done', stopReason: 'end_turn', num_turns: 2 }]), ['all done', 'result: success, 2 turns']);
});

test('--color colours the step names and the errors, and nothing else; without it there is no escape', async () => {
  const state = stateDir();
  pids(state, { dispatcher: 4242, workers: { prep: 5151 } });
  log(state, 'dispatcher.log', '12:00:01 launch prep\n');
  stream(state, 'prep.1.jsonl', tool('t1', 'Bash', { command: 'false' }) + result('t1', 'boom', true));
  const alive = new Set([4242, 5151]);
  const opts = { workers: true, isAlive: (p) => alive.has(p) };
  const plainOut = (await once(state, opts)).out;
  assert.ok(!plainOut.includes('\x1b'), plainOut);
  assert.equal(plainOut, '12:00:01 launch prep\n[prep] > Bash: false\n[prep] ! Bash failed: boom\n');
  const colored = (await once(state, { ...opts, color: true })).out;
  assert.match(colored, /\x1b\[\d+m\[prep\]\x1b\[0m > Bash: false/);
  assert.match(colored, /\x1b\[\d+m\[prep\]\x1b\[0m \x1b\[31m! Bash failed: boom\x1b\[0m/);
  assert.equal(colored.replace(/\x1b\[[\d;]*m/g, ''), plainOut);
});

// ---- following

test('a file that does not exist yet is waited for, said once, and shown from its first line when it appears', async () => {
  const state = stateDir();
  const f = follow(state, { node: 'prep' });
  try {
    await until('it says it waits', () => f.err().includes('waiting'));
    await sleep(100); // many polls
    assert.equal(f.err().split('no log for step prep yet; waiting for it to start').length - 1, 1, f.err());
    stream(state, 'prep.1.jsonl', said('first') + said('second'));
    await until('both lines', () => f.out().includes('second'));
    assert.equal(f.out(), 'first\nsecond\n', 'a log that appears after the tail began is shown from its start, whatever --lines says');
    assert.match(f.err(), /following prep\.1\.jsonl/);
  } finally {
    await f.stop();
  }
});

test('the dispatcher log that does not exist yet is waited for the same way', async () => {
  const state = stateDir();
  const f = follow(state);
  try {
    await until('it says it waits', () => f.err().includes('no dispatcher log yet'));
    await sleep(60);
    assert.equal(f.err().split('no dispatcher log yet').length - 1, 1, f.err());
    log(state, 'dispatcher.log', '12:00:01 hello\n');
    await until('the line', () => f.out().includes('hello'));
    assert.equal(f.out(), '12:00:01 hello\n');
  } finally {
    await f.stop();
  }
});

test('a half-written last line is waited for: it is shown once its newline is there, and not twice', async () => {
  const state = stateDir();
  log(state, 'dispatcher.log', '12:00:01 one\n12:00:02 tw');
  const f = follow(state);
  try {
    await until('the first line', () => f.out().includes('one'));
    await sleep(60);
    assert.equal(f.out(), '12:00:01 one\n');
    log(state, 'dispatcher.log', 'o\n12:00:03 three\n');
    await until('the rest', () => f.out().includes('three'));
    assert.equal(f.out(), '12:00:01 one\n12:00:02 two\n12:00:03 three\n');
  } finally {
    await f.stop();
  }
});

test('--node follows the current attempt and moves on to the next one; the old attempt is not read any more', async () => {
  const state = stateDir();
  stream(state, 'prep.1.jsonl', said('attempt one starts'));
  const f = follow(state, { node: 'prep' });
  try {
    await until('attempt one', () => f.out().includes('attempt one starts'));
    stream(state, 'prep.1.jsonl', said('attempt one goes on') + ev({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'it failed' }));
    await until('its last lines', () => f.out().includes('it failed'));
    ago(join(state, 'logs', 'prep.1.jsonl'), 5000);
    stream(state, 'prep.2.jsonl', said('attempt two starts'));
    await until('attempt two', () => f.out().includes('attempt two starts'));
    assert.match(f.err(), /following prep\.2\.jsonl/);
    stream(state, 'prep.1.jsonl', said('a late line of the old attempt'));
    ago(join(state, 'logs', 'prep.1.jsonl'), 5000); // (one tick: the tail never sees the old file as the newest)
    stream(state, 'prep.2.jsonl', said('attempt two goes on'));
    await until('attempt two goes on', () => f.out().includes('attempt two goes on'));
    assert.ok(!f.out().includes('a late line'), f.out());
    assert.equal(f.out(), 'attempt one starts\nattempt one goes on\n! result: error_during_execution: it failed\nattempt two starts\nattempt two goes on\n');
  } finally {
    await f.stop();
  }
});

test('the first line of the next attempt is not lost when the old one ends with a line that has no newline', async () => {
  const state = stateDir();
  stream(state, 'prep.1.jsonl', said('one') + 'stderr: the worker died without a newline');
  const f = follow(state, { node: 'prep' });
  try {
    await until('attempt one', () => f.out().includes('one\n'));
    ago(join(state, 'logs', 'prep.1.jsonl'), 5000);
    stream(state, 'prep.2.jsonl', said('two'));
    await until('attempt two', () => f.out().includes('two\n'));
    assert.equal(f.out(), 'one\nstderr: the worker died without a newline\ntwo\n');
  } finally {
    await f.stop();
  }
});

test('the current attempt is the one written to last: a restarted dispatcher counts from 1 again, and an epoch is in the name', () => {
  const state = stateDir();
  stream(state, 'prep.3.jsonl', 'x\n');
  stream(state, 'prep.1.jsonl', 'x\n');
  stream(state, 'other.9.jsonl', 'x\n');
  stream(state, 'prep.e2.1.jsonl', 'x\n');
  stream(state, 'prep.x.jsonl', 'x\n');
  const dir = join(state, 'logs');
  ago(join(dir, 'prep.3.jsonl'), 30000);
  ago(join(dir, 'prep.e2.1.jsonl'), 20000);
  ago(join(dir, 'prep.1.jsonl'), 10000);
  ago(join(dir, 'other.9.jsonl'), 0);
  assert.equal(currentLog(dir, 'prep'), join(dir, 'prep.1.jsonl'));
  ago(join(dir, 'prep.e2.1.jsonl'), 1000);
  assert.equal(currentLog(dir, 'prep'), join(dir, 'prep.e2.1.jsonl'));
  assert.equal(currentLog(dir, 'nope'), null);
  assert.equal(currentLog(join(state, 'absent'), 'prep'), null);
  // a key with a dot is matched whole
  stream(state, 'v1.2.1.jsonl', 'x\n');
  assert.equal(currentLog(dir, 'v1.2'), join(dir, 'v1.2.1.jsonl'));
  assert.equal(currentLog(dir, 'v1'), null);
});

test('with no dispatcher running it shows what is logged, says so once, keeps following, and says when one starts and stops', async () => {
  const state = stateDir();
  log(state, 'dispatcher.log', '12:00:01 exiting 0\n');
  let up = false;
  const f = follow(state, { isAlive: (p) => up && p === 4242 });
  try {
    await until('the line and the note', () => f.out().includes('exiting 0') && f.err().includes('no dispatcher is running for g1'));
    assert.match(f.err(), /showing what is logged, and following in case one starts/);
    await sleep(60);
    assert.equal(f.err().split('no dispatcher is running').length - 1, 1);
    pids(state, { dispatcher: 4242, workers: {} });
    up = true;
    await until('it says one started', () => f.err().includes('dispatcher started (pid 4242)'));
    log(state, 'dispatcher.log', '12:05:00 dispatching g1\n');
    await until('the new line', () => f.out().includes('dispatching g1'));
    up = false;
    await until('it says it stopped', () => f.err().includes('dispatcher stopped'));
  } finally {
    await f.stop();
  }
  assert.equal(f.out(), '12:00:01 exiting 0\n12:05:00 dispatching g1\n');
});

test('--workers follows every running worker with its step in front, and the dispatcher log; a worker that ends is let go', async () => {
  const state = stateDir();
  const alive = new Set([4242, 5151, 5152]);
  pids(state, { dispatcher: 4242, workers: { prep: 5151, build: 5152 } });
  log(state, 'dispatcher.log', '12:00:01 launch prep\n');
  stream(state, 'prep.1.jsonl', said('prep starts'));
  stream(state, 'build.2.jsonl', said('build starts'));
  const f = follow(state, { workers: true, isAlive: (p) => alive.has(p) });
  try {
    await until('history of all three', () => ['launch prep', 'prep starts', 'build starts'].every((s) => f.out().includes(s)));
    assert.ok(f.out().includes('[prep] prep starts\n') && f.out().includes('[build] build starts\n') && f.out().includes('12:00:01 launch prep\n'), f.out());
    stream(state, 'build.2.jsonl', tool('t', 'Bash', { command: 'make' }));
    await until('a tool call', () => f.out().includes('[build] > Bash: make\n'));
    // build ends: its last line is shown, a late line is not; a new worker starts and is shown from its first line
    stream(state, 'build.2.jsonl', said('build done'));
    alive.delete(5152);
    pids(state, { dispatcher: 4242, workers: { prep: 5151 } });
    await until('build done', () => f.out().includes('[build] build done\n'));
    alive.add(5153);
    stream(state, 'lint.1.jsonl', said('lint starts'));
    pids(state, { dispatcher: 4242, workers: { prep: 5151, lint: 5153 } });
    await until('lint', () => f.out().includes('[lint] lint starts\n'));
    stream(state, 'build.2.jsonl', said('too late'));
    stream(state, 'prep.1.jsonl', said('prep goes on'));
    await until('prep goes on', () => f.out().includes('[prep] prep goes on\n'));
    assert.ok(!f.out().includes('too late'));
    assert.match(f.err(), /following lint\.1\.jsonl/);
  } finally {
    await f.stop();
  }
  assert.deepEqual(
    runningWorkers(state, (p) => p === 5151),
    ['prep'],
  );
});

test('a worker that has already written lines when tail first sees it is shown from them, then followed', async () => {
  const state = stateDir();
  const alive = new Set([4242, 5151]);
  const isAlive = (p) => alive.has(p);
  pids(state, { dispatcher: 4242, workers: {} });
  // tail starts first and no worker is running; one starts, writes ten lines before the next look, and is listed
  const f = follow(state, { workers: true, workersOnly: true, isAlive });
  try {
    await sleep(60); // it has looked at least once, and found no worker
    for (let i = 1; i <= 10; i++) stream(state, 'prep.1.jsonl', said(`line ${i}`));
    pids(state, { dispatcher: 4242, workers: { prep: 5151 } });
    await until('all ten', () => f.out().includes('[prep] line 10\n'));
    for (let i = 1; i <= 10; i++)
      assert.ok(f.out().includes(`[prep] line ${i}\n`), `line ${i} is shown, not only what is written after the step was found\n${f.out()}`);
    stream(state, 'prep.1.jsonl', said('line 11'));
    await until('it goes on', () => f.out().includes('[prep] line 11\n'));
    assert.equal(f.out().split('[prep] line 5\n').length - 1, 1, 'each line once');
  } finally {
    await f.stop();
  }
  // tail started after the worker: the last N lines of its log, then what comes next
  const late = follow(state, { workers: true, workersOnly: true, isAlive, lines: 3 });
  try {
    await until('the last three', () => late.out().includes('[prep] line 11\n'));
    assert.equal(late.out(), '[prep] line 9\n[prep] line 10\n[prep] line 11\n');
    stream(state, 'prep.1.jsonl', said('line 12'));
    await until('and what comes next', () => late.out().includes('[prep] line 12\n'));
  } finally {
    await late.stop();
  }
});

test('a worker that finished before tail looked is still shown while the dispatcher lists it: a short worker', async () => {
  const state = stateDir();
  // the dispatcher is alive and lists the step; its process has already gone (the dispatcher has not reaped it yet)
  const isAlive = (p) => p === 4242;
  pids(state, { dispatcher: 4242, workers: { prep: 5151 } });
  stream(state, 'prep.1.jsonl', said('started') + tool('t', 'Bash', { command: 'make' }) + said('finished'));
  ago(join(state, 'logs', 'prep.1.jsonl'), 10000);
  const one = await once(state, { workers: true, workersOnly: true, isAlive });
  assert.equal(one.code, 0, `--no-follow finds it: ${one.err}`);
  assert.equal(one.out, '[prep] started\n[prep] > Bash: make\n[prep] finished\n');
  assert.ok(!one.err.includes('nothing to show'));
  const f = follow(state, { workers: true, workersOnly: true, isAlive });
  try {
    await until('its lines', () => f.out().includes('[prep] finished\n'));
    // reaped: the dispatcher no longer lists it, and nothing more of it is shown
    pids(state, { dispatcher: 4242, workers: {} });
    await sleep(60);
    stream(state, 'prep.1.jsonl', said('too late'));
    await sleep(60);
    assert.ok(!f.out().includes('too late'));
    assert.equal(f.out().split('[prep] finished\n').length - 1, 1);
  } finally {
    await f.stop();
  }
});

test('a worker pids.json lists for a dispatcher that is gone is not shown, alive or not', async () => {
  const state = stateDir();
  pids(state, { dispatcher: 4242, workers: { prep: 5151 } });
  stream(state, 'prep.1.jsonl', said('old news'));
  // nothing is alive: the file is a dead dispatcher's
  const dead = await once(state, { workers: true, workersOnly: true, isAlive: () => false });
  assert.equal(dead.code, 1);
  assert.equal(dead.out, '');
  // the dispatcher is gone and the pid of its worker was handed to something else: still not a worker of ours
  const reused = await once(state, { workers: true, workersOnly: true, isAlive: (p) => p === 5151 });
  assert.equal(reused.code, 1);
  assert.equal(reused.out, '');
  // a dead dispatcher's file, a dead worker, with a live dispatcher.pid from a newer start: the old worker is still not shown
  writeFileSync(join(state, 'dispatcher.pid'), '6000\n');
  const newer = await once(state, { workers: true, workersOnly: true, isAlive: (p) => p === 6000 });
  assert.equal(newer.out, '');
});

test('--no-follow and --lines: the last N lines, then exit; 1 when there is no log', async () => {
  const state = stateDir();
  log(state, 'dispatcher.log', Array.from({ length: 30 }, (_, i) => `12:00:${String(i).padStart(2, '0')} line ${i}\n`).join(''));
  const some = await once(state, { lines: 3 });
  assert.equal(some.code, 0);
  assert.equal(some.out, '12:00:27 line 27\n12:00:28 line 28\n12:00:29 line 29\n');
  assert.equal((await once(state)).out.split('\n').length - 1, 20, 'the default is the last 20');
  assert.equal((await once(state, { lines: 0 })).out, '');
  assert.equal((await once(state, { lines: 100 })).out.split('\n').length - 1, 30);
  const nothing = await once(state, { node: 'nope' });
  assert.equal(nothing.code, 1);
  assert.equal(nothing.out, '');
  assert.match(nothing.err, /no log for step nope/);
  assert.equal((await once(tmp())).code, 1, 'a state directory that is not there');
});

test('--no-follow shows an unfinished last line only when its writer has gone quiet', async () => {
  const state = stateDir();
  stream(state, 'prep.1.jsonl', `${said('done')}stderr: last words`);
  assert.equal((await once(state, { node: 'prep' })).out, 'done\n', 'it may still be written: not shown');
  ago(join(state, 'logs', 'prep.1.jsonl'), 10000);
  assert.equal((await once(state, { node: 'prep' })).out, 'done\nstderr: last words\n');
});

test('a stream redacted in place when its worker exits is not shown twice, and its last lines are not lost', async () => {
  const state = stateDir();
  const path = join(state, 'logs', 'prep.1.jsonl');
  const secret = 'abcdef1234567890SECRET';
  stream(
    state,
    'prep.1.jsonl',
    ev({ type: 'system', subtype: 'init', message: {} }) + tool('t1', 'Bash', { command: 'env' }) + result('t1', `Authorization: Bearer ${secret}`, true),
  );
  const f = follow(state, { node: 'prep' });
  try {
    await until('the first lines', () => f.out().includes('! Bash failed'));
    // the worker writes its last line and exits; the dispatcher redacts the file in place (it gets shorter)
    stream(state, 'prep.1.jsonl', ev({ type: 'result', subtype: 'success', num_turns: 1 }));
    const before = readFileSync(path, 'utf8').length;
    assert.ok(redactFile(path) > 0);
    assert.ok(readFileSync(path, 'utf8').length < before);
    await until('the last line', () => f.out().includes('result: success'));
    await sleep(60);
    assert.equal(f.out(), 'session started\n> Bash: env\n! Bash failed: Authorization: Bearer [redacted:bearer]\nresult: success, 1 turn\n');
    assert.ok(!f.out().includes(secret));
  } finally {
    await f.stop();
  }
});

test('a stream replaced by a new one (a restarted dispatcher truncates it) is read from its start', async () => {
  const state = stateDir();
  stream(state, 'prep.1.jsonl', ev({ type: 'system', subtype: 'init', model: 'first', message: {} }) + said('old one') + said('old two'));
  const f = follow(state, { node: 'prep' });
  try {
    await until('old', () => f.out().includes('old two'));
    writeFileSync(join(state, 'logs', 'prep.1.jsonl'), ev({ type: 'system', subtype: 'init', model: 'second', message: {} }) + said('new'));
    await until('new', () => f.out().includes('new\n'));
    assert.equal(f.out(), 'session started (first)\nold one\nold two\nsession started (second)\nnew\n');
  } finally {
    await f.stop();
  }
});

test('a line far longer than anyone wants is skipped up to its newline, and the lines after it still come', () => {
  const dir = tmp();
  const p = join(dir, 'f');
  writeFileSync(p, 'before\n');
  const f = new Follower(p);
  assert.deepEqual(f.poll().lines, ['before']);
  const chunk = 'x'.repeat(1024 * 1024);
  for (let i = 0; i < 9; i++) appendFileSync(p, chunk);
  assert.deepEqual(f.poll().lines, []);
  appendFileSync(p, 'tail of the long line\nafter\n');
  assert.deepEqual(f.poll().lines, ['after']);
});

test('a file that goes away and comes back is read again from its start', () => {
  const dir = tmp();
  const p = join(dir, 'f');
  const f = new Follower(p);
  assert.deepEqual(f.poll(), { exists: false, lines: [] });
  writeFileSync(p, 'one\ntwo\n');
  assert.deepEqual(f.poll().lines, ['one', 'two']);
  rmSync(p);
  assert.equal(f.poll().exists, false);
  writeFileSync(p, 'three\n');
  assert.deepEqual(f.poll().lines, ['three']);
  appendFileSync(p, 'four\r\n');
  assert.deepEqual(f.poll().lines, ['four']);
});

test('--workers-only follows the running workers and not the dispatcher log: the dispatcher pane beside it already prints that', async () => {
  const state = stateDir();
  const alive = new Set([4242, 5151]);
  pids(state, { dispatcher: 4242, workers: { prep: 5151 } });
  log(state, 'dispatcher.log', '12:00:01 launch prep\n');
  stream(state, 'prep.1.jsonl', said('prep starts'));
  // --workers shows both (what it always did)
  const both = await once(state, { workers: true, isAlive: (p) => alive.has(p) });
  assert.equal(both.out, '12:00:01 launch prep\n[prep] prep starts\n');
  // --workers-only shows the worker alone, from the first look and as it goes on
  const f = follow(state, { workersOnly: true, isAlive: (p) => alive.has(p) });
  try {
    await until('the worker line', () => f.out().includes('[prep] prep starts\n'));
    log(state, 'dispatcher.log', '12:00:09 a dispatcher line that comes later\n');
    stream(state, 'prep.1.jsonl', said('prep goes on'));
    await until('the next worker line', () => f.out().includes('[prep] prep goes on\n'));
    await sleep(60);
  } finally {
    await f.stop();
  }
  assert.equal(f.out(), '[prep] prep starts\n[prep] prep goes on\n', 'not one line of the dispatcher log');
  assert.ok(!f.err().includes('no dispatcher log'), 'it does not wait for or complain about a log it does not read');
});

test('--workers-only with no dispatcher running says there are no workers, and is no error to follow', async () => {
  const state = stateDir();
  log(state, 'dispatcher.log', '12:00:01 exiting 0\n');
  stream(state, 'prep.1.jsonl', said('an old line'));
  const r = await once(state, { workersOnly: true });
  assert.equal(r.out, '', "what was logged before is the dispatcher pane's to show, and a worker that is not running is not followed");
  assert.match(r.err, /no dispatcher is running for g1, so no workers; nothing to show/);
  assert.equal(r.code, 1);
  const f = follow(state, { workersOnly: true });
  try {
    await until('the note', () => f.err().includes('no dispatcher is running for g1, so no workers; waiting in case one starts'));
  } finally {
    await f.stop();
  }
  assert.equal(f.out(), '');
});

// ---- the command line

test('arguments: the graph, --node, --workers, --lines, --no-follow, --color and what they refuse', () => {
  assert.deepEqual(parseTailArgs(['g1']), {
    graph: 'g1',
    node: null,
    workers: false,
    workersOnly: false,
    follow: true,
    lines: 20,
    color: false,
    help: false,
    pollMs: undefined,
  });
  const o = /** @type {any} */ (parseTailArgs(['--node=prep', 'g1', '-n', '5', '--no-follow', '--color']));
  assert.deepEqual([o.graph, o.node, o.lines, o.follow, o.color], ['g1', 'prep', 5, false, true]);
  assert.equal(/** @type {any} */ (parseTailArgs(['--workers'])).workers, true);
  // --workers-only is --workers without the dispatcher's own log
  const only = /** @type {any} */ (parseTailArgs(['g1', '--workers-only']));
  assert.deepEqual([only.workers, only.workersOnly], [true, true]);
  assert.equal(/** @type {any} */ (parseTailArgs(['--workers'])).workersOnly, false);
  assert.match(/** @type {any} */ (parseTailArgs(['--lines', 'many'])).error, /number of lines/);
  assert.match(/** @type {any} */ (parseTailArgs(['--node'])).error, /needs a value/);
  assert.match(/** @type {any} */ (parseTailArgs(['--bogus'])).error, /unknown option --bogus/);
  assert.match(/** @type {any} */ (parseTailArgs(['g1', 'g2'])).error, /one graph at a time/);
});

/** What `main` does with an argv, with streams of its own and the state in a config home of its own. */
async function command(argv, { env = {}, graph = null, signals = null } = {}) {
  const home = tmp();
  const [stdout, stderr] = [sink(), sink()];
  const code = await main(argv, { ENFORCER_CONFIG_HOME: home, ...env }, { graph, stdout, stderr, signals: signals ?? new EventEmitter() });
  return { code, out: stdout.text, err: stderr.text, home };
}

test('the command refuses what it cannot follow: no graph, an unsafe name, both --node and --workers, a bad option', async () => {
  assert.equal((await command([])).code, 2);
  assert.match((await command([])).err, /name a graph/);
  assert.equal((await command(['../x'])).code, 2);
  assert.equal((await command(['g1', '--node', 'a/b'])).code, 2);
  assert.equal((await command(['g1', '--node', 'a', '--workers'])).code, 2);
  assert.equal((await command(['g1', '--node', 'a', '--workers-only'])).code, 2, 'one step or the workers, not both');
  assert.equal((await command(['g1', '--lines', 'x'])).code, 2);
  const help = await command(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.out, /^usage: enforcer dispatch tail/);
  // the graph the front door resolved (GRAPH_ID or .enforcer/graph.json) is used when none is named
  const r = await command(['--no-follow'], { graph: 'from-project' });
  assert.equal(r.code, 1);
  assert.match(r.err, /nothing to show for from-project/);
});

test('Ctrl-C, a terminate and a hang-up end it with exit 0 and nothing on stderr but its own notes', async () => {
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const signals = new EventEmitter();
    const home = tmp();
    mkdirSync(join(home, 'dispatch', 'g1'), { recursive: true });
    writeFileSync(join(home, 'dispatch', 'g1', 'dispatcher.log'), '12:00:01 hello\n');
    const [stdout, stderr] = [sink(), sink()];
    const done = main(['g1', '--poll-ms', '10'], { ENFORCER_CONFIG_HOME: home }, { stdout, stderr, signals });
    await until('it is following', () => stdout.text.includes('hello'));
    assert.equal(signals.listenerCount(sig), 1);
    signals.emit(sig);
    assert.equal(await done, 0, sig);
    assert.equal(signals.listenerCount(sig), 0, 'its handlers are gone');
    assert.equal(stderr.text, '-- no dispatcher is running for g1; showing what is logged, and following in case one starts\n');
  }
});

test('output closed early (EPIPE) ends it quietly with exit 0', async () => {
  const home = tmp();
  mkdirSync(join(home, 'dispatch', 'g1'), { recursive: true });
  const logFile = join(home, 'dispatch', 'g1', 'dispatcher.log');
  writeFileSync(logFile, '12:00:01 hello\n');
  const stdout = Object.assign(new EventEmitter(), {
    write: (/** @type {string} */ _s, /** @type {any} */ cb) => {
      queueMicrotask(() => stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
      cb?.();
      return true;
    },
  });
  const stderr = Object.assign(new EventEmitter(), { write: () => true });
  const done = main(['g1', '--poll-ms', '10'], { ENFORCER_CONFIG_HOME: home }, { stdout, stderr, signals: new EventEmitter() });
  assert.equal(await done, 0);
});

// ---- the real command, in a process of its own

const env = (home, extra = {}) => ({
  PATH: process.env.PATH,
  SYSTEMROOT: process.env.SYSTEMROOT,
  HOME: home,
  ENFORCER_CONFIG_HOME: join(home, 'cfg'),
  ENFORCER_DISPATCH_HANDOFF: '1',
  ...extra,
});
function run(args, { home, extra = {}, cwd = home } = {}) {
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'enforcer'), 'dispatch', 'tail', ...args], { env: env(home, extra), cwd });
  const r = { child, out: '', err: '', closed: new Promise((res) => child.on('close', (code, signal) => res({ code, signal }))) };
  child.stdout.on('data', (d) => (r.out += d));
  child.stderr.on('data', (d) => (r.err += d));
  return r;
}
function liveState(home, graph = 'g1') {
  const dir = join(home, 'cfg', 'dispatch', graph);
  mkdirSync(join(dir, 'logs'), { recursive: true });
  return dir;
}

test('the real command: the key the environment holds never reaches the output, and the output has no escape sequence off a terminal', async () => {
  const home = tmp();
  const dir = liveState(home);
  writeFileSync(join(dir, 'dispatcher.log'), `12:00:01 sign-in with ${KEY}\n`);
  writeFileSync(join(dir, 'logs', 'prep.1.jsonl'), tool('t1', 'Bash', { command: `echo ${KEY}` }) + result('t1', `\x1b[31m${KEY}\x1b[0m failed`, true));
  const a = run(['g1', '--no-follow'], { home, extra: { ENFORCER_API_KEY: KEY } });
  const b = run(['g1', '--node', 'prep', '--no-follow'], { home, extra: { ENFORCER_API_KEY: KEY } });
  assert.equal((await a.closed).code, 0, a.err);
  assert.equal((await b.closed).code, 0, b.err);
  assert.equal(a.out, '12:00:01 sign-in with [redacted:secret]\n');
  assert.equal(b.out, '> Bash: echo [redacted:secret]\n! Bash failed: [redacted:secret] failed\n');
  for (const r of [a, b]) assert.ok(!(r.out + r.err).includes(KEY) && !r.out.includes('\x1b'), r.out + r.err);
});

test('the real command: --workers-only shows a running worker and not the dispatcher log; --workers shows both', async () => {
  const home = tmp();
  const dir = liveState(home);
  // the dispatcher is this process (alive), the worker too
  writeFileSync(join(dir, 'pids.json'), JSON.stringify({ dispatcher: process.pid, workers: { prep: process.pid } }));
  writeFileSync(join(dir, 'dispatcher.log'), '12:00:01 launch prep\n');
  writeFileSync(join(dir, 'logs', 'prep.1.jsonl'), said('prep starts'));
  const only = run(['g1', '--workers-only', '--no-follow'], { home });
  const both = run(['g1', '--workers', '--no-follow'], { home });
  assert.equal((await only.closed).code, 0, only.err);
  assert.equal((await both.closed).code, 0, both.err);
  assert.equal(only.out, '[prep] prep starts\n');
  assert.equal(both.out, '12:00:01 launch prep\n[prep] prep starts\n');
});

test('the real command: Ctrl-C and a hang-up end it with exit 0 and no stack trace', async (t) => {
  if (process.platform === 'win32') return t.skip('signals');
  for (const sig of ['SIGINT', 'SIGHUP']) {
    const home = tmp();
    writeFileSync(join(liveState(home), 'dispatcher.log'), '12:00:01 hello\n');
    const r = run(['g1', '--poll-ms', '20'], { home });
    await until('it follows', () => r.out.includes('hello'));
    r.child.kill(sig);
    const { code, signal } = await r.closed;
    assert.deepEqual([code, signal], [0, null], `${sig}: ${r.err}`);
    assert.doesNotMatch(r.err, /\n\s+at |Error|Unhandled/, r.err);
  }
});

test('the real command: a reader that closes early (| head) ends it with exit 0 and nothing on stderr', async (t) => {
  if (process.platform === 'win32') return t.skip('pipes');
  const home = tmp();
  const dir = liveState(home);
  writeFileSync(join(dir, 'dispatcher.log'), '12:00:01 hello\n');
  const r = run(['g1', '--poll-ms', '20'], { home });
  await until('it follows', () => r.out.includes('hello'));
  r.child.stdout.destroy(); // the reader is gone
  const feeding = setInterval(() => appendFileSync(join(dir, 'dispatcher.log'), '12:00:02 more\n'), 20);
  try {
    const { code, signal } = await Promise.race([r.closed, after(8000, { code: 'still running', signal: null })]);
    assert.deepEqual([code, signal], [0, null], r.err);
    assert.doesNotMatch(r.err, /EPIPE|\n\s+at |Unhandled/, r.err);
  } finally {
    clearInterval(feeding);
    r.child.kill('SIGKILL');
  }
});

test('the real command with --lite: the state directory is the Graph Watch Lite one, with nothing exported', async (t) => {
  if (process.platform === 'win32') return t.skip('dispatch is not run on Windows');
  const INSTANCE = 'inst-0123';
  const TOKEN = 'lite-token-0123456789abcdef';
  const srv = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', instance: INSTANCE }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(undefined)));
  t.after(() => srv.close());
  const port = /** @type {any} */ (srv.address()).port;
  const home = tmp();
  const lite = join(home, 'lite');
  mkdirSync(lite);
  writeFileSync(join(lite, 'run.json'), JSON.stringify({ pid: process.pid, port, started_at: '2026-12-21T00:00:00Z', version: 'v0.1.18', instance: INSTANCE }));
  writeFileSync(join(lite, 'token'), TOKEN);
  const dir = join(home, 'cfg', 'dispatch', `g1@127.0.0.1-${port}`);
  mkdirSync(join(dir, 'logs'), { recursive: true });
  writeFileSync(join(dir, 'dispatcher.log'), `12:00:01 hello from lite, token ${TOKEN}\n`);
  const r = run(['g1', '--lite', '--no-follow'], { home, extra: { GWLITE_HOME: lite } });
  const { code } = await r.closed;
  assert.equal(code, 0, r.err);
  assert.equal(r.out, '12:00:01 hello from lite, token [redacted:secret]\n', 'the app token that --lite read is redacted too');
  // and a step's stream, as `dispatch --lite` would have written it
  writeFileSync(join(dir, 'logs', 'prep.1.jsonl'), said('working'));
  const s = run(['g1', '--node', 'prep', '--no-follow', '--lite'], { home, extra: { GWLITE_HOME: lite } });
  assert.equal((await s.closed).code, 0, s.err);
  assert.equal(s.out, 'working\n');
});

test('liveDispatcher reads pids.json, then dispatcher.pid', () => {
  const state = tmp();
  assert.equal(
    liveDispatcher(state, () => true),
    null,
  );
  writeFileSync(join(state, 'dispatcher.pid'), '77');
  assert.equal(
    liveDispatcher(state, (p) => p === 77),
    77,
  );
  pids(state, { dispatcher: 88 });
  assert.equal(
    liveDispatcher(state, (p) => p === 88 || p === 77),
    88,
  );
  assert.equal(
    liveDispatcher(state, () => false),
    null,
  );
});

/** A runtime copy (plugin.json, no Claude Code manifest directory) and an installed plugin whose bin says it was called. */
function runtimeCopy(base) {
  const copy = join(base, 'codex', '1.3.26');
  for (const d of ['bin', 'src', 'lib', 'hooks', 'plugin.json', 'package.json']) cpSync(join(ROOT, d), join(copy, d), { recursive: true });
  const cfg = join(base, 'claude');
  const installed = join(cfg, 'plugins', 'cache', 'instruxi', 'enforcer', '1.3.29');
  mkdirSync(join(installed, `${DOT}-plugin`), { recursive: true });
  mkdirSync(join(installed, 'bin'));
  writeFileSync(join(installed, 'plugin.json'), '{"name":"enforcer","version":"1.3.29"}');
  writeFileSync(join(installed, `${DOT}-plugin`, 'plugin.json'), '{"name":"enforcer","version":"1.3.29"}');
  writeFileSync(join(installed, 'bin', 'enforcer'), "process.stdout.write('the installed copy ran: ' + process.argv.slice(2).join(' '));\n");
  return { copy, cfg };
}
async function outOf(args, env) {
  const child = spawn(process.execPath, args, { env });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  const code = await new Promise((r) => child.on('close', r));
  return { code, out };
}

test('from a runtime copy it does not hand off to the installed plugin: it only reads files, and that copy may be older', async (t) => {
  if (process.platform === 'win32') return t.skip('dispatch is not run on Windows');
  const base = tmp();
  const { copy, cfg } = runtimeCopy(base);
  const dir = join(base, 'cfg', 'dispatch', 'g1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'dispatcher.log'), '12:00:01 hello\n');
  const r = await outOf([join(copy, 'bin', 'enforcer'), 'dispatch', 'tail', 'g1', '--no-follow'], {
    PATH: process.env.PATH,
    HOME: base,
    ENFORCER_CONFIG_HOME: join(base, 'cfg'),
    CLAUDE_CONFIG_DIR: cfg,
  });
  assert.equal(r.code, 0);
  assert.equal(r.out, '12:00:01 hello\n');
});

test('from a runtime copy `dispatch --lite tail` is not handed off either: tail is the first word once --lite is out', async (t) => {
  if (process.platform === 'win32') return t.skip('dispatch is not run on Windows');
  const INSTANCE = 'inst-0456';
  const srv = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', instance: INSTANCE }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(undefined)));
  t.after(() => srv.close());
  const port = /** @type {any} */ (srv.address()).port;
  const base = tmp();
  const { copy, cfg } = runtimeCopy(base);
  const lite = join(base, 'lite');
  mkdirSync(lite);
  writeFileSync(join(lite, 'run.json'), JSON.stringify({ pid: process.pid, port, started_at: '2026-12-21T00:00:00Z', version: 'v0.1.18', instance: INSTANCE }));
  writeFileSync(join(lite, 'token'), 'lite-token-0123456789abcdef');
  const dir = join(base, 'cfg', 'dispatch', `g1@127.0.0.1-${port}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'dispatcher.log'), '12:00:01 hello\n');
  const env = { PATH: process.env.PATH, HOME: base, ENFORCER_CONFIG_HOME: join(base, 'cfg'), CLAUDE_CONFIG_DIR: cfg, GWLITE_HOME: lite };
  for (const argv of [
    ['--lite', 'tail', 'g1', '--no-follow'],
    ['tail', 'g1', '--lite', '--no-follow'],
  ]) {
    const r = await outOf([join(copy, 'bin', 'enforcer'), 'dispatch', ...argv], env);
    assert.deepEqual([r.code, r.out], [0, '12:00:01 hello\n'], argv.join(' '));
  }
});
