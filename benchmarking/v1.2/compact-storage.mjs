import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { arrayView, verifyJournal } from '../storage/journal.mjs';
import { packBoard, unpackBoard, packSnapshot, undoSnapshot } from './boards.mjs';
import { renderAsciiFrameV1 } from '../../render-ascii/v1/ascii-scene.mjs';

const label = room => room.position.join('x');
const digest = text => createHash('sha256').update(text).digest('hex');
const framePath = (move, i, vision) => 'move_history/move_' + move + '/frame_' +
  String(i).padStart(4, '0') + (vision ? '.png' : '.txt');

function storedState(s) {
  if (!s.boardTemplates) return s; // 2D games use their own small undo entries.
  const t = s.boardTemplates;
  return {
    ...s,
    state: packBoard(t, s.roomFile, s.state),
    roomEntryState: packBoard(t, s.roomFile, s.roomEntryState),
    roomEntryStates: Object.fromEntries(Object.entries(s.roomEntryStates).map(
      ([file, board]) => [file, packBoard(t, file, board)])),
    history: arrayView(s.history, item => packSnapshot(t, item))
  };
}

async function persistMove(runtime, frames, cycle, vision) {
  if (runtime.persistenceError) throw runtime.persistenceError;
  try {
    const s = runtime.internal;
    const move = s.actionCount, action = s.actions.at(-1);
    const log = s.frameLog ??= [];
    if (log.length !== move - 1 || !frames.length) throw new Error('Frame log is out of sequence.');
    action.animation = { frame_count: frames.length, index_record: 'move_history/move_' + move + '/index.json' };
    if (vision) action.visionFrames = [{ record: framePath(move, frames.length - 1, true) }];
    const o = await runtime.renderObservation({ includeColor: true });
    if (o.world === 'ice-maze' || o.world === 'slotski') {
      // These engines supply tiny, already-rendered grids. Preserve the palette
      // without storing the same per-cell color information on every frame.
      const palette = Object.fromEntries(o.colored_level.flat().map(cell => [cell.text, cell.color]));
      log.push(deflateRawSync(JSON.stringify({ frames, palette })).toString('base64'));
    } else {
      const templates = s.boardTemplates ??= [];
      log.push({ frames: frames.map(({ room, state, camera }) => ({
        board: packBoard(templates, room.fileName, state),
        camera: camera || { yaw: s.yaw, pitch: s.pitch }
      })), ...(cycle ? { cycle } : {}) });
    }
    // A single fsynced, authenticated append includes the frame references.
    // Only the current display is materialized in the atomic head.
    await commitHead(runtime, vision, o);
  } catch (error) {
    runtime.persistenceError = error;
    throw error;
  }
}

async function commitHead(runtime, vision, observation) {
  try {
    const o = observation ?? await runtime.renderObservation({ includeColor: true });
    const display = { observation_revision: o.observation_revision, room: o.room, ...(vision
      ? { observation_mode: 'vision', image_record: o.image_record }
      : { world: o.world, level: o.level, colored_level: o.colored_level, ascii_legend: o.ascii_legend }) };
    await runtime.journal.commit(storedState(runtime.internal), runtime.summary({ compact: true }), display, {
      observation: { ...o, level: undefined, colored_level: undefined, records: undefined }
    });
  } catch (error) {
    runtime.persistenceError = error;
    throw error;
  }
}

function frameData(runtime, move) {
  const entry = runtime.internal.frameLog?.[move - 1];
  if (typeof entry === 'string') return JSON.parse(inflateRawSync(Buffer.from(entry, 'base64'), { maxOutputLength: 32 * 1024 * 1024 }));
  return entry;
}

function project(runtime, saved) {
  const templates = runtime.internal.boardTemplates;
  const room = runtime.assets.roomsByFile.get(templates[saved.board.ref].file);
  const projected = runtime.assets.engine.roomFromState(unpackBoard(templates, saved.board), room);
  return { room: label(room), camera: saved.camera, source: {
    room: { width: projected.width, height: projected.height, objects: projected.objects },
    blocks: runtime.assets.blocks, camera: saved.camera
  }, projected };
}

