// Browser-safe. The same definitions drive the preview, pinned prompt and MCP.
export const protocolVersion = 'v1.2';
export const modeLabels = Object.freeze({
  off: 'No Tools', python: 'Python Only', any: 'Any Coding', notes: 'Notes Only'
});
export const extraTool = Object.freeze({ off: null, python: 'python_exec', any: 'code_exec', notes: 'maze_notes' });

export function toolMode(spec = {}) {
  const mode = spec.tool_mode ?? spec.coding_mode ?? (spec.tools_enabled === true || spec.tools_enabled === 'true' ? 'python' : 'off');
  if (typeof mode !== 'string' || !Object.hasOwn(modeLabels, mode)) throw new Error('Unknown tool mode.');
  return mode;
}

export const codingEnabled = mode => mode === 'python' || mode === 'any';

const commands = {
  'main-world': 'Use up, down, left, right, undo, reset, camera up/down/left/right or room XxY for a previously visited room. Walking off an edge enters the adjacent room.',
  'ice-maze': 'Use up, down, left, right, undo, reset or next after solving a level. All players slide until stopped. Goals do not stop them.',
  slotski: 'Move one block one cell with its letter and a direction, e.g. AU for block A up. You may also undo or reset.'
};
const instructions = {
  off: 'Use only the game controls.',
  notes: 'Use maze_notes to read, append to or replace your private plain-text notebook. Only your own text persists. No code execution or filesystem access.',
  python: 'Use python_exec with code and a relative .py script_path in your persistent isolated workspace. Python only. No subprocesses or network.',
  any: 'Use code_exec with a shell command and optional files [{path, content}] in an isolated /workspace. Installed languages include Python, JavaScript, C++, Rust and Go. No network.'
};
export const continuePrompt = 'Continue playing. Call maze_observe for the current board, then keep making moves until the harness stops you.';
export function gamePrompt(spec) {
  const world = spec.world || 'main-world', vision = spec.observation_mode === 'vision';
  if (!Object.hasOwn(commands, world) || (vision && world !== 'main-world')) throw new Error('Unsupported world or projection.');
  const mode = toolMode(spec);
  const objective = {
    'main-world': 'Explore the connected 3D world and collect all the gems. ' + (vision ?
      'Your player is a green cube. Gems are light blue.' : 'P is your player and G represents a gem.'),
    'ice-maze': 'Solve each puzzle in order. Cover all goals simultaneously. # is a wall, . is ice, o is a goal, P is a player and @ is a player on a goal.',
    slotski: 'Slide the 2×2 A block to the bottom center above the vv exit. Repeated letters are cells of one rigid block. Blocks cannot overlap, rotate or push each other.'
  }[world];
  const sequences = world !== 'slotski' || spec.sequence_enabled !== false;
  return [
    'MazeBench ' + protocolVersion + ' · ' + modeLabels[mode],
    objective,
    'Call maze_observe with {} to see the current ' + (vision ? 'PNG' : 'projected ASCII board') + '.',
    world === 'main-world' ? 'The current board includes JSON with room, gems_collected (your total out of 100), and dead (true if your player is dead). Replayed frames show only the board.' : '',
    'Use maze_action with an action string. ' + commands[world],
    sequences ? 'Use maze_sequence for up to 1000 actions with an actions array or a sequence string such as ' +
      (world === 'slotski' ? 'AU BD CL.' : 'UURDDL.') : 'Submit one move at a time.',
    'Call maze_observe with {"submission":true} to reread only the commands you just sent. Use step (starting at 1) for the board after that step. Add frame (starting at 0 before the move) for individual animation frames. The next submission replaces this window.',
    spec.provider === 'antigravity' && vision ? 'Use view_file on the supplied PNG to view it.' : '',
    instructions[mode],
    'Call game controls directly. Do not use programs to call them. Work only from your observations. Call maze_observe now and keep playing until the harness stops you.'
  ].filter(Boolean).join('\n\n');
}

export function toolCatalog(spec) {
  const world = spec.world || 'main-world', mode = toolMode(spec);
  const string = maxLength => ({ type: 'string', minLength: 1, maxLength });
  const integer = minimum => ({ type: 'integer', minimum });
  const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
  const tool = (name, description, properties, required) => ({ name, description, inputSchema: object(properties, required) });
  const timeout_seconds = { ...integer(1), maximum: 60 };
  const tools = [
    tool('maze_observe', 'Current board, or the board at step 1 onwards of only the latest submission. Omit frame for the final projection of a step. Frame 0 precedes that step.', {
      step: integer(1), frame: integer(0),
      submission: { type: 'boolean', description: 'Use true alone for the latest submitted commands.' }
    }),
    tool('maze_action', commands[world], { action: string(128) }, ['action'])
  ];
  if (world !== 'slotski' || spec.sequence_enabled !== false) tools.push(tool('maze_sequence',
    'Submit either a sequence string or an actions array. At most 1000 moves.', {
      sequence: string(128000), actions: { type: 'array', minItems: 1, maxItems: 1000, items: string(128) }
    }));
  if (mode === 'notes') tools.push(tool('maze_notes', instructions.notes, {
    operation: { type: 'string', enum: ['read', 'append', 'replace'] }, text: { type: 'string', maxLength: 65536 }
  }, ['operation']));
  if (mode === 'python') tools.push(tool('python_exec', instructions.python, {
    code: string(256000), script_path: string(240), timeout_seconds
  }, ['code', 'script_path']));
  if (mode === 'any') tools.push(tool('code_exec', instructions.any, {
    command: string(256000), files: { type: 'array', maxItems: 50, items: object({
      path: string(240), content: { type: 'string', maxLength: 256000 }
    }, ['path', 'content']) }, timeout_seconds
  }, ['command']));
  return tools;
}
