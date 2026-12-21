import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { safeDirectory, safeReadFile, writeWorkspaceScript } from '../v1/safe-files.mjs';
import { preflightPythonSandbox, runSandboxedPython, normalizePythonScriptPath, workspaceInventory } from '../v1/python-sandbox.mjs';
import { inspectCodeSandbox, preflightCodeSandbox, runSandboxedCode } from '../code-v2/sandbox.mjs';
import { protocolVersion, toolMode, extraTool } from './protocol.mjs';

function pythonOptions(projectRoot, runDirectory) {
  runDirectory = realpathSync(runDirectory);
  return { projectRoot, runDirectory, workspace: safeDirectory(runDirectory, 'workspace', { create: true }),
    stateDirectory: safeDirectory(runDirectory, 'sandbox-state', { create: true }) };
}

const sandboxHash = root => createHash('sha256').update(safeReadFile(root, 'benchmarking/code-v2/sandbox.mjs', null)).digest('hex');

// The provider profiles use game-only transport. Only this pinned condition can
// grant one additional capability. Never infer a grant from mutable run.json.
export async function freezeCondition(root, directory, configuration, mode) {
  if (configuration.tools_enabled) throw new Error('Legacy executor must be disabled.');
  const condition = { protocol_version: protocolVersion, tool_mode: toolMode({ tool_mode: mode }) };
  if (mode === 'python') condition.preflight = preflightPythonSandbox(pythonOptions(root, directory));
  if (mode === 'any') {
    const sandbox = await inspectCodeSandbox();
    if (!sandbox.available) throw new Error(sandbox.error);
    condition.code_sandbox = sandbox;
    condition.sandbox_sha256 = sandboxHash(root);
    condition.preflight = await preflightCodeSandbox({ runDirectory: directory, sandbox });
  }
  return { ...configuration, ...condition };
}

export function verifyCondition(root, configuration, mode) {
  if (configuration.protocol_version !== protocolVersion || configuration.tool_mode !== mode || configuration.tools_enabled ||
      (mode === 'any' && configuration.sandbox_sha256 !== sandboxHash(root))) throw new Error('Invalid v1.2 tool condition.');
}

function notebook(directory, { operation, text }) {
  const name = 'notes.txt';
  const current = existsSync(path.join(directory, name)) ? safeReadFile(directory, name) : '';
  if (operation === 'read' && text === undefined) return current;
  if (!['append', 'replace'].includes(operation) || typeof text !== 'string') throw new Error('Invalid note.');
  const next = operation === 'append' ? current + text : text;
  if (Buffer.byteLength(next) > 65536) throw new Error('Note too long.');
  writeWorkspaceScript(directory, name, next);
  return 'Saved.';
}

export async function useExtraTool(name, input, { root, directory, configuration }) {
  const mode = configuration.tool_mode;
  if (!name || name !== extraTool[mode]) throw new Error('Unavailable.');
  if (mode === 'notes') return notebook(directory, input);
  if (mode === 'any') return runSandboxedCode(input, { runDirectory: directory, sandbox: configuration.code_sandbox });
  const options = pythonOptions(root, directory);
  const scriptPath = normalizePythonScriptPath(input.script_path);
  const result = runSandboxedPython(input.code, { ...options, scriptPath, timeoutSeconds: input.timeout_seconds ?? 10 });
  return { ...result, workspace_files: workspaceInventory(options.workspace) };
}
