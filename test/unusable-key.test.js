// A key that cannot work is refused here, with the way to fix it, and the
// server says who it is when it does call the service.
//
// On 2026-12-30 a customer's agent sent nineteen jobs with a key the service
// did not know, and the refusal told it nothing it could act on.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { API_KEY_PLACEHOLDERS, RftoolsApi, UNUSABLE_KEY, describeApiError, errorFromResponse } from '../src/api.ts';
import { handleStatus, runAndWait, submitJob } from '../src/simulation-tools.ts';
import { handleSolve } from '../src/solve.ts';
import { API_BASE_URL, errorResponse, jsonResponse, makeTestDeps, scriptedFetch } from './helpers.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const README = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

function everything() {
  return scriptedFetch([
    ['/v1/upload', () => jsonResponse({ uploadUrl: 'https://s3.test/bucket', key: 'uploads/a/f.s4p', fields: {} })],
    ['s3.test', () => new Response(null, { status: 204 })],
    ['results.test', () => jsonResponse({ summary: {} })],
    ['/v1/jobs', () => jsonResponse({ jobId: 'job-1', status: 'queued' })],
    ['/v1/jobs/job-1', () => jsonResponse({ jobId: 'job-1', status: 'completed', resultUrl: 'https://results.test/r.json' })],
  ]);
}

const UNUSABLE = [
  'rfc_your_key_here', 'rfc_live_xxx', 'rfc_…', 'rfc_...', 'rfc_<key>', 'rfc_',
  '${RFTOOLS_API_KEY}', 'YOUR_API_KEY', '"rfc_abc"', 'eyJ.a.b',
];

for (const apiKey of UNUSABLE) {
  test(`${apiKey} is refused before any request, with the way to fix it`, async () => {
    const fetchImpl = everything();
    const deps = makeTestDeps({ fetchImpl, apiKey });

    const ran = await runAndWait(deps, 'pdn_impedance', {}, { waitSeconds: 10 });
    const solved = await handleSolve(deps.api, {
      slug: 'microstrip-impedance', inputs: {}, solveFor: 'traceWidth', target: { output: 'impedance', value: 50 },
    });
    const status = await handleStatus(deps, 'job-1');

    for (const out of [ran, solved, status]) {
      assert.equal(out.isError, true);
      assert.equal(out.content[0].text, UNUSABLE_KEY);
    }
    assert.equal(fetchImpl.calls.length, 0);
    // The full value is not repeated; 'rfc_' alone is the prefix the text explains.
    if (apiKey !== 'rfc_') assert.ok(!UNUSABLE_KEY.includes(apiKey));
  });
}

test('a file is not read off the machine for a key that cannot work', async () => {
  const fetchImpl = everything();
  const deps = makeTestDeps({ fetchImpl, apiKey: 'rfc_your_key_here' });
  deps.readLocalFile = async () => assert.fail('the file was read');
  await assert.rejects(
    () => submitJob(deps, 'sparam_pipeline', {}, undefined, ['/tmp/dut.s2p']),
    (err) => err.kind === 'auth' && err.message === UNUSABLE_KEY,
  );
});

test('the refusal names the variable, the page, the restart and the free lane', () => {
  for (const part of [/RFTOOLS_API_KEY/, /rftools\.io\/dashboard\/\?newKey=1/, /no paid plan/, /restart/i, /free lane/]) {
    assert.match(UNUSABLE_KEY, part);
  }
});

test('every key the README shows is a known placeholder', () => {
  const shown = new Set(README.match(/\brfc_[A-Za-z0-9_-]+/g));
  assert.ok(shown.size > 0);
  for (const key of shown) assert.ok(API_KEY_PLACEHOLDERS.includes(key), key);
});

test('a blank key is no key, and a padded one is trimmed', async () => {
  assert.equal(new RftoolsApi({ apiKey: '  ' }).hasKey, false);
  const fetchImpl = everything();
  await makeTestDeps({ fetchImpl, apiKey: ' rfc_test\n' }).api.jobStatus('job-1');
  assert.equal(fetchImpl.calls[0].init.headers.Authorization, 'Bearer rfc_test');
});

test('a key the service refuses: its words, and that a running server keeps its key', async () => {
  const err = await errorFromResponse(errorResponse(401, 'This API key is not valid.'));
  const text = describeApiError(err);
  assert.match(text, /This API key is not valid\./);
  assert.match(text, /reads RFTOOLS_API_KEY once, when it starts/);
  assert.match(text, /restart/);
  assert.doesNotMatch(text, /allowance|quota/i);
});

test('calls to the API name this server and its version; other hosts are told nothing', async () => {
  for (const apiKey of ['rfc_test', '']) {
    const fetchImpl = everything();
    const { api } = makeTestDeps({ fetchImpl, apiKey });
    await api.submitJob('pdn_impedance', {});
    await api.jobStatus('job-1');
    if (apiKey) await api.uploadFile('f.s4p', 'x');
    await api.fetchResult('https://results.test/r.json');

    assert.ok(fetchImpl.apiCalls().length >= 2);
    for (const call of fetchImpl.apiCalls()) {
      assert.equal(call.init.headers['User-Agent'], `rftools-mcp/${version}`);
    }
    for (const call of fetchImpl.calls.filter((c) => !API_BASE_URL.includes(c.host))) {
      assert.equal(call.init.headers?.['User-Agent'], undefined);
    }
  }
});
