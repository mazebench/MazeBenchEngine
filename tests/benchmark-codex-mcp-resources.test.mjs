import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as pinned from '../benchmarking/v1/supervisor.mjs';
import { buildResourceCodexArguments, installCodexMcpResources } from '../benchmarking/codex-mcp-resources.mjs';

const projectRoot = path.resolve(import.meta.dirname, '..');
const catalogPath = directory => path.join(directory, 'sandbox-state', 'direct-model-catalog.json');

test('long journal launches change only the Node heap and MCP startup deadline', () => {
  const runDirectory = path.join(os.tmpdir(), 'run with spaces');
  for (const toolsEnabled of [false, true]) for (const serviceTier of [null, 'fast']) {
    for (const resumeThreadId of [null, 'same-thread']) {
      const options = { projectRoot, runDirectory, modelCatalogPath: catalogPath(runDirectory),
        agentDirectory: path.join(runDirectory, 'agent-cwd'), toolsEnabled, serviceTier, resumeThreadId,
        disabledFeatures: ['shell_tool'], enabledFeatures: [], model: 'gpt-6.3-astra', effort: 'max',
        prompt: 'mcp_servers.mazebench.startup_timeout_sec=20' };
      const original = pinned.buildCodexArguments(options);
      const expected = [...original];
      expected[original.findIndex(arg => arg.startsWith('mcp_servers.mazebench.args='))] =
        'mcp_servers.mazebench.args=' + JSON.stringify(['--max-old-space-size=8192', path.join(projectRoot, 'benchmarking/v1/mcp-server.mjs')]);
      expected[original.indexOf('mcp_servers.mazebench.startup_timeout_sec=20')] = 'mcp_servers.mazebench.startup_timeout_sec=300';
      assert.deepEqual(buildResourceCodexArguments(options), expected);
      assert.throws(() => buildResourceCodexArguments({ ...options, modelCatalogPath: '/wrong' }), /model catalog/);
    }
  }
});

test('lazy pinned owner uses the same verified executable, thread and tool boundary', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'maze-mcp-resources-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = path.join(directory, 'fake-codex');
  const original = pinned.BenchmarkSupervisor.prototype.runCodexTurn;
  const runtime = { projectRoot, runCodexTurn: original };
  const catalog = { projectRoot, async codexRuntime(bin) {
    assert.equal(bin, executable);
    return runtime;
  } };
  installCodexMcpResources(catalog, pinned);
  const getRuntime = catalog.codexRuntime;
  installCodexMcpResources(catalog, pinned);
  assert.equal(catalog.codexRuntime, getRuntime);
  assert.equal(await catalog.codexRuntime(executable), runtime);
  assert.notEqual(runtime.runCodexTurn, original);
  const metadata = { model: 'gpt-6.3-astra', effort: 'max', tools_enabled: false, service_tier: 'fast' };
  const control = {};
  const opts = { directory, agentDirectory: directory, metadata, prompt: 'resume', resumeThreadId: 'same-thread', control };
  runtime.verifyRunCapabilityBoundary = async () => { throw new Error('invalid checkpoint'); };
  await assert.rejects(() => runtime.runCodexTurn(opts), /invalid checkpoint/);
  runtime.verifyRunCapabilityBoundary = async (record, dir) => {
    assert.equal(record, metadata);
    assert.equal(dir, directory);
    return { modelCatalog: { path: catalogPath(directory) }, capabilityPolicy: { codex_executable: executable } };
  };
  const simulate = async (thread, tool) => {
    await writeFile(executable, `#!${process.execPath}
      require("node:fs").writeFileSync("args.json", JSON.stringify(process.argv.slice(2)));
      console.log(JSON.stringify({ type:"thread.started", thread_id:${JSON.stringify(thread)} }));
      console.log(JSON.stringify({ type:"item.completed", item:{ type:"mcp_tool_call", server:"mazebench", tool:${JSON.stringify(tool)} } }));
    `, { mode: 0o700 });
    return runtime.runCodexTurn(opts);
  };
  const turn = await simulate('same-thread', 'maze_observe');
  assert.equal(turn.code, 0);
  assert.equal(turn.threadId, 'same-thread');
  assert.equal(turn.boundaryError, null);
  assert.equal(control.child, null);
  const args = JSON.parse(await readFile(path.join(directory, 'args.json')));
  assert.deepEqual(args.slice(0, 3), ['exec', 'resume', 'same-thread']);
  assert.ok(args.includes('mcp_servers.mazebench.startup_timeout_sec=300'));
  assert.match((await simulate('same-thread', 'python_exec')).boundaryError, /boundary violation/);
  assert.match((await simulate('different-thread', 'maze_action')).boundaryError, /identity changed/);
});
