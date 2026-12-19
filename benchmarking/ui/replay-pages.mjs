import { benchmarkFetch } from './benchmark-api.mjs';

// Geometry IDs are local to a page. Never concatenate them into the playing
// movie, and never retain an entire run while scrubbing or following live.
export class ReplayPages {
  cache = new Map();
  pending = new Map();

  constructor(path, first) {
    this.path = path;
    this.epoch = first.epoch;
    this.size = first.windowSize;
    this.remember(first);
  }

  remember(page) {
    if (page.gemMoves && page.total_action_count >= (this.gemRevision ?? -1)) {
      this.gemMoves = new Map(page.gemMoves);
      this.gemRevision = page.total_action_count;
    }
    this.cache.delete(page.from);
    this.cache.set(page.from, page);
    if (this.cache.size > 3) this.cache.delete(this.cache.keys().next().value);
    return page;
  }

  async get(move) {
    const from = Math.floor(move / this.size) * this.size;
    const cached = this.cache.get(from);
    if (cached && cached.action_count >= move) return this.remember(cached);
    if (!this.pending.has(from)) {
      this.pending.set(from, this.fetchPage(move).finally(() => this.pending.delete(from)));
    }
    return this.pending.get(from);
  }

  async fetchPage(move) {
    const query = new URLSearchParams({window:move, epoch:this.epoch});
    const response = await benchmarkFetch(`${this.path}?${query}`);
    const page = await response.json();
    if (!response.ok) throw new Error(page.error || 'Could not load replay.');
    if (!page.windowed || page.epoch !== this.epoch || page.from > move || page.action_count < move) {
      throw new Error('Replay history changed or is still updating.');
    }
    return this.remember(page);
  }
}

// A tab reload can happen independently of the reader. Only save a move
// number, scoped to this tab and the exact signed history being watched.
export function savedReplayMove(id, run) {
  try {
    const saved = JSON.parse(sessionStorage.getItem('replay-position:' + id));
    if (run.history_epoch && saved?.epoch === run.history_epoch && Number.isSafeInteger(saved.move) &&
        saved.move >= 0 && saved.move <= run.action_count) return saved.move;
  } catch { /* Session storage may be disabled. */ }
  return null;
}

export function saveReplayMove(id, epoch, move) {
  try {
    const key = 'replay-position:' + id;
    if (move == null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify({epoch, move}));
  } catch { /* Playback also works without session storage. */ }
}
