import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, readdir, stat, copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { projection } from '../benchmarking/v1.2/projection.mjs';
import { writeEvent } from '../benchmarking/v1.2/event-log.mjs';
import { PlaybackReplay } from '../benchmarking/playback-replay.mjs';
import { buildRuntimeRelease } from '../benchmarking/runtime-release-store.mjs';
import { previewBenchmarkPrompt } from '../benchmarking/prompt-preview.mjs';
import { modeLabels, gamePrompt, toolCatalog, extraTool } from '../benchmarking/v1.2/protocol.mjs';
import { inspectCodeSandbox } from '../benchmarking/code-v2/sandbox.mjs';
import { readCheckpointJson } from '../benchmarking/v1/checkpoint-json.mjs';
import { runCardValues } from '../benchmarking/ui/run-library.mjs';

const root = path.resolve(import.meta.dirname, '..');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const games = ['maze_observe', 'maze_action', 'maze_sequence'];
const spec = (mode, world = 'main-world', observation_mode = 'ascii') => ({
  protocol_version: 'v1.2', provider: 'codex', world, observation_mode, tool_mode: mode
});
const imageAvailable = existsSync(process.env.MAZEBENCH_CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');

test('v1.2 prompt, launcher labels and schemas agree for every tool mode', async () => {
  for (const mode of Object.keys(modeLabels)) {
    for (const view of ['ascii', 'vision']) {
      const input = spec(mode, 'main-world', view);
      const preview = await previewBenchmarkPrompt(root, input);
      assert.equal(preview.prompt, gamePrompt(input));
      assert.equal(runCardValues(input).tools, modeLabels[mode]);
      assert.doesNotMatch(preview.prompt, /HxI|action budget|record|index|novel|blocked|remaining|recent_actions/i);
      assert.match(preview.prompt, /room, gems_collected .* dead/);
      const tools = toolCatalog(input);
      assert.deepEqual(tools.map(tool => tool.name), [...games, ...[extraTool[mode]].filter(Boolean)]);
      assert.deepEqual(Object.keys(tools[0].inputSchema.properties), ['step', 'frame', 'submission']);
    }
  }
  assert.throws(() => toolCatalog({ coding_mode: 'invalid' }));
});

async function release(t, mode) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'maze-v12-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const registryPath = path.join(temp, 'versions.mjs');
  await copyFile(path.join(root, 'benchmarking/version-registry.mjs'), registryPath);
  const { root: project } = await buildRuntimeRelease(root, { installRoot: temp, registryPath, mode });
  const load = file => import(path.join(project, file));
  const expected = [...games, ...[extraTool[mode]].filter(Boolean)];
  for (const folder of ['providers', 'providers-v2', 'providers-v3', 'antigravity', 'antigravity-v2',
    'kimi', 'kimi-v2', 'grok', 'grok-connected', 'muse', 'deepseek', 'prime-direct-v2']) {
    const policy = await load('benchmarking/' + folder + (folder.startsWith('providers') ? '/claude-policy.mjs' : '/policy.mjs'));
    if (folder.startsWith('providers')) assert.equal(policy.claudeEnvironment().CLAUDE_CODE_MAX_OUTPUT_TOKENS, '128000', folder);
    const names = policy.TOOLS ?? (policy.mazeTools ?? policy.toolNames ?? policy.mazeToolNames)(false);
    assert.deepEqual(names, expected, folder);
  }
  const supervisor = await load('benchmarking/v1/supervisor.mjs');
  assert.deepEqual(supervisor.buildBenchmarkPrompt('Historical instructions', {}), gamePrompt(spec(mode)));
  const resumed = supervisor.benchmarkResumePrompt({ start_room: 'AxP' }, { action_count: 45213, gems_collected: 29 });
  assert.doesNotMatch(resumed, /AxP|45213|29|record|history|status|action_count/);
  return { temp, project, load };
}

