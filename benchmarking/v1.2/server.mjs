import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { CAPABILITY_POLICY_NAME, verifyCheckpoint } from '../v1/integrity.mjs';
import { safeReadFile } from '../v1/safe-files.mjs';
import { useExtraTool, verifyCondition } from './condition.mjs';
import { toolCatalog, protocolVersion } from './protocol.mjs';
import { gameCall, textResult } from './projection.mjs';

const failure = { ...textResult('Request unavailable.'), isError: true };
const sha = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

// Installed in a private release. The entry point supplies the original
// provider/world verifier and the appropriate authenticated runtime.
export async function serve({ Runtime, Renderer, verify, expand, mode, pages }) {
  const root = process.env.MAZEBENCH_PROJECT_ROOT;
  const directory = process.env.MAZEBENCH_RUN_DIRECTORY;
  if (!root || !directory || process.env.MAZEBENCH_CAPABILITY_POLICY !== CAPABILITY_POLICY_NAME ||
      process.env.MAZEBENCH_PYTHON_ENABLED === '1') throw new Error('Unexpected transport policy.');
  const metadata = JSON.parse(safeReadFile(directory, 'run.json'));
  const check = async () => {
    const configuration = await verify(root, directory, metadata);
    verifyCondition(root, configuration, mode);
    return { configuration, head: verifyCheckpoint(directory) };
  };
  const { configuration } = await check();
  const runtime = await Runtime.open(root, directory);
  const renderer = Renderer && new Renderer(root);
  const tools = toolCatalog(configuration);
  const activity = entry => appendFileSync(path.join(directory, 'tool-activity.jsonl'), JSON.stringify(entry) + '\n');
  const context = { root, directory, runtime, renderer, configuration, expand, activity };
  const paged = pages && configuration.provider === 'antigravity';
  if (paged) tools[0].inputSchema.properties.record = { type: 'string', pattern: '^response_pages/' };

  async function call(name, input) {
    try {
      const { head } = await check();
      if (head && head.summary.action_count !== runtime.internal.actionCount) throw new Error('Stale game session.');
    } catch (error) {
      writeFileSync(path.join(directory, 'integrity-violation.json'), JSON.stringify({ error: error.message }), { mode: 0o600 });
      throw error;
    }
    const schema = tools.find(tool => tool.name === name)?.inputSchema;
    if (!schema || !input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => !Object.hasOwn(schema.properties, key)) ||
        schema.required.some(key => !Object.hasOwn(input, key))) return failure;
    if (paged && name === 'maze_observe' && input.record !== undefined) {
      if (Object.keys(input).length !== 1) return failure;
      return pages.readResponsePage(directory, input.record);
    }
    const game = ['maze_observe', 'maze_action', 'maze_sequence'].includes(name);
    const entry = { id: randomUUID(), at: new Date().toISOString(), tool: name, status: 'running',
      action_count_before: runtime.internal.actionCount,
      ...(game ? input : name === 'maze_notes' ? { operation: input.operation } : {
        script_path: input.script_path, code_sha256: sha(input)
      }) };
    activity(entry);
    const finish = (status, extra = {}) => activity({ ...entry, status, completed_at: new Date().toISOString(),
      action_count_after: runtime.internal.actionCount, ...extra });
    try {
      let result;
      if (game) {
        result = await gameCall(context, name, input);
        finish('completed');
      } else {
        const value = await useExtraTool(name, input, context);
        finish('completed', typeof value === 'string' ? {} : { result: value, workspace_files: value.workspace_files });
        result = textResult(typeof value === 'string' ? value : JSON.stringify(value));
      }
      return paged ? pages.boundToolResult(directory, result) : result;
    } catch (error) {
      finish('failed', { error: error.message });
      return failure;
    }
  }
  async function handle({ id, method, params }) {
    if (id === undefined) return;
    const reply = result => send({ id, result });
    switch (method) {
      case 'initialize': return reply({ protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'mazebench', version: protocolVersion } });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools });
      case 'resources/list': return reply({ resources: [] });
      case 'resources/templates/list': return reply({ resourceTemplates: [] });
      case 'tools/call': return reply(await call(params?.name, params?.arguments ?? {}));
      default: send({ id, error: { code: -32601, message: 'Method unavailable.' } });
    }
  }
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const close = () => { lines.close(); process.stdin.destroy(); };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, close);
  try {
    for await (const line of lines) {
      let request;
      try { request = JSON.parse(line); await handle(request); }
      catch { if (request?.id !== undefined) send({ id: request.id, result: failure }); }
    }
  } finally { await renderer?.close(); }
}
