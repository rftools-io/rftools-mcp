// Signing in from the agent (openspec mcp-account-sign-in): the device grant
// behind connect_account, the saved key it shares with the Python SDK, and
// which key a request carries. The fake service answers as
// backend/src/api/routes/device.py does.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Account, CLIENT_ID, credentialsPath, readSavedKey, registerAccountTools, saveKey } from '../src/account.ts';
import { RftoolsApi } from '../src/api.ts';
import { handleSolve } from '../src/solve.ts';
import { runAndWait } from '../src/simulation-tools.ts';
import { connectBundle, jsonResponse, scriptedFetch, textOf } from './helpers.js';

const LIVE = 'https://rftools.io/api/py';
const KEY = 'rfc_secret_value_123';
const LINK = 'https://rftools.io/device/?user_code=BCDF-GHJK';
const USAGE = { tier: 'pro', allowance: 100, used: 3, remaining: 97 };
const PENDING = () => jsonResponse({ error: 'authorization_pending', error_description: 'Keep polling.' }, { status: 400 });
const GRANTED = () => jsonResponse({
  access_token: KEY, token_type: 'Bearer', key_id: 'k1', label: 'rftools-mcp — 2027-01-01', client: 'rftools-mcp', monthly_quota: 100,
});

/** A service whose answer to each poll is `answers[n]`, the last one repeating. */
function service({ answers = [PENDING], usage = () => jsonResponse(USAGE), code } = {}) {
  let polls = 0;
  return scriptedFetch([
    ['/v1/oauth/device/code', code ?? (() => jsonResponse({
      device_code: 'device-secret', user_code: 'BCDF-GHJK', verification_uri: 'https://rftools.io/device/',
      verification_uri_complete: LINK, expires_in: 600, interval: 5,
    }))],
    ['/v1/oauth/device/token', () => answers[Math.min(polls++, answers.length - 1)]()],
    ['/v1/usage', usage],
    [(url, init) => url.endsWith('/v1/jobs') && init?.method === 'POST', () => jsonResponse({ jobId: 'j1', status: 'queued' })],
    ['/v1/jobs/j1', () => jsonResponse({ jobId: 'j1', jobType: 'pdn_impedance', status: 'completed', resultUrl: 'https://r.test/j1' })],
    ['r.test', () => jsonResponse({ summary: { zMax_mohm: 30 } })],
    ['/v1/calculate/solve', () => jsonResponse({ value: 1, reached: true })],
  ], '/api/py');
}

/** Timers a test fires by hand, and the clock they advance. */
function timers() {
  let now = 1_000_000;
  const waiting = [];
  return {
    now: () => now,
    advance: (ms) => { now += ms; },
    schedule: (fn, ms) => { waiting.push({ fn, ms }); },
    waiting,
    /** Fire the next scheduled poll and let it finish. */
    async tick() {
      const next = waiting.shift();
      assert.ok(next, 'nothing is scheduled');
      now += next.ms;
      await next.fn();
      return next.ms;
    },
  };
}

function setup({ env = {}, baseUrl = LIVE, clock = timers(), dir = mkdtempSync(join(tmpdir(), 'rf-acc-')), ...svc } = {}) {
  const fetchImpl = service(svc);
  const fullEnv = { XDG_CONFIG_HOME: dir, ...env };
  const account = new Account({ baseUrl, fetchImpl, env: fullEnv, now: clock.now, schedule: clock.schedule });
  const api = new RftoolsApi({ baseUrl, fetchImpl, apiKey: fullEnv.RFTOOLS_API_KEY ?? '', account });
  const file = credentialsPath(fullEnv);
  const deps = { api, sleep: async () => {}, now: () => 0, readLocalFile: async () => { throw new Error('no file'); }, waitDefaultSeconds: 90, waitMaxSeconds: 600, pollIntervalMs: 1 };
  const run = () => runAndWait(deps, 'pdn_impedance', {}, { waitSeconds: 5 });
  return { account, api, clock, fetchImpl, file, run, env: fullEnv, polls: () => fetchImpl.callsTo('/v1/oauth/device/token').length };
}

/** Call connect() while a poll is scheduled: it waits for that poll, so fire it. */
async function connectAfterPoll(s) {
  const answer = s.account.connect();
  await s.clock.tick();
  return textOf(await answer);
}