async function ascii(runtime, entry, i, colors) {
  const frame = entry.frames[i];
  if (entry.palette) return { room: frame.room, level: frame.level,
    ...(colors ? { colored_level: frame.level.split('\n').map(row => [...row].map(text => ({ text, color: entry.palette[text] }))) } : {}) };
  const { room, projected, camera } = project(runtime, frame);
  const value = await renderAsciiFrameV1(projected, runtime.assets.blocks, { ...runtime.assets.asciiOptions, ...camera });
  return { room, camera, level: value.text, ascii_legend: value.legend,
    ...(colors ? { colored_level: colors(value.pixels) } : {}) };
}

async function readMove(runtime, record, match, vision) {
  const move = Number(match[1]), entry = frameData(runtime, move);
  const action = runtime.internal.actions[move - 1]?.action;
  const count = entry.frames.length;
  const unknown = () => { throw new Error('Unknown animation frame.'); };
  if (!match[2]) {
    if (vision) unknown();
    const last = await ascii(runtime, entry, count - 1);
    return { record, content: '# move ' + move + ' · ' + action + ' · ' + last.room + '\n' + last.level + '\n' };
  }
  const describe = async i => {
    const kind = i === 0 ? 'before' : i === count - 1 ? 'final' : 'animation';
    const data = vision ? project(runtime, entry.frames[i]) : await ascii(runtime, entry, i);
    const header = '# move ' + move + ' · ' + action + ' · frame ' + i + '/' + (count - 1) + ' · ' + kind + ' · ' + data.room;
    const content = vision ? undefined : header + '\n' + data.level + '\n';
    return { frame: data.source, content, info: { index: i, record: framePath(move, i, vision), kind, room: data.room,
      ...(data.camera ? { camera: data.camera } : {}), ...(vision ? {} : { sha256: digest(content) }) } };
  };
  if (match[2] === 'index.json') {
    const frames = [];
    for (let i = 0; i < count; i++) frames.push((await describe(i)).info);
    return { record, content: JSON.stringify({ schema_version: 1, action_index: move, action,
      frame_count: count, final_frame: count - 1, cycle: entry.cycle ?? null, frames }, null, 2) + '\n' };
  }
  const i = Number(match[3]);
  if (!Number.isSafeInteger(i) || i >= count || framePath(move, i, vision) !== record) unknown();
  const data = await describe(i);
  return vision ? { record, frame: data.frame } : { record, content: data.content };
}

// Only installed in new releases. Keep initial snapshots and legacy checkpoints
// on their original paths. The engine still supplies the actual animation steps.
export function installCompactStorage(Runtime, { vision = false, colors } = {}) {
  const proto = Runtime.prototype;
  const { persist, readRecord } = proto;
  if (colors) {
    const original = proto.snapshotForUndo;
    proto.snapshotForUndo = function () {
      return this.journal ? undoSnapshot(this.internal) : original.call(this);
    };
  }
  proto.persist = function (options = {}) {
    if (this.journal && options.animationFrames) return persistMove(this, options.animationFrames, options.animationCycle, vision);
    if (this.journal && this.internal.frameLog) {
      // An operator save must never turn a compact checkpoint into a raw
      // history with mixed undo formats. No move, no new frame.
      return commitHead(this, vision);
    }
    return persist.call(this, options);
  };
  proto.readRecord = async function (requested) {
    if (this.persistenceError) throw this.persistenceError;
    const record = String(requested || '').trim();
    const match = /^move_history\/move_([1-9]\d*)(?:\.txt|\/(index\.json|frame_(\d{4,})\.(?:txt|png)))$/.exec(record);
    if (match && this.internal.frameLog?.[Number(match[1]) - 1]) return readMove(this, record, match, vision);
    return readRecord.call(this, requested);
  };
  proto.compactDisplay = async function (move) {
    if (!Number.isSafeInteger(move) || move < 1 || move > this.internal.actionCount) throw new Error('Invalid display frame.');
    const entry = frameData(this, move);
    if (!entry) throw new Error('Frame unavailable.');
    const last = entry.frames.length - 1;
    if (vision) return { observation_revision: move, room: project(this, entry.frames[last]).room,
      observation_mode: 'vision', image_record: framePath(move, last, true) };
    const frame = await ascii(this, entry, last, colors || true);
    const display = verifyJournal(this.runDirectory).display;
    return { observation_revision: move, room: frame.room, level: frame.level, colored_level: frame.colored_level,
      ascii_legend: frame.ascii_legend ?? display.ascii_legend, ...(display.world ? { world: display.world } : {}) };
  };
}
