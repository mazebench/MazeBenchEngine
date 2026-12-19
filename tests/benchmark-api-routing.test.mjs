import test from 'node:test';
import assert from 'node:assert/strict';
import { runCardValues } from '../benchmarking/ui/run-library.mjs';

test('offline replay keeps the last ASCII observation in a fitted preformatted grid', async t => {
  const { window, location, document } = globalThis;
  t.after(() => Object.assign(globalThis, { window, location, document }));
  globalThis.window = { fetch };
  globalThis.location = { hostname: 'localhost' };
  globalThis.document = { createElement: tag => ({ tag }) };
  const { RunReplayPlayer } = await import('../benchmarking/ui/replay-player.mjs');
  const level = '  A   W \nW      W\n        ';
  const ascii = { style: {}, replaceChildren(child) { this.child = child; } };
  const player = Object.assign(Object.create(RunReplayPlayer.prototype), {
    mode: 'ascii', ascii, run: { display: { level } }, pause() {},
    stage: { clientWidth: 840, clientHeight: 650 },
    notice: { classList: { add() {} }, querySelector: () => ({}) },
  });
  player.fail(new Error('Offline'));
  assert.deepEqual(ascii.child, { tag: 'pre', textContent: level });
  const initialSize = parseFloat(ascii.style.fontSize);
  player.stage.clientHeight = 340;
  player.fitAscii();
  assert.ok(parseFloat(ascii.style.fontSize) < initialSize);
});

test('context and thinking charts use independently upgradeable report readers with owner fallback', async t => {
  const previousWindow = globalThis.window, previousLocation = globalThis.location;
  t.after(() => { globalThis.window = previousWindow; globalThis.location = previousLocation; });
  globalThis.location = { hostname: 'localhost' };
  for (const reportOnline of [true, false]) {
    const calls = [];
    globalThis.window = { fetch: async url => {
      calls.push(url);
      if (url.startsWith('http://localhost:8091/')) return Response.json({}, { status: reportOnline ? 200 : 404 });
      if (url.startsWith('http://localhost:8085/')) return Response.json({}, { status: 404 });
      assert(url.startsWith('http://localhost:8092/'));
      return Response.json(url.endsWith('/status') ? { provider_scope: 'all' } : {});
    } };
    const { benchmarkFetch } = await import(`../benchmarking/ui/benchmark-api.mjs?reports=${reportOnline}`);
    for (const kind of ['tokens', 'charts', 'comparison']) {
      const route = `/api/benchmark/v1/runs/run-example/${kind}`;
      assert.equal((await benchmarkFetch(route)).status, 200);
      assert.equal(calls.at(-1), `http://localhost:${reportOnline ? 8091 : 8092}${route}`);
    }
  }
});

test('replay chunks use the report reader when the playback reader is offline', async t => {
  const previousWindow = globalThis.window, previousLocation = globalThis.location;
  t.after(() => { globalThis.window = previousWindow; globalThis.location = previousLocation; });
  globalThis.location = { hostname: 'localhost' };
  const calls = [];
  let playbackOnline = true, reportOnline = true;
  globalThis.window = { fetch: async url => {
    calls.push(url);
    const { port } = new URL(url);
    if (port === '8085' && playbackOnline || port === '8091' && reportOnline) return Response.json({ port });
    throw new TypeError('Connection refused');
  } };
  const { benchmarkFetch } = await import('../benchmarking/ui/benchmark-api.mjs?replay-routing');
  const path = '/api/benchmark/playback/runs/run-example/chunk?after=31&epoch=one&limit=256';
  assert.deepEqual(await (await benchmarkFetch(path)).json(), { port: '8085' });
  assert.deepEqual(calls.splice(0), [`http://localhost:8085${path}`]);
  playbackOnline = false;
  assert.deepEqual(await (await benchmarkFetch(path)).json(), { port: '8091' });
  assert.deepEqual(calls.splice(0), [`http://localhost:8085${path}`, `http://localhost:8091${path}`]);
  reportOnline = false;
  await assert.rejects(benchmarkFetch(path), /Replay service is temporarily unavailable/);
  assert.deepEqual(calls, [`http://localhost:8085${path}`, `http://localhost:8091${path}`]);
});

