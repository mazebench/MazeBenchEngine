import childProcess from 'node:child_process';
import { appendFileSync, constants } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Claude Code clamps this to the selected model's supported maximum.
// https://code.claude.com/docs/en/env-vars#model-configuration
export const CLAUDE_MAX_OUTPUT_TOKENS = 128000;
const installed = Symbol.for('mazebench.claude-output-limit-v1');
const legacySpawn = Symbol.for('mazebench.claude-output-limit.legacy-spawn');
const value = String(CLAUDE_MAX_OUTPUT_TOKENS);

function recordLimit(directory, model, sessionId) {
  appendFileSync(path.join(directory, 'claude-runtime-settings.jsonl'), JSON.stringify({
    at: new Date().toISOString(), policy: 'claude-output-limit-v1', model, session_id: sessionId,
    environment: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: value },
    reason: 'Operator requested the maximum supported output limit.'
  }) + '\n', { mode: 0o600, flag: constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW });
}

// Pinned Vision, Ice Maze and Slotski loops call the imported runner directly.
// Their signed modules cannot be rewritten. Match only the restricted MazeBench
// Claude invocation and preserve its exact executable, argv and environment.
export function withClaudeOutputLimit(spawn) {
  return function (file, args, options) {
    if (!Array.isArray(args) || args[0] !== '--print' || !options?.env || options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS === value ||
        !args.includes('--restricted') || !args.includes('--strict-mcp-config')) return spawn(...arguments);
    const option = name => {
      const index = args.indexOf(name);
      return index === -1 ? undefined : args[index + 1];
    };
    let server;
    try { server = JSON.parse(option('--mcp-config')).mcpServers?.mazebench; }
    catch { return spawn(...arguments); }
    const directory = server?.env?.MAZEBENCH_RUN_DIRECTORY;
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || server.command !== process.execPath ||
        server.env.MAZEBENCH_CAPABILITY_POLICY !== 'os-isolated-v4' ||
        options.cwd !== path.join(directory, 'agent-cwd') || !option('--model')) return spawn(...arguments);
    recordLimit(directory, option('--model'), option('--resume') || option('--session-id') || null);
    return spawn(file, args, { ...options, env: { ...options.env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: value } });
  };
}

function installLegacySupport() {
  // Release owners share a Node process and can load this module from several
  // installations. Update already-imported spawn bindings just once.
  if (childProcess.spawn[legacySpawn]) return;
  const spawn = withClaudeOutputLimit(childProcess.spawn);
  Object.defineProperty(spawn, legacySpawn, { value: true });
  childProcess.spawn = spawn;
  syncBuiltinESMExports();
}

// Apply an operator-requested process setting without modifying a run's
// immutable provider, conversation, checkpoint, model, or tool configuration.
export function installClaudeOutputLimit(owner) {
  if (owner[installed] || typeof owner.runClaudeTurn !== 'function') return;
  installLegacySupport();
  const run = owner.runClaudeTurn;
  owner.runClaudeTurn = async function (options) {
    if (options.metadata?.provider !== 'claude-code') return run.call(this, options);
    let environment = options.environment;
    if (!environment) {
      const policy = Object.keys(options.frozen.provider_runtime || {}).find(file =>
        /^benchmarking\/providers(?:-v\d+)?\/claude-policy\.mjs$/.test(file));
      if (!policy) throw new Error('Missing pinned Claude environment policy.');
      const { claudeEnvironment } = await import(pathToFileURL(path.join(options.projectRoot, policy)).href);
      environment = claudeEnvironment();
    }
    recordLimit(options.directory, options.metadata.model, options.metadata.claude_session_id);
    return run.call(this, { ...options,
      environment: { ...environment, CLAUDE_CODE_MAX_OUTPUT_TOKENS: value } });
  };
  Object.defineProperty(owner, installed, { value: true });
}
