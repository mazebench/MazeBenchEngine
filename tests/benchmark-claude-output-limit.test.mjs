import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installClaudeOutputLimit, withClaudeOutputLimit } from '../benchmarking/claude-output-limit.mjs';
import { claudeTools } from '../benchmarking/providers/claude-policy.mjs';
import { runClaudeTurn } from '../benchmarking/vision/claude-runner.mjs';
import { buildVisionClaudeArguments } from '../benchmarking/vision/policy.mjs';
import { buildIceClaudeArguments } from '../benchmarking/worlds-v2/policy.mjs';
import { buildSlotskiClaudeArguments } from '../benchmarking/slotski-v2/policy.mjs';
import { buildCodeClaudeArguments } from '../benchmarking/code-v2/policy.mjs';

const model = 'claude-opus-5-6', session = '9e0d401c-3460-4544-893f-ce79921e0476';
const spec = { projectRoot: process.cwd(), model, effort: 'max', toolsEnabled: false, prompt: 'Fixture' };
const limit = { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128000' };

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'claude-limit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cwd = path.join(directory, 'agent-cwd');
  await mkdir(cwd);
  const log = async () => (await readFile(path.join(directory, 'claude-runtime-settings.jsonl'), 'utf8'))
    .trim().split('\n').map(JSON.parse);
  return { directory, cwd, log };
}

test('pinned Claude launches and resumes retain the restricted environment and request 128K', async t => {
  const { directory, cwd, log } = await fixture(t);
  const options = Object.freeze({ cwd, env: Object.freeze({ LANG: 'en_US.UTF-8' }) });
  const spawn = withClaudeOutputLimit((...args) => args);
  for (const build of [buildVisionClaudeArguments, buildIceClaudeArguments, buildSlotskiClaudeArguments, buildCodeClaudeArguments]) {
    for (const identity of [{ sessionId: session }, { resumeSessionId: session }]) {
      const args = build({ ...spec, runDirectory: directory, ...identity });
      const expected = { cwd, env: { ...options.env, ...limit } };
      assert.deepEqual(spawn('claude', args, options), ['claude', args, expected]);
      assert.equal(spawn('claude', args, expected)[2], expected);
    }
  }
  const rows = await log();
  assert.equal(rows.length, 8);
  for (const row of rows) {
    assert.equal(row.session_id, session);
    assert.deepEqual(row.environment, limit);
  }
});

test('unrelated commands, malformed configs and other working directories pass through unchanged', async t => {
  const { directory, cwd } = await fixture(t);
  const args = buildVisionClaudeArguments({ ...spec, runDirectory: directory });
  const options = { cwd, env: {} };
  const spawn = withClaudeOutputLimit((...args) => args);
  const bad = args.with(args.indexOf('--mcp-config') + 1, '{');
  for (const invocation of [['node', options], ['claude', ['--print'], options], ['claude', bad, options],
    ['claude', args, { ...options, cwd: directory }], ['claude', args.filter(arg => arg !== '--restricted'), options]]) {
    assert.deepEqual(spawn(...invocation), invocation);
  }
});

test('a pinned Vision runner imported before installation receives 128K even when it bypasses the owner', async t => {
  const { directory, cwd, log } = await fixture(t);
  const binary = path.join(directory, 'fixture.mjs');
  const events = [
    { type: 'system', subtype: 'init', session_id: session, model, permissionMode: 'dontAsk',
      tools: claudeTools(false), mcp_servers: [{ name: 'mazebench', status: 'connected' }] },
    { type: 'result', subtype: 'success', is_error: false, session_id: session, result: 'fixture', modelUsage: { [model]: {} } }
  ];
  await writeFile(binary, `#!${process.execPath}
import { writeFileSync } from 'node:fs';
writeFileSync('received', String(process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS));
for (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event));
`, { mode: 0o700 });
  const owner = { runClaudeTurn };
  installClaudeOutputLimit(owner);
  installClaudeOutputLimit({ runClaudeTurn });
  const options = { projectRoot: process.cwd(), directory, prompt: 'Fixture', onSession: async () => {},
    metadata: { model, provider: 'claude-code', effort: 'max', tools_enabled: false, claude_session_id: session },
    frozen: { claude_executable: binary, provider_runtime: { 'benchmarking/providers/claude-policy.mjs': 'fixture' } } };
  for (const run of [runClaudeTurn, owner.runClaudeTurn]) {
    const result = await run({ ...options, control: {} });
    assert.equal(result.boundaryError, null);
    assert.equal(result.code, 0);
    assert.equal(await readFile(path.join(cwd, 'received'), 'utf8'), '128000');
  }
  assert.equal((await log()).length, 2);
});