test('the all-agent gateway receives launches and controls without dropping mode or speed', async t => {
  const previousWindow = globalThis.window, previousLocation = globalThis.location;
  t.after(() => { globalThis.window = previousWindow; globalThis.location = previousLocation; });
  const calls = [];
  globalThis.location = { hostname: 'localhost' };
  globalThis.window = { fetch: async (url, options) => {
    calls.push({ url, options });
    assert(url.startsWith('http://localhost:8092/'));
    return Response.json(url.endsWith('/status') ? { version: 1, provider_scope: 'all' } : { ok: true });
  } };
  const { benchmarkFetch } = await import('../benchmarking/ui/benchmark-api.mjs?current-codex-routing');
  for (const observation_mode of ['ascii', 'vision']) for (const tools_enabled of [false, true]) {
    const options = { method: 'POST', body: JSON.stringify({ provider: 'codex', model: 'gpt-6.1-terra', observation_mode, tools_enabled, service_tier: 'fast' }) };
    await benchmarkFetch('/api/benchmark/v1/runs', options);
    assert.equal(calls.at(-1).options, options);
  }
  await benchmarkFetch('/api/benchmark/v1/runs/run-existing/pause', { method: 'POST' });
  assert.equal(calls.at(-1).url, 'http://localhost:8092/api/benchmark/v1/runs/run-existing/pause');
  assert.equal(calls.filter(c => c.url.endsWith('/status')).length, 1);
});

test('vision run launches require a versioned owner and never fall through to legacy ASCII', async t => {
  const previousWindow = globalThis.window, previousLocation = globalThis.location;
  t.after(() => { globalThis.window = previousWindow; globalThis.location = previousLocation; });
  for (const online of [false, true]) {
    const calls = [];
    globalThis.location = { hostname: 'localhost' };
    globalThis.window = { fetch: async (url, options) => {
      calls.push({ url, options });
      if (url === 'http://localhost:8090/api/benchmark/release/status') {
        if (!online) throw new Error('Connection refused');
        return Response.json({ ascii_renderer: 2 });
      }
      if (url.includes('/capabilities/status')) return Response.json({ version: 2 });
      assert(url.startsWith('http://localhost:8090/'), 'No launch may reach the ASCII or generic capability owner');
      return Response.json({ observation_mode: 'vision' });
    } };
    const { benchmarkFetch } = await import(`../benchmarking/ui/benchmark-api.mjs?vision-routing-test=${online}`);
    for (const suffix of ['runs']) {
      const options = { method: 'POST', body: JSON.stringify({ observation_mode: 'vision', tools_enabled: false }) };
      if (online) {
        const response = await benchmarkFetch('/api/benchmark/v1/' + suffix, options);
        assert.equal((await response.json()).observation_mode, 'vision');
        assert.equal(calls.at(-1).options, options);
      } else {
        await assert.rejects(() => benchmarkFetch('/api/benchmark/v1/' + suffix, options), /Versioned benchmark runner is unavailable/);
        assert.equal(calls.filter(call => call.options?.method === 'POST').length, 0);
      }
    }
  }
});

