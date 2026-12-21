// Release-time adapters. Historical supervisors and policies are signed assets.
// Compile only their explicit prompt, catalog and condition hooks into the new
// installation. A missing or ambiguous hook aborts the build.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'acorn';
import { extraTool, protocolVersion, toolCatalog, toolMode } from './protocol.mjs';
import { CLAUDE_MAX_OUTPUT_TOKENS } from '../claude-output-limit.mjs';

const supervisors = ['v1', 'providers', 'providers-v2', 'providers-v3', 'vision', 'vision-providers',
  'slotski', 'slotski-v2', 'worlds', 'worlds-v2', 'antigravity', 'antigravity-v2', 'kimi', 'kimi-v2',
  'deepseek', 'grok', 'grok-connected', 'muse', 'prime-direct-v2'];
const moduleOptions = { ecmaVersion: 'latest', sourceType: 'module' };
const literals = JSON.stringify;
function adapt(source, file, replacements) {
  const edits = [];
  function visit(node, method) {
    if (!node?.type) return;
    if (node.type === 'MethodDefinition') method = node.key.name;
    for (const [key, match] of Object.entries(replacements)) {
      const edit = match(node, method);
      if (!edit) continue;
      if (edits.some(value => value.key === key)) throw new Error('Ambiguous v1.2 hook ' + file + ' ' + key);
      const [target, value] = edit;
      edits.push({ key, start: target.start, end: target.end, value });
      return;
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(item => visit(item, method));
      else if (child?.type) visit(child, method);
    }
  }
  visit(parse(source, moduleOptions));
  for (const key of Object.keys(replacements)) {
    if (!edits.some(edit => edit.key === key)) throw new Error('Missing v1.2 hook ' + file + ' ' + key);
  }
  for (const { start, end, value } of edits.sort((a, b) => b.start - a.start)) {
    source = source.slice(0, start) + value + source.slice(end);
  }
  parse(source, moduleOptions);
  return source;
}

function supervisor(source, folder, mode, names) {
  const variable = (name, value) => node => node.type === 'VariableDeclarator' && node.id.name === name && [node.init, value];
  const hooks = {
    prompt: (node, method) => method === 'launch' && node.type === 'VariableDeclarator' && node.id.name === 'prompt' &&
      [node.init, 'gamePrompt({ ...spec, tool_mode: ' + literals(mode) + ' })'],
    metadata: (node, method) => method === 'launch' && node.type === 'AssignmentExpression' && node.left.property?.name === 'integrity' &&
      [node, '(' + source.slice(node.start, node.end) + ', Object.assign(' + node.left.object.name + ', ' +
        literals({ protocol_version: protocolVersion, tool_mode: mode }) + '))']
  };
  if (folder !== 'prime-direct-v2') hooks.continuation = node => {
    if (node.type === 'VariableDeclarator' && node.id.name === 'continuation') return [node.init, '() => continuePrompt'];
    if (node.type === 'FunctionDeclaration' && ['benchmarkResumePrompt', 'claudeContinuationPrompt', 'grokContinuationPrompt', 'continuation'].includes(node.id.name))
      return [node.body, '{ return continuePrompt; }'];
  };
  if (folder === 'vision-providers') hooks.viewer = node =>
    node.type === 'Literal' && node.value?.startsWith?.('The only native tool is view_file,') &&
    [node, "'The only native tool is view_file for authenticated observation PNGs. Use the MCP tools described in the game prompt.'"];
  if (folder === 'v1') Object.assign(hooks, {
    base: node => node.type === 'FunctionDeclaration' && node.id.name === 'buildBenchmarkPrompt' &&
      [node.body, '{ return gamePrompt({ ...options, tool_mode: ' + literals(mode) + ' }); }'],
    turn: node => node.type === 'AssignmentExpression' && node.left.name === 'prompt' && node.right.type === 'TemplateLiteral' && [node.right, 'continuePrompt'],
    allowed: variable('allowed', names), enabled: variable('enabledTools', names),
    off: variable('off', literals(names)), on: variable('on', literals(names)),
    legacy: node => node.type === 'IfStatement' && node.consequent.expression?.callee?.object?.name === 'enabledTools' &&
      [node, "if (options.toolsEnabled) throw new Error('Legacy executor disabled in v1.2.');"]
  });
  return "import { gamePrompt, continuePrompt } from '../v1/protocol.mjs';\n" + adapt(source, folder, hooks);
}