// Exercise the real signed checkpoints and provider verification without
// starting an agent, loading any account credentials or making API requests.
async function fixture(install, mode, world = 'main-world', vision = false) {
  const { project, load, temp } = install;
  const folder = vision ? 'vision' : world === 'slotski' ? 'slotski-v2' : world === 'ice-maze' ? 'worlds-v2' : 'v1';
  const directory = await mkdtemp(path.join(temp, folder));
  const { createRunIntegrity } = await load('benchmarking/v1/integrity.mjs');
  const { writeDirectToolModelCatalog } = await load('benchmarking/v1/supervisor.mjs');
  const input = { ...spec(mode, world, vision ? 'vision' : 'ascii'), sequence_enabled: world !== 'slotski' };
  const sourcePath = path.join(temp, 'models.json'), model = 'local-fixture';
  await writeFile(sourcePath, JSON.stringify({ models: [{ slug: model }] }));
  const codex_policy = { codex_executable: process.execPath, codex_sha256: digest(await readFile(process.execPath)),
    model_catalog: await writeDirectToolModelCatalog(directory, model, { sourcePath }) };
  const prompt = gamePrompt(input);
  await writeFile(path.join(directory, 'prompt.md'), prompt);
  const config = { ...input, model, codex_policy, storage_format: 'incremental-v1', tools_enabled: false,
    action_limit: 300, effective_prompt_sha256: digest(prompt) };
  let Runtime;
  if (vision) {
    ({ VisionRuntime: Runtime } = await load('benchmarking/vision/runtime.mjs'));
    config.vision_runtime = await (await load('benchmarking/vision/policy.mjs')).visionRuntimeHashes(project);
  } else if (folder !== 'v1') {
    const modules = await load(world + '/v1/benchmark-runtime.mjs');
    Runtime = modules.SlotskiBenchmarkRuntime || modules.IceBenchmarkRuntime;
    config.world_runtime = await (await load('benchmarking/' + folder + '/policy.mjs')).worldRuntimeHashes(project);
  } else ({ BenchmarkGameRuntime: Runtime } = await load('benchmarking/v1/runtime.mjs'));
  await mkdir(path.join(directory, 'sandbox-state'), { recursive: true });
  const integrity = await createRunIntegrity(project, directory, config);
  await writeFile(path.join(directory, 'run.json'), JSON.stringify({ ...config, integrity, capability_policy: codex_policy }));
  const game = await Runtime.create(project, directory, { incremental: true, actionLimit: 300 });
  const client = async requests => {
    const child = spawn(process.execPath, [path.join(project, 'benchmarking', folder, 'mcp-server.mjs')], {
      env: { PATH: process.env.PATH, MAZEBENCH_RUN_DIRECTORY: directory, MAZEBENCH_PROJECT_ROOT: project,
        MAZEBENCH_CAPABILITY_POLICY: 'os-isolated-v4', MAZEBENCH_PYTHON_ENABLED: '0',
        MAZEBENCH_PLAYWRIGHT_MODULE: path.join(root, 'node_modules/mazebench-playwright/index.mjs'),
        ...(process.env.MAZEBENCH_CHROME_BIN ? { MAZEBENCH_CHROME_BIN: process.env.MAZEBENCH_CHROME_BIN } : {}) },
      timeout: 60000
    });
    const received = [];
    let errors = '';
    child.stderr.on('data', bytes => { errors += bytes; });
    readline.createInterface({ input: child.stdout }).on('line', line => received.push(JSON.parse(line).result));
    for (const [id, [name, args = {}]] of requests.entries()) child.stdin.write(JSON.stringify({
      id, jsonrpc: '2.0', method: name === 'list' ? 'tools/list' : 'tools/call', params: { name, arguments: args }
    }) + '\n');
    child.stdin.end();
    const code = await new Promise((resolve, reject) => { child.on('close', resolve); child.on('error', reject); });
    assert.equal(code, 0, errors);
    assert.equal(received.length, requests.length, errors);
    return received;
  };
  return { client, directory, game };
}

const observe = args => ['maze_observe', args];
const action = action => ['maze_action', { action }];
const sequence = sequence => ['maze_sequence', { sequence }];
const rejected = { content: [{ type: 'text', text: 'Request unavailable.' }], isError: true };
const text = text => ({ content: [{ type: 'text', text }] });
const initialStatus = { type: 'text', text: '{"room":"HxI","gems_collected":"0/100","dead":false}' };

