# MazeBench v1.2

The protocol version describes the information and tools available to the agent.
The separate engine and world version identifies the puzzle implementation and
levels. Keep both when comparing results. Existing installations resume on their
original protocol.

Launch new runs through the benchmark UI or the release owner on port 8090.
The HTTP route stays `POST /api/benchmark/v1/runs`. Set `protocol_version` to
`v1.2` and choose a `coding_mode`.

| Mode | Request value | Extra tool |
| --- | --- | --- |
| No Tools | `off` | None |
| Python Only | `python` | `python_exec` in the existing macOS Python sandbox |
| Any Coding | `any` | `code_exec` in the pinned local Docker toolchain |
| Notes Only | `notes` | `maze_notes` with read, append and replace for one 64 KiB UTF-8 notebook per run |

All four use the provider's restricted game transport. Prime uses direct
inference for all four and requires a model supporting direct tools. The
provider's historical executor stays disabled. In raw records use
`protocol_version` and `tool_mode` for v1.2 comparisons. The old
`tools_enabled` and `coding_mode` fields in those files describe the underlying
provider transport. The HTTP and library views use the selected condition.

MazeBench requests up to 128,000 output tokens per Claude Code response in
both ASCII and Vision. The release owner also applies this setting when
resuming older runs without changing their signed installations. The model
may enforce a lower limit. Claude Code's usage summary can display its built-in
32,000 default even when the request sends `max_tokens: 128000`.

## Observation contract

- `maze_observe({})`, `maze_action` and `maze_sequence` return a projected grid or
  a PNG. New Main World runs include one JSON text block before the current
  board in all four tool modes, for example
  `{"room":"HxI","gems_collected":"0/100","dead":false}`. The count covers
  the whole world. The flag describes the player on the current board.
  Ice Maze and Slotski keep their grid-only responses. The restricted
  Antigravity image viewer uses a temporary PNG reference.
- `maze_observe({"submission":true})` returns only the last submitted commands.
- `maze_observe({"step":2})` returns the board after the second action in that
  submission. Add `"frame":0` for the board immediately before it, or a positive
  frame index for an animation frame. Replays return only the requested
  projection. A single action also replaces the window.
- The journal authenticates the latest submission with every accepted action.
  Agent tools cannot read operator records or retrieve prior submissions after
  advancing. The provider conversation still contains previously delivered
  material. Agents may also keep their own notes or code in modes that permit it.
- Full actions, metrics, replays, scores and heatmaps remain available to the
  operator. Single-action Slotski excludes the sequence tool.

## Release and verification

`install.mjs` builds the per-mode adapters in the new content-addressed release.
It verifies the expected syntax hooks for each provider and aborts if they
change. The separate installations keep a single immutable tool catalog across
worker restarts. Leave signed historical sources and existing installations
untouched.

Run `node --test tests/benchmark-protocol-v12.test.mjs` for the projection,
resume, provider catalog and tool isolation checks. The PNG test requires
Chrome. Python isolation requires macOS and Any Coding requires the existing
Docker image built by `npm run setup:code-sandbox`.

## Vision and disk usage

The Vision renderer uses a 1024 × 1024 PNG at device scale 1. It frames the
current room, starts at a 45° pitch, and supports four headings and five
pitch settings. Each successful action or sequence returns the final view.
The model can request intermediate frames of the latest submission.

New installations use the authenticated incremental journal for replay.
Main World retains one object template per encountered room, spans of
unchanged objects and literal changes for each board, plus the camera and
animation timing. The pinned renderer regenerates historical grids, colors
and Vision scenes on demand. Ice Maze and Slotski compress their small grids
and palette together. The initial snapshot and the current display remain
available. No per-action display or animation files are required.

Use the run's installed `benchmarking/v1/checkpoint-json.mjs` to read the full
game state, including undo boards. Use the normal operator APIs for historical
records and displays. Summary and current display readers work as before.
Keep the entire journal, signed head, initial records and pinned release with
each run. Older installations still need their own records and display files.

Supported event writers store byte counts and SHA-256 digests for duplicate
successful game responses in the run logs. The transport, provider's own
conversation files, and operator analytics are separate. Disk use still
grows with actions, animation complexity, generated text and workspace files.
