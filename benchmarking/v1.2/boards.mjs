// An immutable template per room. A board is represented by runs of unchanged
// objects and literal changed objects, preserving order, duplicates and IDs.
// No engine simulation or mutable level files are needed to decode a board.
const indexes = new WeakMap();
const encoded = new WeakMap();
const snapshotData = new WeakMap();

function indexFor(templates) {
  if (!indexes.has(templates)) indexes.set(templates, new Map(templates.map((item, i) => [item.file, i])));
  return indexes.get(templates);
}

export function packBoard(templates, file, board) {
  const cached = encoded.get(board);
  if (cached?.templates === templates && cached.file === file) return cached.value;
  const index = indexFor(templates);
  if (!index.has(file)) {
    index.set(file, templates.length);
    templates.push({ file, board: structuredClone(board) });
  }
  const ref = index.get(file);
  const template = templates[ref].board;
  let lookup = indexes.get(template);
  if (!lookup) {
    lookup = new Map(template.objects.map((entry, i) => [JSON.stringify(entry), i]));
    indexes.set(template, lookup);
  }
  const parts = [];
  for (const object of board.objects) {
    const offset = lookup.get(JSON.stringify(object));
    const last = parts.at(-1);
    if (offset === undefined) parts.push(object);
    else if (Array.isArray(last) && last[0] + last[1] === offset) last[1]++;
    else parts.push([offset, 1]);
  }
  const { objects, ...header } = board;
  const { objects: original, ...base } = template;
  const value = { ref, parts };
  if (JSON.stringify(header) !== JSON.stringify(base)) value.header = header;
  encoded.set(board, { templates, file, value });
  return value;
}

export function unpackBoard(templates, value) {
  if (!value?.parts) return value;
  const template = templates[value.ref]?.board;
  if (!template) throw new Error('Missing board template.');
  const { objects, ...header } = template;
  const result = [];
  for (const part of value.parts) {
    if (!Array.isArray(part)) result.push(part);
    else {
      const [start, count] = part;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || start < 0 || count < 1 ||
          start + count > objects.length) throw new Error('Invalid board span.');
      for (let i = start; i < start + count; i++) result.push(objects[i]);
    }
  }
  return { ...(value.header || header), objects: result };
}

function lazySnapshot(templates, data) {
  const snapshot = { ...data,
    get state() { return unpackBoard(templates, data.state); },
    get roomEntryState() { return unpackBoard(templates, data.roomEntryState); }
  };
  snapshotData.set(snapshot, data);
  return snapshot;
}

export function packSnapshot(templates, snapshot) {
  if (snapshotData.has(snapshot)) return snapshotData.get(snapshot);
  return { ...snapshot, state: packBoard(templates, snapshot.roomFile, snapshot.state),
    roomEntryState: packBoard(templates, snapshot.roomFile, snapshot.roomEntryState) };
}

export function undoSnapshot(internal) {
  const { roomFile, roomRevision, state, roomEntryState } = internal;
  const templates = internal.boardTemplates ??= [];
  const saved = packSnapshot(templates, { roomFile, ...(roomRevision === undefined ? {} : { roomRevision }), state, roomEntryState });
  return lazySnapshot(templates, saved);
}

// Hydrate the current state on open. Historical undo boards stay compressed
// until an undo actually needs them.
export function hydrateBoards(state) {
  const templates = state.boardTemplates;
  if (!templates || !state.state?.parts) return state;
  state.state = structuredClone(unpackBoard(templates, state.state));
  state.roomEntryState = structuredClone(unpackBoard(templates, state.roomEntryState));
  state.history = state.history.map(data => lazySnapshot(templates, data));
  for (const [file, value] of Object.entries(state.roomEntryStates)) {
    state.roomEntryStates[file] = structuredClone(unpackBoard(templates, value));
  }
  return state;
}