function entry(folder, mode) {
  const vision = folder.startsWith('vision'), providers = folder === 'vision-providers';
  const slotski = folder.startsWith('slotski'), ice = folder.startsWith('worlds');
  const imports = ["import { serve } from '../v1/server.mjs';"];
  let verify;
  if (slotski || ice) {
    const prefix = ice ? 'Ice' : 'Slotski';
    imports.push("import { " + prefix + "BenchmarkRuntime as Runtime, expand" + prefix + "Sequence as expand } from '../../" +
      (ice ? 'ice-maze' : 'slotski') + "/v1/benchmark-runtime.mjs';",
    "import { verify" + prefix + "Integrity as verify } from './policy.mjs';");
  } else if (vision) {
    imports.push("import { VisionRuntime as Runtime } from '../vision/runtime.mjs';",
      "import { expandBenchmarkSequence as expand } from '../v1/runtime.mjs';",
      "import { VisionRenderer as Renderer } from './renderer.mjs';",
      "import { " + (providers ? 'verifyProviderVisionIntegrity' : 'verifyVisionIntegrity') + " as check } from './policy.mjs';");
    verify = 'const verify = async (...args) => (await check(...args)).configuration;';
  } else {
    imports.push("import { BenchmarkGameRuntime as Runtime, expandBenchmarkSequence as expand } from './runtime.mjs';",
      "import { verifyRunIntegrity, assertRunConfiguration } from './integrity.mjs';");
    verify = `async function verify(root, directory, metadata) {
  const manifest = await verifyRunIntegrity(root, directory, metadata.integrity);
  assertRunConfiguration(metadata, manifest);
  if (['ice-maze','slotski'].includes(manifest.configuration.world) || manifest.configuration.observation_mode === 'vision')
    throw new Error('Wrong projection endpoint.');
  return manifest.configuration;
}`;
  }
  if (providers) imports.push("import * as pages from '../antigravity/response-pages.mjs';");
  return [...imports, verify, 'await serve({ Runtime, verify, expand, ' + (vision ? 'Renderer, ' : '') +
    (providers ? 'pages, ' : '') + 'mode: ' + literals(mode) + ' });', ''].join('\n');
}

// Select the on-disk writes only. Never rewrite the provider's JSON transport.
function eventWriters(source, file, streams) {
  const hooks = Object.fromEntries(streams.map(stream => [stream, (node, method) => {
    if (file === 'v1/supervisor.mjs' && method !== 'runCodexTurn') return;
    if (node.type !== 'CallExpression' || node.callee.object?.name !== stream || node.callee.property.name !== 'write') return;
    const body = node.arguments[0];
    const json = body.type === 'TemplateLiteral' ? body.expressions[0] : body.left;
    if (json?.callee?.object?.name !== 'JSON' || json.callee.property.name !== 'stringify') return;
    const value = json.arguments[0];
    return [node, 'writeEvent(' + stream + ', ' + source.slice(value.start, value.end) + ')'];
  }]));
  const prefix = file.includes('/') ? '../' : './';
  return "import { writeEvent } from '" + prefix + "v1/event-log.mjs';\n" + adapt(source, file, hooks);
}

