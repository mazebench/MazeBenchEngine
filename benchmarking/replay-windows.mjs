import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { V2_WORLD_FORMAT } from '../render/v1/voxel-world-v2.mjs';
import { verifyRunIntegrity } from './v1/integrity.mjs';
import { isIncremental, verifyJournal } from './storage/journal.mjs';
import { openAsciiReplay } from './ascii-replay-source.mjs';
import { indexReplay, readReplayWindow, windowSize } from './replay-window-index.mjs';
import { RecordedReplayBuilder } from './recorded-replay.mjs';

export function replayWorld(assets, manifest) {
  const rooms = assets.rooms.map(room => assets.liveWorld?.room(room.fileName,0) || room);
  return {storageFormat:V2_WORLD_FORMAT,columns:[...new Set(rooms.map(room=>room.position[0]))].sort(),rows:[...new Set(rooms.map(room=>room.position[1]))].sort(),
    roomWidth:assets.roomWidth,roomHeight:assets.roomHeight,rooms,blocks:assets.blocks,
    asciiRenderer: manifest.files?.['engine/v1/ascii-v2.json'] ? 2 : 1,
    ...(manifest.configuration?.character_seed ? {characterSeed:manifest.configuration.character_seed} : {})};
}

function seedBuilder(builder, board) {
  builder.visited = new Set(board.visitedRooms);
  builder.previousGems = board.gemsCollected.length;
  const collected = new Set(board.gemsCollected);
  const goals = new Set(builder.world.blocks.filter(block => block.roleId === 'goal').map(block => block.id));
  for (const room of builder.world.rooms) {
    room.objects.forEach(({blockId, x, y, z}, index) => {
      if (!goals.has(blockId)) return;
      const key = `${room.fileName}:${x}:${y}:${z}`;
      if (collected.has(room.gemKeys?.[key] || key)) {
        builder.gems.push({id:`${room.fileName}:${index}`, room:room.fileName, at:0, command:0});
      }
    });
  }
}

const epochOf = head => `${head.generation}:${head.historyEpoch || head.generation}`;

export class ReplayWindows {
  indexes = new Map();
  loading = new Map();

  async chunk(root, directory, cursor) {
    // Serialize requests per run. Concurrent tabs share the authenticated
    // index and only one writer can extend the live window in memory.
    const previous = this.loading.get(directory);
    const task = (previous || Promise.resolve()).catch(() => {}).then(() => this.build(root, directory, cursor));
    this.loading.set(directory, task);
    try { return await task; }
    finally { if (this.loading.get(directory) === task) this.loading.delete(directory); }
  }

  async build(root, directory, cursor) {
    if (!isIncremental(directory)) return null;
    const head = verifyJournal(directory), epoch = epochOf(head);
    // Rewritten histories, pre-journal moves and vision recordings keep their
    // existing sequential decoder. Only append-only ASCII logs have 1:1 offsets.
    if (head.revision !== head.summary.action_count || (head.historyEpoch && head.historyEpoch !== head.generation)) return null;
    const metadata = JSON.parse(await readFile(path.join(directory, 'run.json'), 'utf8'));
    if (metadata.observation_mode === 'vision') return null;
    const prior = this.indexes.get(directory);
    const index = await indexReplay(directory, head, prior?.index);
    const current = {index};
    if (prior?.index.generation === index.generation && prior.index.revision <= index.revision) current.live = prior.live;
    this.indexes.delete(directory);
    this.indexes.set(directory, current);
    if (this.indexes.size > 2) this.indexes.delete(this.indexes.keys().next().value);
    const target = cursor.window === 'live' ? index.revision : Number(cursor.window);
    if (!Number.isSafeInteger(target) || target < 0) throw new Error('Invalid replay move.');
    const from = Math.floor(Math.min(index.revision, target) / windowSize) * windowSize;
    const window = await readReplayWindow(directory, index, from);
    let source, builder;
    if (current.live?.from === from) {
      ({source, builder} = current.live);
      current.live = null;
      await verifyRunIntegrity(root, directory, metadata.integrity);
      Object.assign(source.saved, window);
    } else {
      source = await openAsciiReplay(root, directory, metadata, window);
      const manifest = JSON.parse(await readFile(path.join(directory, 'integrity.json'), 'utf8'));
      builder = new RecordedReplayBuilder(replayWorld(source.runtime.assets, manifest));
      if (from) seedBuilder(builder, window.board);
    }
    const {assets} = source.runtime, {world} = builder;
    const end = window.actionCount + window.actions.length;
    for (let move = from + builder.clips.length; move <= end; move++) {
      const record = await source.readMove(move);
      const before = assets.roomsByLabel.get(record.action.roomBefore?.toUpperCase());
      const authored = before && assets.liveWorld ? [assets.liveWorld.room(before.fileName, record.action.roomRevisionBefore ?? 0)] : world.rooms;
      builder.append(move, record, authored);
      if (move % 16 === 0) await new Promise(resolve => setImmediate(resolve));
    }
    if (epochOf(verifyJournal(directory)) !== epoch) throw new Error('Replay history changed. Reload the player.');
    // Keep only a partial tail so polling a growing run compiles new moves once.
    if (end === index.revision && builder.clips.length < windowSize) current.live = {from, source, builder};
    return {windowed:true, epoch, from, action_count:end, total_action_count:index.revision,
      complete:end === index.revision, observation_mode:'ascii', windowSize, gemMoves:[...index.gemMoves],
      ...(cursor.epoch === epoch ? {} : {world}), movie:builder.movie()};
  }
}
