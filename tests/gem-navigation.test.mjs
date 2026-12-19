import test from "node:test";
import assert from "node:assert/strict";
import { gemReplayFrames, gemFrameIndex, roomGemLocations, gemCollectionLocations, loadWorldGemLocations, replayGemLocations, indexedGemLocations, layoutGemMarkers } from "../benchmarking/ui/gem-navigation.mjs";

test("replay stops at collection moves, merges simultaneous gems, and excludes the final plateau", () => {
  const frames = gemReplayFrames({ available: true, points: [
    { move: 0, gems: 0 }, { move: 3, gems: 1 }, { move: 3, gems: 2 },
    { move: 10, gems: 3 }, { move: 12, gems: 3 }, { move: 14, gems: 4 }
  ] }, 12);
  assert.deepEqual(frames, [{ move: 0, gems: 0 }, { move: 3, gems: 2 }, { move: 10, gems: 3 }]);
  assert.deepEqual([0, 2, 3, 9, 10, 50].map(move => gemFrameIndex(frames, move)), [0, 0, 1, 1, 2, 2]);
  assert.deepEqual(gemReplayFrames({ available: false }), [{ move: 0, gems: 0 }]);
  assert.deepEqual(gemReplayFrames({ available: true, points: [{ move: 15, gems: 0 }] }), [{ move: 0, gems: 0 }]);
});

const blocks = [{ id: "floor", roleId: "floor" }, { id: "prize", roleId: "goal" }];
const room = { storageFormat: "mazebench-voxel-room-v2", schemaVersion: 2, world: [16, 16],
  palette: [{ blockId: "floor" }, { blockId: "prize" }], voxels: [[1, 2, 0, 0], [3, 4, 1, 1]] };

test("gem map decodes goal roles and translates room coordinates without swapping axes", () => {
  assert.deepEqual(roomGemLocations(room, ["C", "F"], blocks), [{ worldX: 35, worldY: 84, room: "CxF", z: 1 }]);
  assert.throws(() => roomGemLocations(room, ["Z", "A"], blocks), /Invalid/);
});

test("static world loading bounds concurrent requests and propagates unavailable rooms", async () => {
  const rooms = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`room${i}.json`, ["A", String.fromCharCode(65 + i)]]));
  let active = 0, peak = 0;
  const result = await loadWorldGemLocations(async url => {
    if (url.endsWith("world.json")) return { rooms, blocks };
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return room;
  });
  assert.equal(result.length, 9);
  assert.equal(peak, 4);
  await assert.rejects(loadWorldGemLocations(async url => {
    if (url.endsWith("world.json")) return { rooms, blocks };
    throw Error("room unavailable");
  }), /room unavailable/);
});

const gem = (worldX, room = "AxA", z = 0) => ({ worldX, worldY: 1, room, z });
const collect = (count, player, traversedPositions = [], roomBefore = "AxA", roomAfter = "AxA") =>
  ({ gemsCollected: count, player, traversedPositions, roomBefore, roomAfter });
const status = (locations, actions, extra = {}) => gemCollectionLocations(locations, {
  actions, gems_collected: actions.reduce((n, a) => n + a.gemsCollected, 0), ...extra
}).map(g => g.status);

test("collection markers require recorded collections, including slide paths and multi-gem moves", () => {
  const locations = [gem(1), gem(2), gem(3)];
  assert.deepEqual(status(locations, [collect(0, gem(1))]), ["remaining", "remaining", "remaining"]);
  assert.deepEqual(status(locations, [collect(2, gem(2), [gem(1)])]), ["collected", "collected", "remaining"]);
  assert.deepEqual(status([gem(1), gem(20, "BxA")], [collect(2, gem(20, "BxA"), [gem(1)], "AxA", "BxA")]), ["collected", "collected"]);
});

test("room totals locate otherwise unambiguous collections, while ambiguity and edited maps remain unknown", () => {
  assert.deepEqual(status([gem(1), gem(20, "BxA")], [collect(1, gem(8))]), ["collected", "remaining"]);
  assert.deepEqual(status([gem(1), gem(2)], [collect(1, gem(8))]), ["unknown", "unknown"]);
  assert.deepEqual(status([gem(1), gem(1, "AxA", 1)], [collect(1, { worldX: 1, worldY: 1 })]), ["unknown", "unknown"]);
  assert.deepEqual(status([gem(1), gem(2)], [collect(1, gem(1))], { world_revision: 1 }), ["unknown", "unknown"]);
  assert.deepEqual(status([gem(1), gem(2)], [], { gems_collected: 1 }), ["unknown", "unknown"]);
  assert.deepEqual(status([gem(1), gem(2)], []), ["remaining", "remaining"]);
});

test("heatmap uses recorded pickup indices and never links uncertain or uncollected gems", () => {
  const run = {actions:[{...collect(2, gem(1), [gem(2)]), index:43123}], gems_collected:2, action_count:70000};
  const places = [gem(1),gem(2),gem(3)];
  assert.deepEqual(gemCollectionLocations(places,run).map(g=>g.move),[43123,43123,undefined]);
  assert.ok(gemCollectionLocations(places,{...run,world_revision:1}).every(g=>g.move===undefined));
  assert.ok(gemCollectionLocations(places,{...run,gems_collected:3}).every(g=>g.move===undefined));
  assert.equal(gemCollectionLocations(places,{actions:[collect(0),collect(1,gem(1))],gems_collected:1,action_count:2})[0].move,2);
});

test("pinned gem identities link to the first credited move, including overlapping map coordinates", () => {
  const world = {blocks, rooms:[{fileName:"first",position:["B","C"],columnIndex:1,rowIndex:2,width:16,height:16,
    gemKeys:{"first:1:2:0":"original"},objects:[{blockId:"floor",x:0,y:0,z:0},
      {blockId:"prize",x:1,y:2,z:0},{blockId:"prize",x:1,y:2,z:1},{blockId:"prize",x:2,y:3,z:1}]}]};
  const locations = replayGemLocations(world);
  assert.deepEqual(locations[0],{id:"original",worldX:17,worldY:34,z:0,room:"BxC"});
  const moves = new Map([["original",157],["first:1:2:1",68773]]);
  const run = {gems_collected:2,action_count:70240};
  const markers = indexedGemLocations(locations,moves,run);
  assert.deepEqual(markers.map(g=>g.move),[157,68773,undefined]);
  assert.equal(markers[2].status,"remaining");
  assert.ok(indexedGemLocations(locations,moves,{...run,gems_collected:3}).every(g=>g.status==="unknown"&&!g.move));
  const targets = layoutGemMarkers(markers,{offsetX:24,offsetY:24,minX:0,minY:0,cell:1});
  for (const a of targets) for (const b of targets) {
    if (a!==b) assert.ok(Math.hypot(a.x-b.x,a.y-b.y)>15);
  }
  assert.equal(targets[0].originX,41.5);
});