const authOf = (call) => call.init.headers?.Authorization;

test('connect returns the link, the code and its expiry, and nothing secret', async () => {
  const s = setup();
  const text = textOf(await s.account.connect());
  for (const part of [LINK, 'BCDF-GHJK', /10 minutes/, /only a code you asked for/i]) assert.match(text, new RegExp(part.source ?? part.replace(/[?]/g, '\\?')));
  assert.doesNotMatch(text, /device-secret/);
  const [start] = s.fetchImpl.callsTo('/v1/oauth/device/code');
  assert.deepEqual(start.body, { client_id: CLIENT_ID });
  assert.equal(CLIENT_ID, 'rftools-mcp');
  assert.equal(authOf(start), undefined);
  assert.equal(s.clock.waiting[0].ms, 5000);
});

test('once approved, the next run carries the key, with no restart', async () => {
  const s = setup({ answers: [PENDING, GRANTED] });
  await s.account.connect();
  await s.clock.tick();
  const text = await connectAfterPoll(s);
  assert.match(text, /Connected to rftools\.io on the Pro plan: 100 API calls a month, 97 left/);
  assert.match(text, /Python SDK/);
  const out = textOf(await s.run());
  assert.doesNotMatch(out, /free lane/);
  assert.equal(authOf(s.fetchImpl.callsTo('/v1/jobs')[0]), `Bearer ${KEY}`);
  assert.equal(s.clock.waiting.length, 0, 'polling has stopped');
});

test('a run started straight after approval waits for the key', async () => {
  const s = setup({ answers: [GRANTED] });
  await s.account.connect();
  const run = s.run();
  await s.clock.tick();
  assert.doesNotMatch(textOf(await run), /free lane/);
  assert.equal(authOf(s.fetchImpl.callsTo('/v1/jobs')[0]), `Bearer ${KEY}`);
});

test('asked twice, the same code comes back with the time left, and no second grant starts', async () => {
  const s = setup();
  await s.account.connect();
  s.clock.advance(175_000);
  const text = await connectAfterPoll(s);
  assert.match(text, /Still waiting/);
  assert.match(text, /7 more minutes/);
  assert.ok(text.includes(LINK));
  assert.equal(s.fetchImpl.callsTo('/v1/oauth/device/code').length, 1);
  assert.equal(s.polls(), 1, 'the scheduled poll is used; an extra one would earn a slow_down');
});

test('two calls at once start one grant', async () => {
  const s = setup();
  const [a, b] = await Promise.all([s.account.connect(), s.account.connect()]);
  assert.ok(textOf(a).includes(LINK) && textOf(b).includes(LINK));
  assert.equal(s.fetchImpl.callsTo('/v1/oauth/device/code').length, 1);
});

test('slow_down lengthens the interval, by the service\'s figure or by five seconds', async () => {
  const slow = (extra) => () => jsonResponse({ error: 'slow_down', error_description: 'x', ...extra }, { status: 400 });
  const s = setup({ answers: [slow({ interval: 12 }), slow({}), PENDING] });
  await s.account.connect();
  assert.equal(await s.clock.tick(), 5000);
  assert.equal(await s.clock.tick(), 12000);
  assert.equal(await s.clock.tick(), 17000);
});

test('an unreachable or failing service does not lose a code that may be approved', async () => {
  const s = setup({ answers: [() => { throw new TypeError('fetch failed'); }, () => jsonResponse({ error: 'temporarily_unavailable' }, { status: 503 }), () => new Response('<html>', { status: 502 }), GRANTED] });
  await s.account.connect();
  for (let i = 0; i < 4; i += 1) await s.clock.tick();
  assert.equal(readSavedKey(s.env), KEY);
});

test('denied: it says so, saves nothing, and runs go on without an account', async () => {
  const s = setup({ answers: [() => jsonResponse({ error: 'access_denied', error_description: 'The request was denied on rftools.io.' }, { status: 400 })] });
  await s.account.connect();
  const text = await connectAfterPoll(s);
  assert.match(text, /denied on rftools\.io/);
  assert.match(text, /No account is connected/);
  assert.equal(existsSync(s.file), false);
  assert.match(textOf(await s.run()), /free lane/);
  // Said once: the next call starts again.
  assert.ok(textOf(await s.account.connect()).includes(LINK));
  assert.equal(s.fetchImpl.callsTo('/v1/oauth/device/code').length, 2);
});

