import { createHash } from 'node:crypto';
import { existsSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { safeDirectory } from '../v1/safe-files.mjs';

export const textResult = text => ({ content: [{ type: 'text', text }] });

function clearViewerCache(directory) {
  // Gateway pages and the restricted PNG viewer are alternate read paths.
  for (const folder of ['response-pages', 'vision-images']) {
    if (!existsSync(path.join(directory, folder))) continue;
    const safe = safeDirectory(directory, folder);
    for (const name of readdirSync(safe)) {
      if (/^[a-f0-9]{64}\.(png|txt)$/.test(name)) unlinkSync(path.join(safe, name));
    }
  }
}

function animationRecord(state, step, frame, extension) {
  const start = state.submissionStart;
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(step) ||
      step < 1 || step > Math.min(1000, state.actionCount - start)) throw new Error('Unavailable step.');
  const move = start + step;
  const count = state.actions[move - 1]?.animation?.frame_count;
  if (frame === undefined) frame = count - 1;
  if (!Number.isSafeInteger(count) || !Number.isSafeInteger(frame) || frame < 0 || frame >= count) throw new Error('Unavailable frame.');
  return 'move_history/move_' + move + '/frame_' + String(frame).padStart(4, '0') + extension;
}

// Never serialize a game object, action, record, index or structuredContent.
// Every successful game response passes through exactly this projection.
export async function projection({ runtime, renderer, configuration, activity }, { step, frame } = {}) {
  const replay = step !== undefined || frame !== undefined;
  const record = replay ? animationRecord(runtime.internal, step, frame, renderer ? '.png' : '.txt') : 'current_board.png';
  if (!renderer) {
    if (!replay) return textResult((await runtime.renderObservation()).level);
    const { content } = await runtime.readRecord(record);
    if (!/^# move [^\n]*\n/.test(content) || !content.endsWith('\n')) throw new Error('Invalid projection.');
    return textResult(content.slice(content.indexOf('\n') + 1, -1));
  }
  const png = await renderer.render((await runtime.readRecord(record)).frame);
  const sha = createHash('sha256').update(png).digest('hex');
  const viewer = configuration.provider === 'antigravity';
  activity({ at: new Date().toISOString(), type: 'vision_image', record, sha256: sha, bytes: png.length,
    delivery: viewer ? 'restricted-image-viewer' : 'mcp-image' });
  if (viewer) {
    const file = path.join(configuration.image_directory, sha + '.png');
    try { writeFileSync(file, png, { flag: 'wx', mode: 0o400 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    return textResult(file);
  }
  return { content: [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }] };
}

const validAction = action => typeof action === 'string' && action.length <= 128 && action.trim();
export async function gameCall(context, name, input) {
  const { runtime, expand, configuration, directory } = context;
  if (name === 'maze_observe') {
    if (input.submission === undefined) return projection(context, input);
    const submitted = runtime.internal.submittedCommands;
    if (input.submission !== true || Object.keys(input).length !== 1 || !submitted) throw new Error('Unavailable submission.');
    return textResult(typeof submitted === 'string' ? submitted : JSON.stringify(submitted));
  }
  let actions;
  if (name === 'maze_sequence' && configuration.sequence_enabled !== false) {
    const { sequence, actions: array } = input;
    if (Object.keys(input).length !== 1 || !(typeof sequence === 'string' && sequence.length <= 128000 ||
        Array.isArray(array) && array.length <= 1000 && array.every(validAction))) throw new Error('Invalid sequence.');
    actions = expand(sequence ?? array);
    if (!actions.length || actions.length > 1000) throw new Error('Invalid sequence.');
  } else if (name !== 'maze_action' || !validAction(input.action)) throw new Error('Invalid action.');

  // The checkpoint journal authenticates this scalar with every accepted
  // move, including a partially completed submission on interrupt.
  if (configuration.provider === 'antigravity') clearViewerCache(directory);
  const state = runtime.internal;
  const { actionCount, submissionStart, submittedCommands } = state;
  state.submissionStart = actionCount;
  state.submittedCommands = input.action ?? input.sequence ?? input.actions;
  try {
    if (actions) await runtime.applySequence(actions);
    else await runtime.apply(input.action);
  } finally {
    // A rejected request does not create a checkpoint or a new submission.
    if (state.actionCount === actionCount) Object.assign(state, { submissionStart, submittedCommands });
  }
  return projection(context);
}
