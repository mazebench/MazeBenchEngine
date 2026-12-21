// Only the JSONL copy in a run directory is shortened. Agent transport,
// conversation state, capability checks, errors and usage retain the original.
import { createHash } from 'node:crypto';

const game = name => /^(?:mcp__mazebench__)?maze_(?:action|sequence|observe)$/.test(name);
const callsByStream = new WeakMap();
function receipt(value) {
  const raw = JSON.stringify(value);
  return { bytes: Buffer.byteLength(raw), sha256: createHash('sha256').update(raw).digest('hex') };
}

function recorded(event, calls) {
  const item = event.item;
  if (item?.type === 'mcp_tool_call' && item.server === 'mazebench' && game(item.tool) &&
      item.status === 'completed' && item.result && !item.error && !item.result.isError && !item.result.is_error) {
    return { ...event, item: { ...item, result: { projection: receipt(item.result) } } };
  }

  // Pair requests with responses per stream, so code, notes and other tools
  // retain their output even when the provider omits the name on the result.
  const remember = (id, name) => { if (id && game(name)) calls.add(id); };
  const blocks = event.message?.content;
  if (event.type === 'assistant' && Array.isArray(blocks)) {
    for (const b of blocks) if (b.type === 'tool_use') remember(b.id, b.name);
  }
  if (event.type === 'user' && Array.isArray(blocks)) {
    let changed = false;
    const content = blocks.map(b => {
      if (b.type !== 'tool_result' || b.is_error || b.content == null) return b;
      if (calls.delete(b.tool_use_id)) {
        changed = true;
        return { ...b, content: '', projection: receipt(b.content) };
      }
      // Grok wraps the tool identity inside the serialized result.
      if (typeof b.content === 'string' && b.content.startsWith('{')) {
        let result;
        try { result = JSON.parse(b.content); } catch { return b; }
        if (result?.type === 'MCP' && result.server_name === 'mazebench' && game(result.tool_name) && !result.error) {
          changed = true;
          return { ...b, content: JSON.stringify({ type: result.type, server_name: result.server_name,
            tool_name: result.tool_name, projection: receipt(b.content) }) };
        }
      }
      return b;
    });
    if (changed) return { ...event, message: { ...event.message, content }, tool_use_result: undefined };
  }
  if (event.role === 'assistant' && Array.isArray(event.tool_calls)) {
    for (const call of event.tool_calls) remember(call.id, call.function?.name);
  }
  if (event.role === 'tool' && calls.delete(event.tool_call_id) && !event.error && event.content != null)
    return { ...event, content: '', projection: receipt(event.content) };
  if (event.type === 'tool_call') remember(event.callId, event.tool);
  if (event.type === 'tool_result' && calls.delete(event.callId) && !event.error &&
      ['success', 'completed'].includes(event.status) && event.result != null)
    return { ...event, result: '', projection: receipt(event.result) };
  const detail = event.payload?.event || event.payload;
  if (detail?.kind === 'side_effect_intent' && detail.operation?.startsWith('tool:'))
    remember(detail.idempotency_key?.replace(/^tool:/, '') || detail.task_id, detail.operation.slice(5));
  if (detail?.kind === 'tool_result' && calls.delete(detail.call_id) && !detail.error && detail.text != null) {
    const result = { ...detail, text: '', projection: receipt(detail.text) };
    return { ...event, payload: event.payload.event ? { ...event.payload, event: result } : result };
  }
  return event;
}

export function writeEvent(stream, event) {
  if (!callsByStream.has(stream)) callsByStream.set(stream, new Set());
  return stream.write(JSON.stringify(recorded(event, callsByStream.get(stream))) + '\n');
}