test('only the room, global gem count and current death flag accompany a live Main World board', async () => {
  for (const mode of Object.keys(modeLabels)) for (const view of ['ascii', 'vision']) {
    const image = Buffer.from('fixture');
    const configuration = spec(mode, 'main-world', view);
    const current = { room: 'AxP', gems_collected: 34, gems_total: 100, level: 'P.G', game_status: 'dead',
      player: { x: 9, y: 2, z: 12 }, gems_remaining_in_room: 1, recent_actions: [{ blocked: true }], novel_state: true };
    const runtime = { internal: { actions: [{ died: true }] }, renderObservation: async () => current,
      readRecord: async () => ({ frame: {} }) };
    const renderer = view === 'vision' ? { render: async () => image } : null;
    const board = renderer ? { type: 'image', mimeType: 'image/png', data: image.toString('base64') }
      : { type: 'text', text: 'P.G' };
    const live = () => projection({ runtime, renderer, configuration, activity() {} });
    const dead = { type: 'text', text: '{"room":"AxP","gems_collected":"34/100","dead":true}' };
    assert.deepEqual(await live(), { content: [dead, board] });
    current.game_status = 'action-limit';
    assert.deepEqual(await live(), { content: [dead, board] });
    // After undo, the most recent step is alive and previous deaths stay private.
    current.game_status = 'playing';
    runtime.internal.actions.push({ died: false });
    current.room = 'BxP';
    assert.deepEqual(await live(), { content: [
      { type: 'text', text: '{"room":"BxP","gems_collected":"34/100","dead":false}' }, board
    ] });
  }
});

test('v1.2 actual MCP projects ASCII and permits only relative frames of the latest submission after restart', async t => {
  const install = await release(t, 'notes');
  const { client, directory, game } = await fixture(install, 'notes');
  const initial = (await game.renderObservation()).level;
  const [catalog, board, result, first, last, ...denied] = await client([
    ['list'], observe(), sequence('LLRU'), observe({ step: 1, frame: 0 }), observe({ step: 4 }),
    observe({ step: 5 }), observe({ frame: 0 }), observe({ step: 0 }), observe({ step: '1' }),
    ...['history.jsonl', 'current_state.json', 'moves.txt', 'move_history/move_1/frame_0000.txt'].map(record => observe({ record })),
    ['python_exec'], ['code_exec'], ['maze_notes', { operation: 'read', path: '../game-state.json' }]
  ]);
  assert.deepEqual(catalog.tools.map(tool => tool.name), [...games, 'maze_notes']);
  assert.deepEqual(board, { content: [initialStatus, { type: 'text', text: initial }] });
  assert.deepEqual(first, text(initial));
  const final = (await readCheckpointJson(directory, 'display.json')).level;
  assert.deepEqual(last, text(final));
  assert.deepEqual(result, { content: [initialStatus, { type: 'text', text: final }] });
  for (const reply of denied) assert.deepEqual(reply, rejected);
  assert.deepEqual(await client([observe({ submission: true }), observe({ submission: true, step: 1 })]), [text('LLRU'), rejected]);
  const [replay, save, changed, old, before] = await client([observe({ step: 1, frame: 0 }),
    ['maze_notes', { operation: 'append', text: 'remember' }], action('up'), observe({ step: 2 }), observe({ step: 1, frame: 0 })]);
  assert.deepEqual(replay, first);
  assert.deepEqual(save, text('Saved.'));
  assert.deepEqual(before, last);
  assert.deepEqual(old, rejected);
  assert.deepEqual(changed, { content: [initialStatus, { type: 'text', text: (await readCheckpointJson(directory, 'display.json')).level }] });
  assert.deepEqual(await client([observe({ step: 4 }), ['maze_notes', { operation: 'read' }]]), [rejected, text('remember')]);
  assert.deepEqual(await client([observe({ submission: true })]), [text('up')]);
  const state = await readCheckpointJson(directory, 'game-state.json');
  assert.equal(state.actions.length, 5);
  assert.equal(state.submissionStart, 4);
  assert.equal(typeof state.actions.at(-1).blocked, 'boolean');
});

