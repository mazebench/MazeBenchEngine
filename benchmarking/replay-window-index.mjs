import { readCheckpointJson } from './v1/checkpoint-json.mjs';
import { unpackBoard } from './v1.2/boards.mjs';
import { scanReplayEntries } from './journal-replay-history.mjs';

export const windowSize = 128;

// Retain just the board and camera needed to resume the engine every N moves.
// Never materialize the undo stack or a multi-gigabyte journal in memory.
function advance(previous, {state, revision}) {
  const {set, arrays} = state;
  const actions = arrays.actions;
  if (set.actionCount !== revision || actions?.keep !== revision - 1 ||
      actions.append.length !== 1 || actions.append[0].index !== revision) {
    throw new Error('Replay journal actions are not sequential.');
  }
  const next = {...previous};
  for (const field of Object.keys(next)) {
    if (Object.hasOwn(set, field)) next[field] = set[field];
    const change = arrays[field];
    if (change) next[field] = next[field].slice(0, change.keep).concat(change.append);
  }
  // Only the first visit to a room appends a template. Reuse unchanged
  // templates across windows and hydrate just the two current boards.
  for (const field of ['state', 'roomEntryState']) {
    if (set[field]?.parts) next[field] = unpackBoard(next.boardTemplates, set[field]);
  }
  return next;
}

export async function indexReplay(directory, head, prior) {
  if (prior && prior.generation === head.generation && prior.revision <= head.revision && prior.bytes <= head.bytes) {
    if (prior.revision === head.revision && prior.tip === head.tip) return prior;
  } else prior = null;
  const pages = prior ? prior.pages.slice() : [];
  const gemMoves = new Map(prior?.gemMoves);
  let board = prior?.board;
  if (!board) {
    const base = await readCheckpointJson(directory, `journal/${head.generation}/base-state.json`);
    const {state, roomEntryState, roomFile, roomRevision, yaw, pitch, gemsCollected, visitedRooms} = base;
    board = {state, roomEntryState, roomFile, roomRevision, yaw, pitch, gemsCollected, visitedRooms, boardTemplates: base.boardTemplates || []};
    pages.push({generation:head.generation, revision:0, bytes:0, tip:null, board});
  }
  // Only publish the new anchors after the complete chain reaches the signed tip.
  await scanReplayEntries(directory, prior, head, (entry, bytes) => {
    if (entry.revision % windowSize === 0) {
      pages.push({generation:head.generation, revision:entry.revision - 1, bytes, tip:entry.previous, board});
    }
    const previous = board.gemsCollected;
    board = advance(board, entry);
    // The ledger is sorted and can insert several IDs anywhere in one move.
    // Keep the first signed credit, including gems picked up mid-slide.
    if (board.gemsCollected !== previous) {
      for (const id of board.gemsCollected) {
        if (!gemMoves.has(id) && !previous.includes(id)) gemMoves.set(id, entry.revision);
      }
    }
  });
  return {generation:head.generation, revision:head.revision, bytes:head.bytes, tip:head.tip, board, pages, gemMoves};
}

export async function readReplayWindow(directory, index, from) {
  const page = from / windowSize, start = index.pages[page], end = index.pages[page + 1] || index;
  const actions = [], undos = new Map();
  let board = start.board;
  await scanReplayEntries(directory, start, end, entry => {
    board = advance(board, entry);
    const action = entry.state.arrays.actions.append[0];
    actions.push(action);
    // An undo may refer to a move arbitrarily far before this window. The
    // signed result supplies the restored board and its pinned entry state.
    if (action.action === 'undo') undos.set(entry.revision, board);
  });
  return {board:start.board, actionCount:start.revision, actions, undos};
}