test('browser routes reads and controls to the owning companion across recovery upgrades', async t => {
  const previousWindow = globalThis.window, previousLocation = globalThis.location;
  t.after(() => { globalThis.window = previousWindow; globalThis.location = previousLocation; });
  for (const version of [2, 3]) {
    const calls = [];
    const run = { id: 'run-fixture', model: 'deepseek/deepseek-v4.1-flash-1017', provider: 'prime-agent',
      status: 'running', runner_active: true, harness: 'prime-inference-direct-v1', coding_mode: 'off', tools_enabled: false,
      auto_recovery: { managed: true, enabled: true, state: 'watching' } };
    globalThis.location = { hostname: 'localhost' };
    globalThis.window = { fetch: async (url, options) => {
      calls.push({ url, options });
      if(url.startsWith('http://localhost:8084/'))throw new Error('Catalog upgrade not installed');
      assert(url.startsWith('http://localhost:8083/'), 'Do not silently query the non-owning server');
      return Response.json(url.endsWith('/status') ? { available: true, version, prime_auto_recovery: true } : { runs: [run] });
    } };
    const { benchmarkFetch } = await import(`../benchmarking/ui/benchmark-api.mjs?routing-test=${version}`);
    const response = await benchmarkFetch('/api/benchmark/v1/runs?view=library');
    const [result] = (await response.json()).runs, card = runCardValues(result);
    assert.equal(card.statusTone, 'green'); assert.equal(card.tools, 'Coding off');
    const options = { method: 'POST', body: '{}' };
    await benchmarkFetch('/api/benchmark/v1/runs/run-fixture/pause', options);
    const probes = calls.filter(call => call.url.endsWith('/status'));
    assert.equal(new Set(probes.map(call => call.url)).size, probes.length, 'Availability probes are shared by reads and controls');
    assert.equal(calls.at(-1).url, 'http://localhost:8083/api/benchmark/v1/runs/run-fixture/pause');
    assert.equal(calls.at(-1).options, options);
  }
});

test('replay pages keep the playhead on failure, retry and ignore superseded seeks', async t => {
  const {window,location,sessionStorage}=globalThis;
  t.after(()=>Object.assign(globalThis,{window,location,sessionStorage}));
  globalThis.window={fetch};
  globalThis.location={hostname:'localhost'};
  const storage=new Map();
  globalThis.sessionStorage={getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)};
  const {RunReplayPlayer}=await import('../benchmarking/ui/replay-player.mjs');
  const {ReplayPages,saveReplayMove,savedReplayMove}=await import('../benchmarking/ui/replay-pages.mjs');
  saveReplayMove('test','original',57999);
  assert.equal(savedReplayMove('test',{history_epoch:'original',action_count:70000}),57999);
  assert.equal(savedReplayMove('test',{history_epoch:'new',action_count:70000}),null);
  saveReplayMove('test','original',null);
  assert.equal(savedReplayMove('test',{history_epoch:'original',action_count:70000}),null);

  const makePage=from=>({from,windowSize:128,epoch:'original',action_count:from+127,movie:{clips:[{move:from}]}});
  const first=makePage(57600),pages=new ReplayPages('/chunk',first);
  const player=Object.assign(Object.create(RunReplayPlayer.prototype),{
    pages,movie:first.movie,time:75,actionCount:first.action_count,totalActions:70000,
    pause(){this.playing=false;},fail(error){this.failure=error;},
    showPage(page,position){this.movie=page.movie;this.position=position;this.pendingSeek=null;},
    transport(){},updateBuffer(){}
  });
  let attempts=0;
  pages.fetchPage=async()=>{attempts++;throw new Error('Connection interrupted');};
  player.pageRequest={move:1000,position:1000,retries:0};
  await player.loadPages();
  assert.equal(attempts,2);
  assert.match(player.failure.message,/interrupted/);
  assert.equal(player.movie,first.movie);
  assert.equal(player.time,75);
  let release;
  const held=new Promise(resolve=>{release=resolve;});
  pages.fetchPage=async move=>{
    if(move===1000)await held;
    return pages.remember(makePage(Math.floor(move/128)*128));
  };
  player.pageRequest={move:1000,position:1000,retries:0};
  const earlier=player.loadPages();
  player.goToPage(43001.5);
  release();
  await earlier;
  assert.equal(player.position,43001.5);
  for(let move=0;move<70000;move+=4000)await pages.get(move);
  assert.equal(pages.cache.size,3);
  assert.equal(pages.pending.size,0);
});