test('v1.2 No Tools also covers Ice Maze, single-action Slotski and rendered vision', async t => {
  const install = await release(t, 'off');
  for (const world of ['ice-maze', 'slotski']) await t.test(world, async () => {
    const { client, directory, game } = await fixture(install, 'off', world);
    const [catalog, board, moved, first, seq, notes] = await client([['list'], observe(), action(world === 'slotski' ? 'AU' : 'up'),
      observe({ step: 1, frame: 0 }), sequence('UD'), ['maze_notes', { operation: 'read' }]]);
    assert.deepEqual(board, text((await game.renderObservation()).level));
    assert.deepEqual(first, board);
    assert.ok(!moved.isError);
    assert.deepEqual(notes, rejected);
    assert.deepEqual(catalog.tools.map(tool => tool.name), world === 'slotski' ? games.slice(0, 2) : games);
    assert.equal(Boolean(seq.isError), world === 'slotski');
    const reopened = await game.constructor.open(install.project, directory);
    const display = await readCheckpointJson(directory, 'display.json');
    assert.deepEqual(await reopened.compactDisplay(reopened.internal.actionCount), display);
    assert.ok(!existsSync(path.join(directory, 'display-history/move_1.json')));
  });
  await t.test('Live PNGs include exactly three status fields and replay PNGs carry no status', { skip: !imageAvailable }, async () => {
    const { client } = await fixture(install, 'off', 'main-world', true);
    const results = await client([observe(), sequence('RL'), observe({ step: 2, frame: 0 }), action('up'),
      observe({ step: 2 }), observe({ record: 'current_state.json' })]);
    for (const [i, result] of results.slice(0, 4).entries()) {
      assert.deepEqual(Object.keys(result), ['content']);
      assert.deepEqual(result.content.slice(0, -1), i === 2 ? [] : [initialStatus]);
      const block = result.content.at(-1);
      assert.deepEqual(Object.keys(block).sort(), ['data', 'mimeType', 'type']);
      assert.equal(block.type, 'image');
      assert.equal(block.mimeType, 'image/png');
      const png = Buffer.from(block.data, 'base64');
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1024, 1024]);
    }
    assert.deepEqual(results.slice(4), [rejected, rejected]);
  });
});

for (const mode of ['python', 'any']) test('v1.2 ' + modeLabels[mode] + ' executes only its isolated tool', async t => {
  if (mode === 'python' && process.platform !== 'darwin') return t.skip('Seatbelt requires macOS');
  if (mode === 'any' && !(await inspectCodeSandbox()).available) return t.skip('Docker toolchain unavailable');
  const install = await release(t, mode);
  const { client } = await fixture(install, mode);
  const [list, ran, other, notes] = await client([['list'], mode === 'any'
    ? ['code_exec', { command: 'node -p "6*7"' }] : ['python_exec', { script_path: 'test.py', code: 'print(6*7)' }],
    [mode === 'any' ? 'python_exec' : 'code_exec'], ['maze_notes', { operation: 'read' }]]);
  assert.deepEqual(list.tools.map(tool => tool.name), [...games, extraTool[mode]]);
  assert.equal(JSON.parse(ran.content[0].text).stdout.trim(), '42');
  assert.deepEqual(other, rejected);
  assert.deepEqual(notes, rejected);
});

async function runBytes(directory) {
  let bytes = 0;
  for (const file of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (file.isFile()) bytes += (await stat(path.join(file.parentPath, file.name))).size;
  }
  return bytes;
}