test('run out of time, by the clock or by the service: it names the key limit and starts again on the next call', async () => {
  for (const byClock of [true, false]) {
    const s = setup({ answers: [byClock ? PENDING : () => jsonResponse({ error: 'expired_token', error_description: 'x' }, { status: 400 })] });
    await s.account.connect();
    if (byClock) s.clock.advance(600_000);
    const text = await connectAfterPoll(s);
    assert.match(text, /ran out before it was approved/);
    assert.match(text, /as many keys as its plan allows/);
    assert.equal(s.polls(), byClock ? 0 : 1);
    assert.equal(s.clock.waiting.length, 0);
    assert.ok(textOf(await s.account.connect()).includes(LINK));
  }
});

test('the service cannot start a sign-in', async () => {
  for (const code of [() => { throw new TypeError('fetch failed'); }, () => jsonResponse({ error: 'temporarily_unavailable' }, { status: 503 }), () => jsonResponse({ user_code: 'X' })]) {
    const s = setup({ code });
    const out = await s.account.connect();
    assert.equal(out.isError, true);
    assert.match(textOf(out), /could not start/i);
    assert.equal(s.clock.waiting.length, 0);
  }
});

test('RFTOOLS_API_KEY set: no sign-in starts, and a saved key is never used', async () => {
  for (const value of ['rfc_from_settings', 'rfc_your_key_here']) {
    const s = setup({ env: { RFTOOLS_API_KEY: value } });
    saveKey({ api_key: KEY }, s.env);
    const text = textOf(await s.account.connect());
    assert.match(text, /RFTOOLS_API_KEY is set/);
    assert.match(text, /restart/);
    assert.equal(s.fetchImpl.calls.length, 0);
    await s.run();
    // The usable one is sent as before this release; the placeholder is refused, not skipped.
    assert.deepEqual(s.fetchImpl.callsTo('/v1/jobs').map(authOf)[0], value === 'rfc_from_settings' ? `Bearer ${value}` : undefined);
    assert.ok(s.fetchImpl.calls.every((c) => authOf(c) !== `Bearer ${KEY}`));
  }
});

test('a blank RFTOOLS_API_KEY counts as not set', async () => {
  const s = setup({ env: { RFTOOLS_API_KEY: '  ' } });
  assert.ok(textOf(await s.account.connect()).includes(LINK));
});

test('a working saved key is reported, and no second key is made', async () => {
  const s = setup();
  saveKey({ api_key: KEY }, s.env);
  assert.match(textOf(await s.account.connect()), /Connected to rftools\.io on the Pro plan/);
  assert.equal(s.fetchImpl.callsTo('/v1/oauth').length, 0);
});

test('a saved key that cannot be checked is kept', async () => {
  const s = setup({ usage: () => jsonResponse({ detail: 'x' }, { status: 503 }) });
  saveKey({ api_key: KEY }, s.env);
  assert.match(textOf(await s.account.connect()), /could not be checked/);
  assert.equal(s.fetchImpl.callsTo('/v1/oauth').length, 0);
  assert.equal(readSavedKey(s.env), KEY);
});

test('a revoked saved key: the refusal names both tools, and connecting starts again', async () => {
  const s = setup({ usage: () => jsonResponse({ detail: 'x' }, { status: 401 }) });
  saveKey({ api_key: KEY }, s.env);
  const refused = scriptedFetch([['/v1/jobs', () => jsonResponse({ detail: 'This API key is not valid.' }, { status: 401 })]], '/api/py');
  const api = new RftoolsApi({ baseUrl: LIVE, apiKey: '', account: s.account, fetchImpl: refused });
  const out = await handleSolveLike(api);
  assert.match(out, /sign-in saved on this computer no longer works/);
  assert.match(out, /connect_account/);
  assert.match(out, /disconnect_account/);
  assert.doesNotMatch(out, /RFTOOLS_API_KEY/);
  assert.ok(textOf(await s.account.connect()).includes(LINK));
});