export function protocolAssets(root, mode) {
  toolMode({ tool_mode: mode });
  const names = literals(toolCatalog({ tool_mode: mode }).map(tool => tool.name));
  const read = file => readFileSync(path.join(root, 'benchmarking', file), 'utf8');
  const assets = {};
  const put = (file, value) => { assets['benchmarking/' + file] = value; };
  for (const file of ['protocol', 'server', 'projection', 'condition', 'boards', 'compact-storage', 'event-log']) put('v1/' + file + '.mjs', read('v1.2/' + file + '.mjs'));
  // Bind storage only in the new installation. Shared gameplay/physics,
  // signed old checkpoints, and the original journal writer stay untouched.
  const withStorage = (file, type, options = '{}') => read(file) +
    "\nimport { installCompactStorage } from '../../benchmarking/v1/compact-storage.mjs';\n" +
    'installCompactStorage(' + type + ', ' + options + ');\n';
  put('v1/runtime.mjs', withStorage('v2/runtime.mjs', 'BenchmarkGameRuntime', '{ colors: compactColorRows }'));
  put('vision/runtime.mjs', withStorage('vision/runtime.mjs', 'VisionRuntime', '{ vision: true }'));
  for (const [world, type] of [['ice-maze', 'IceBenchmarkRuntime'], ['slotski', 'SlotskiBenchmarkRuntime']]) {
    const file = world + '/v1/benchmark-runtime.mjs';
    assets[file] = withStorage('../' + file, type);
  }
  put('v1/checkpoint-json.mjs', "import { hydrateBoards } from './boards.mjs';\n" +
    adapt(read('v1/checkpoint-json.mjs'), 'checkpoint reader', {
      state: node => node.type === 'CallExpression' && node.callee.name === 'readJournal' &&
        [node, "readJournal(root, value.kind).then(data => value.kind === 'state' ? hydrateBoards(data) : data)"]
    }));
  const integrity = read('v1/integrity.mjs');
  put('v1/integrity.mjs', "import { freezeCondition, verifyCondition } from './condition.mjs';\n" +
    adapt(integrity, 'integrity', {
      create: node => node.type === 'FunctionDeclaration' && node.id.name === 'createRunIntegrity' &&
        [node.body, '{\n  configuration = await freezeCondition(projectRoot, runDirectory, configuration, ' + literals(mode) + ');' +
          integrity.slice(node.body.start + 1, node.body.end)],
      assert: node => node.type === 'FunctionDeclaration' && node.id.name === 'assertRunConfiguration' &&
        [node.body, `{
  for (const field of ['protocol_version', 'tool_mode']) {
    if (metadata[field] !== manifest.configuration[field]) throw new Error('Protocol or tool mode changed.');
  }` + integrity.slice(node.body.start + 1, node.body.end)],
      verify: node => node.type === 'ReturnStatement' && node.argument?.name === 'manifest' &&
        [node, 'verifyCondition(projectRoot, manifest.configuration, ' + literals(mode) + '); return manifest;']
    }));
  for (const folder of ['v1', 'vision', 'vision-providers', 'slotski', 'slotski-v2', 'worlds', 'worlds-v2'])
    put(folder + '/mcp-server.mjs', entry(folder, mode));
  for (const folder of supervisors) {
    const file = folder + '/supervisor.mjs';
    put(file, supervisor(read(file), folder, mode, names));
    if (['v1', 'vision', 'vision-providers', 'worlds', 'worlds-v2'].includes(folder)) continue;
    const policy = folder + '/' + (folder.startsWith('providers') ? 'claude-policy' :
      folder.startsWith('slotski') ? 'action-policy' : 'policy') + '.mjs';
    const source = read(policy);
    const hooks = {
      catalog: node => {
        if (node.type === 'ArrayExpression' && node.elements[0]?.value === 'maze_observe' && node.elements[1]?.value === 'maze_action') {
          if (!folder.startsWith('slotski')) return [node, names];
          return [node, '["maze_observe", "maze_action", ...(sequenceEnabled(sequences) ? ["maze_sequence"] : []), ...' +
            literals(extraTool[mode] ? [extraTool[mode]] : []) + ']'];
        }
      }
    };
    // All Claude runners, including Vision, build their restricted child
    // environment from one of these policies. Pin the default in new releases.
    if (folder.startsWith('providers')) hooks.outputLimit = node => {
      if (node.type !== 'FunctionDeclaration' || node.id.name !== 'claudeEnvironment') return;
      const result = node.body.body.find(item => item.type === 'ReturnStatement')?.argument;
      if (result?.type !== 'ObjectExpression') return;
      return [result, '{\n    CLAUDE_CODE_MAX_OUTPUT_TOKENS: ' + literals(String(CLAUDE_MAX_OUTPUT_TOKENS)) +
        ',' + source.slice(result.start + 1, result.end)];
    };
    if (folder.startsWith('antigravity')) hooks.instructions = node => {
      if (node.type !== 'ArrayExpression' || node.elements[0]?.value !== '---') return;
      const cut = node.elements.find(value => value.value?.startsWith?.('maze_observe:'));
      return [node, source.slice(node.start, cut.start) +
        '"Use the supplied game prompt and tool schemas. Native shell, JavaScript, file tools, web, skills, plugins, personal instructions and delegation are unavailable.", ""]'];
    };
    put(policy, adapt(source, policy, hooks));
  }
  // Use the project-pinned ESM renderer dependency even in an isolated CLI HOME.
  put('vision/renderer.mjs', adapt(read('vision/renderer.mjs'), 'vision renderer', {
    playwright: node => node.type === 'FunctionDeclaration' && node.id.name === 'playwright' &&
      [node.body, "{ return import('mazebench-playwright'); }"]
  }));
  put('prime-direct-v2/runner.mjs', adapt(read('prime-direct-v2/runner.mjs'), 'Prime', {
    unavailable: node => node.type === 'Literal' && node.value?.startsWith?.('Only maze_observe,') && [node, "'Tool unavailable.'"],
    compact: node => node.type === 'Literal' && node.value?.startsWith?.('Summarize this ongoing') &&
      [node, "'Summarize your observations, plans and inferences for continuation. Do not call tools.'"]
  }));
  const worlds = ['slotski', 'slotski-v2', 'worlds', 'worlds-v2', 'vision'];
  for (const file of ['v1/supervisor.mjs', 'codex-mcp-resources.mjs', ...worlds.map(name => name + '/codex-runner.mjs')]) {
    put(file, eventWriters(assets['benchmarking/' + file] ?? read(file), file, ['eventStream']));
  }
  for (const file of [
    ...[...worlds, 'providers', 'providers-v2', 'providers-v3'].map(name => name + '/claude-runner.mjs'),
    ...['deepseek', 'grok', 'grok-connected', 'muse', 'kimi', 'kimi-v2'].map(name => name + '/runner.mjs'),
    'grok-vision-resume-runner.mjs'
  ]) put(file, eventWriters(read(file), file, ['raw', 'feed']));
  return assets;
}