test('compact checkpoints reproduce the original moves, frames and replay across restarts', async t => {
  const install = await release(t, 'off');
  for (const vision of [false, true]) await t.test(vision ? 'Vision' : 'ASCII', async t => {
    const { game, directory } = await fixture(install, 'off', 'main-world', vision);
    const baseline = directory + '-original';
    await cp(directory, baseline, { recursive: true });
    const Original = vision ? (await import('../benchmarking/vision/runtime.mjs')).VisionRuntime
      : (await install.load('benchmarking/v2/runtime.mjs')).BenchmarkGameRuntime;
    const reference = await Original.open(install.project, baseline);
    const initial = await runBytes(directory);
    let current = game;
    const commands = ['left', 'left', 'up', 'right', 'camera right', 'camera up', 'down', 'undo',
      'right', 'camera left', 'camera down', 'reset', 'room HxI', 'left', 'up', 'room HxI'];
    for (let i = 0; i < 160; i++) {
      if (i === 39 || i === 128) current = await game.constructor.open(install.project, directory);
      const command = i === 128 ? 'undo' : commands[i % commands.length];
      await reference.apply(command);
      await current.apply(command);
      assert.equal(current.internal.stateHashes.at(-1), reference.internal.stateHashes.at(-1), 'move ' + (i + 1));
    }
    const original = (await runBytes(baseline)) - initial, compact = (await runBytes(directory)) - initial;
    t.diagnostic('160 actions, file growth in bytes, original ' + original + ', compact ' + compact);
    assert.ok(compact < original * 0.2);
    assert.ok(!existsSync(path.join(directory, 'records/move_history/move_1')));
    assert.ok(!existsSync(path.join(directory, 'display-history/move_1.json')));
    assert.ok(!existsSync(path.join(directory, 'vision-source/move_1')));
    current = await game.constructor.open(install.project, directory);
    for (const key of ['state', 'roomEntryState', 'roomEntryStates', 'positions', 'noveltyHashes', 'history']) {
      assert.equal(digest(JSON.stringify(current.internal[key])), digest(JSON.stringify(reference.internal[key])), key);
    }
    for (const move of [1, 2, 5, 12, 13, 15, 40, 128, 129, 160]) {
      const record = 'move_history/move_' + move + '/index.json';
      const expected = JSON.parse((await reference.readRecord(record)).content);
      assert.deepEqual(JSON.parse((await current.readRecord(record)).content), expected);
      for (const item of expected.frames) {
        const before = await reference.readRecord(item.record);
        const after = await current.readRecord(item.record);
        assert.equal(digest(JSON.stringify(after)), digest(JSON.stringify(before)), item.record);
      }
      const display = await readCheckpointJson(baseline, 'display-history/move_' + move + '.json');
      assert.deepEqual(await current.compactDisplay(move), display);
    }
    const player = new PlaybackReplay(install.project);
    t.after(() => player.close());
    const playback = await player.movie(directory);
    assert.equal(playback.action_count, 160);
    if (!vision) assert.equal((await player.chunk(directory, { window: 128 })).action_count, 160);
    // A non-advancing operator save must keep the compact undo stack readable.
    await current.persist();
    current = await game.constructor.open(install.project, directory);
    await current.apply('undo');
    await reference.apply('undo');
    assert.equal(current.internal.stateHashes.at(-1), reference.internal.stateHashes.at(-1));
    const { generation } = JSON.parse(await readFile(path.join(directory, 'checkpoint.json'), 'utf8'));
    const log = path.join(directory, 'journal', generation, 'entries.jsonl');
    const contents = await readFile(log, 'utf8');
    assert.match(contents, /"frameLog"/);
    await writeFile(log, contents.replace('"frameLog"', '"frameL0g"'));
    await assert.rejects(game.constructor.open(install.project, directory), /verification|integrity|checkpoint/i);
  });
});

test('v1.2 logs keep usage, tool inputs and errors without duplicating game projections', () => {
  const stream = { write: line => JSON.parse(line) };
  const data = 'z'.repeat(200000);
  const result = { content: [{ type: 'image', data, mimeType: 'image/png' }] };
  const item = { type: 'mcp_tool_call', server: 'mazebench', tool: 'maze_sequence',
    arguments: { sequence: 'RLL' }, status: 'completed', result };
  const event = { type: 'item.completed', item, usage: { input_tokens: 123 } };
  const saved = writeEvent(stream, event);
  assert.deepEqual(saved, { ...event, item: { ...item, result: { projection: {
    bytes: Buffer.byteLength(JSON.stringify(result)), sha256: digest(JSON.stringify(result)) } } } });
  assert.equal(event.item.result.content[0].data, data);
  for (const change of [{ status: 'failed' }, { server: 'other' }, { tool: 'maze_notes' }, { tool: 'python_exec' }]) {
    const other = { ...event, item: { ...item, ...change } };
    assert.deepEqual(writeEvent(stream, other), other);
  }
  const request = { type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'mcp__mazebench__maze_observe', id: 'one' }
  ] } };
  const response = { type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'one', content: result.content }
  ] }, tool_use_result: result };
  writeEvent(stream, request);
  assert.deepEqual(writeEvent({ ...stream }, response), response);
  assert.ok(JSON.stringify(writeEvent(stream, response)).length < 500);
  assert.equal(response.message.content[0].content[0].data, data);
});