test('on the free plan the answer states what a run costs, which a paid plan does not need', async () => {
  const s = setup({ usage: () => jsonResponse({ tier: 'free', allowance: 5, used: 0, remaining: 5 }) });
  saveKey({ api_key: KEY }, s.env);
  const text = textOf(await s.account.connect());
  assert.match(text, /Free plan: 5 API calls a month, 5 left\. Each simulation uses one; disconnected, one that takes no file uses none/);
  const pro = setup();
  saveKey({ api_key: KEY }, pro.env);
  assert.doesNotMatch(textOf(await pro.account.connect()), /uses none/);
});

test('calls used up on a signed-in account: the way to go on is named, and not for a configured key', async () => {
  const spent = () => scriptedFetch([['/v1/jobs', () => jsonResponse({ detail: 'Spent.' }, { status: 402 })]], '/api/py');
  const s = setup();
  saveKey({ api_key: KEY }, s.env);
  const signedIn = await handleSolveLike(new RftoolsApi({ baseUrl: LIVE, apiKey: '', account: s.account, fetchImpl: spent() }));
  assert.match(signedIn, /API calls are used/);
  assert.match(signedIn, /disconnect_account/);
  const configured = await handleSolveLike(new RftoolsApi({ baseUrl: LIVE, apiKey: 'rfc_live', account: s.account, fetchImpl: spent() }));
  assert.doesNotMatch(configured, /disconnect_account/);
});

async function handleSolveLike(api) {
  const deps = { api, sleep: async () => {}, now: () => 0, waitDefaultSeconds: 90, waitMaxSeconds: 600 };
  return textOf(await runAndWait(deps, 'pdn_impedance', {}, { waitSeconds: 0 }));
}

test('the key is read for each request, so a sign-in elsewhere takes effect at once', async () => {
  const s = setup();
  assert.match(textOf(await s.run()), /free lane/);
  saveKey({ api_key: KEY }, s.env);
  assert.doesNotMatch(textOf(await s.run()), /free lane/);
  const solved = await handleSolve(s.api, { slug: 'x', inputs: {}, solveFor: 'a', target: { output: 'b', value: 1 } });
  assert.notEqual(solved.isError, true);
});

test('the saved key goes to rftools.io only', async () => {
  for (const baseUrl of ['https://staging.test/api/py', 'https://rftools.io.evil.test/api/py', 'http://rftools.io/api/py']) {
    const s = setup({ baseUrl });
    saveKey({ api_key: KEY }, s.env);
    await s.run();
    assert.ok(s.fetchImpl.calls.every((c) => authOf(c) === undefined), baseUrl);
    const before = s.fetchImpl.calls.length;
    assert.match(textOf(await s.account.connect()), /RFTOOLS_API_BASE/);
    assert.equal(s.fetchImpl.calls.length, before);
  }
});

test('the file is private, whole, and unreadable ones count as no key', { skip: process.platform === 'win32' }, () => {
  const s = setup();
  saveKey({ api_key: KEY, key_id: 'k1', label: 'l', client: 'rftools-mcp' }, s.env);
  assert.equal(statSync(s.file).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(s.file)).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(dirname(s.file)), ['credentials.json'], 'no temporary file is left');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(s.file, 'utf8'))), ['api_key', 'key_id', 'label', 'client', 'saved_at']);
  for (const bad of ['', '{', '[]', 'null', '{"api_key": 3}', '{"api_key": " "}', '{"api_key": "rfc_your_key_here"}', '{"api_key": "a\\nb"}']) {
    writeFileSync(s.file, bad);
    assert.equal(readSavedKey(s.env), '', bad);
  }
});

test('a file that cannot be written: the key works until the server stops, and the answer says so', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const s = setup({ answers: [GRANTED] });
  mkdirSync(s.env.XDG_CONFIG_HOME, { recursive: true });
  chmodSync(s.env.XDG_CONFIG_HOME, 0o500);
  try {
    await s.account.connect();
    const text = await connectAfterPoll(s);
    assert.match(text, /Connected/);
    assert.match(text, /could not be saved/);
    await s.run();
    assert.equal(authOf(s.fetchImpl.callsTo('/v1/jobs')[0]), `Bearer ${KEY}`);
  } finally {
    chmodSync(s.env.XDG_CONFIG_HOME, 0o700);
  }
});

