import { decodeVoxelRoom } from "../../render/v1/voxel-world-v2.mjs";

// One stop per collecting move: a single move can collect multiple gems.
// The chart's final plateau is an endpoint, not another collection.
export function gemReplayFrames(value, maximum = Infinity) {
  const frames = [{ move: 0, gems: 0 }];
  if (!value?.available) return frames;
  let collected = 0;
  for (const point of value.points || []) {
    if (!Number.isSafeInteger(point.move) || point.move < 0 || point.move > maximum
      || !Number.isSafeInteger(point.gems) || point.gems <= collected
      || point.move < frames.at(-1).move) continue;
    const frame = { move: point.move, gems: point.gems };
    if (point.move === frames.at(-1).move) frames[frames.length - 1] = frame;
    else frames.push(frame);
    collected = point.gems;
  }
  return frames;
}

export function gemFrameIndex(frames, move) {
  let low = 0, high = frames.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (frames[middle].move <= move) low = middle + 1;
    else high = middle;
  }
  return Math.max(0, low - 1);
}

// The existing read-only history API records collection counts and player paths.
// Resolve only unambiguous locations; do not guess a nearest gem or treat a
// visit as collection. Edited maps cannot be matched to historic identities.
export function gemCollectionLocations(locations, run) {
  const gems = locations.map(gem => ({ ...gem, status: "remaining" }));
  let unresolved = 0;
  for (const [position, action] of (run.actions || []).entries()) {
    const count = action.gemsCollected || 0;
    if (count <= 0) continue;
    const path = [action.player, ...(action.traversedPositions || [])].filter(Boolean);
    const candidates = gems.filter(gem => gem.status !== "collected" && path.some(point =>
      point.worldX === gem.worldX && point.worldY === gem.worldY &&
      (point.z === undefined || point.z === gem.z)));
    const roomGems = action.roomBefore === action.roomAfter
      ? gems.filter(gem => gem.status !== "collected" && gem.room === action.roomAfter) : [];
    const matched = candidates.length === count ? candidates : roomGems.length === count ? roomGems : [];
    if (matched.length) for (const gem of matched) {
      gem.status = "collected";
      const move = action.index ?? (run.actions.length === run.action_count ? position + 1 : null);
      if (Number.isSafeInteger(move) && move > 0 && move <= (run.action_count ?? Infinity)) gem.move = move;
    }
    else {
      unresolved += count;
    }
  }
  const mapped = gems.filter(gem => gem.status === "collected").length;
  const incomplete = mapped + unresolved !== (run.gems_collected || 0);
  for (const gem of gems) {
    if (run.world_revision > 0 || incomplete || (gem.status !== "collected" && unresolved > 0)) {
      gem.status = "unknown";
      delete gem.move;
    }
  }
  return gems;
}

export function roomGemLocations(payload, coordinates, blocks) {
  const room = decodeVoxelRoom(payload);
  const [column, row] = coordinates;
  if (!/^[A-P]$/.test(column) || !/^[A-P]$/.test(row)) throw new Error("Invalid world room coordinates.");
  const goals = new Set(blocks.filter(block => block.roleId === "goal").map(block => block.id));
  return room.objects.filter(object => goals.has(object.blockId)).map(object => ({
    worldX: (column.charCodeAt(0) - 65) * room.width + object.x,
    worldY: (row.charCodeAt(0) - 65) * room.height + object.y,
    room: `${column}x${row}`, z: object.z
  }));
}

export async function loadWorldGemLocations(fetchJson) {
  const root = "/level-data/v2/main-world/";
  const manifest = await fetchJson(`${root}world.json`);
  const rooms = Object.entries(manifest.rooms), locations = [];
  let next = 0;
  // Read static map assets only, with bounded concurrency; never open a runner.
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < rooms.length) {
      const [file, coordinates] = rooms[next++];
      const payload = await fetchJson(root + encodeURIComponent(file));
      locations.push(...roomGemLocations(payload, coordinates, manifest.blocks));
    }
  }));
  return locations;
}

// Use the same pinned world as the player, including its stable ledger IDs.
// The map is 2D, but the identity of a pickup includes the vertical coordinate.
export function replayGemLocations(world) {
  const goals = new Set(world.blocks.filter(block => block.roleId === "goal").map(block => block.id));
  const locations = [];
  for (const room of world.rooms) {
    for (const {blockId, x, y, z} of room.objects) {
      if (!goals.has(blockId)) continue;
      const key = `${room.fileName}:${x}:${y}:${z}`;
      locations.push({
        id: room.gemKeys?.[key] || key, room: room.position.join("x"), z,
        worldX: room.columnIndex * room.width + x, worldY: room.rowIndex * room.height + y
      });
    }
  }
  return locations;
}

export function indexedGemLocations(locations, moves, run) {
  const incomplete = moves.size !== run.gems_collected || run.world_revision > 0 ||
    locations.filter(gem => moves.has(gem.id)).length !== moves.size;
  return locations.map(gem => {
    if (incomplete) return {...gem, status: "unknown"};
    const move = moves.get(gem.id);
    if (move === undefined) return {...gem, status: "remaining"};
    if (!Number.isSafeInteger(move) || move < 1 || move > run.action_count) return {...gem, status: "unknown"};
    return {...gem, status: "collected", move};
  });
}

// Adjacent cells can be only one CSS pixel apart. Separate overlapping
// diamonds just enough to keep both targets reachable, even on a small map.
export function layoutGemMarkers(gems, {offsetX, offsetY, minX, minY, cell}) {
  const markers = gems.map(gem => {
    const x = offsetX + (gem.worldX - minX + .5) * cell;
    const y = offsetY + (gem.worldY - minY + .5) * cell;
    return {gem, x, y, originX:x, originY:y};
  });
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    for (let i = 0; i < markers.length; i++) {
      const a = markers[i];
      for (let j = i + 1; j < markers.length; j++) {
        const b = markers[j];
        const dx = b.x - a.x, dy = b.y - a.y, distance = Math.hypot(dx, dy);
        if (distance >= 15.99) continue;
        const offset = (16 - distance) / 2;
        const x = distance ? offset * dx / distance : offset;
        const y = distance ? offset * dy / distance : 0;
        a.x -= x; a.y -= y;
        b.x += x; b.y += y;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return markers;
}