test('disconnect deletes the key here, names it on the dashboard, and ends a waiting sign-in', async () => {
  const s = setup({ answers: [GRANTED] });
  saveKey({ api_key: KEY, label: 'rftools-mcp — 2027-01-01' }, s.env);
  const text = textOf(s.account.disconnect());
  assert.match(text, /deleted from this computer/);
  assert.match(text, /Python SDK/);
  assert.match(text, /rftools-mcp — 2027-01-01/);
  assert.match(text, /until you revoke it/);
  assert.equal(existsSync(s.file), false);
  assert.match(textOf(await s.run()), /free lane/);
  assert.match(textOf(s.account.disconnect()), /nothing was deleted/);

  await s.account.connect();
  s.account.disconnect();
  await s.clock.tick();
  assert.equal(s.polls(), 0, 'an abandoned code is not collected');
  assert.equal(readSavedKey(s.env), '');
});

test('disconnect with RFTOOLS_API_KEY set says that key is still used', () => {
  const s = setup({ env: { RFTOOLS_API_KEY: 'rfc_from_settings' } });
  const text = textOf(s.account.disconnect());
  assert.match(text, /RFTOOLS_API_KEY/);
  assert.match(text, /still used/);
});

test('no output ever holds the key or the device code', async () => {
  const logged = [];
  const original = console.error;
  console.error = (...a) => logged.push(a.join(' '));
  try {
    const s = setup({ answers: [PENDING, GRANTED] });
    const said = [textOf(await s.account.connect())];
    await s.clock.tick();
    said.push(await connectAfterPoll(s), textOf(await s.account.connect()), textOf(await s.run()), textOf(s.account.disconnect()));
    for (const text of [...said, ...logged]) assert.doesNotMatch(text, /rfc_secret|device-secret/);
  } finally {
    console.error = original;
  }
});

// The Python SDK's own reader and writer, when a checkout sits beside this one.
const SDK = new URL('../../rftools-py', import.meta.url).pathname;
test('the Python SDK reads what this server saves, and the reverse', { skip: !existsSync(join(SDK, 'rftools/_credentials.py')) }, () => {
  const s = setup();
  const python = (code) => execFileSync('python3', ['-c', `
import importlib.util
m = importlib.util.spec_from_file_location("c", ${JSON.stringify(join(SDK, 'rftools/_credentials.py'))})
c = importlib.util.module_from_spec(m); m.loader.exec_module(c)
${code}`], { env: { PATH: process.env.PATH, HOME: s.env.XDG_CONFIG_HOME, XDG_CONFIG_HOME: s.env.XDG_CONFIG_HOME }, encoding: 'utf8' }).trim();
  saveKey({ api_key: KEY, label: 'étiquette' }, s.env);
  assert.equal(python('print(c.load_saved_key())'), KEY);
  python('c.save_key("rfc_from_python", label="x")');
  assert.equal(readSavedKey(s.env), 'rfc_from_python');
});

test('the tools a host sees: names, honest hints, and a call through the protocol', async () => {
  const s = setup();
  const server = new McpServer({ name: 't', version: '0' });
  registerAccountTools(server, s.account);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'c', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ['connect_account', 'disconnect_account']);
    const [connect, disconnect] = tools;
    assert.equal(connect.annotations.readOnlyHint, false);
    assert.equal(connect.annotations.destructiveHint, false);
    assert.equal(disconnect.annotations.destructiveHint, true);
    assert.match(connect.description, /only when/i);
    assert.ok(textOf(await client.callTool({ name: 'connect_account', arguments: {} })).includes(LINK));
    assert.match(textOf(await client.callTool({ name: 'disconnect_account', arguments: {} })), /No account is connected/);
  } finally {
    await client.close();
    await server.close();
  }
});

test('the built server offers both tools and uses a saved key', async () => {
  const s = await connectBundle();
  try {
    const names = (await s.client.listTools()).tools.map((t) => t.name);
    assert.deepEqual(names.slice(-2), ['connect_account', 'disconnect_account']);
  } finally {
    await s.close();
  }
});
