// ============ FARM LOOPS — mesin aktivitas Kintara (dipakai telegram-ctl.js) ============
// Semua loop: connect presence (auto shard terpendek via resolveServer), jalan
// sampai stopRequested, auto-reconnect, lapor via callback onEvent(text).
// Dipanggil telegram-ctl.js; JANGAN jalanin langsung.
const fs = require('fs');
const path = require('path');
const { KintaraClient } = require('../lib/kintaraClient');
const { Presence } = require('../lib/presenceWs');
const gs = require('../lib/gameState');
const bank = require('../lib/bank');
const WebSocket = require('ws');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// ---- SPEED FACTOR (jeda client saja — timer protokol server TIDAK disentuh) ----
// 1.0 = pace asli. 1.5 = jeda client dipotong ~33%. KINTARA_SPEED di .env utk override.
const SPEED = Math.max(1, Math.min(3, Number(process.env.KINTARA_SPEED || 2.5)));
// PATCH HUMANIZER: KINTARA_JITTER (default 0.25) — semua jeda diacak ±jitter biar gak mekanis
const KINTARA_JITTER = Math.min(0.5, Math.max(0, parseFloat(process.env.KINTARA_JITTER || '0.25')));
const jsleep = (ms) => sleep(Math.max(0, Math.round(ms * (1 + (Math.random() * 2 - 1) * KINTARA_JITTER))));
const ssleep = (ms) => jsleep(Math.max(60, Math.round(ms / SPEED)));
const rnd = (a, b) => a + Math.random() * (b - a);

// ============ INFRA (kintara.com baru — auto shard) ============
// ===== PICK HEALTHY SHARD (port dari kintara-bot orchestrator pickShard) =====
// Ambil /api/servers → sort by full + queueLength → cek gate-check → balikin shard paling sehat.
// Dipakai: failover cepat pas server wallet-nya error/steril (bukan cuma scan node).
const _shardCache = { ts: 0, shard: null };
async function pickHealthyShard(cli, onEvent, { skipShards = [] } = {}) {
  if (Date.now() - _shardCache.ts < 120000 && _shardCache.shard && !skipShards.includes(_shardCache.shard)) return _shardCache.shard;
  try {
    const r = await cli.servers();
    const list = (r && Array.isArray(r.servers)) ? r.servers.filter((x) => x && x.id != null) : [];
    // PENTING: hanya server asia/eu (id >= 8) — server us 1-7 kena membership_required (403) utk wallet free.
    // (queueLength dari /api/servers selalu 0 = nggak informatif; gate-check satu2nya sinyal sehat beneran.)
    const pool = list.filter((x) => Number(x.id) >= 8).sort((a, b) => (Number(a.queueLength) || 0) - (Number(b.queueLength) || 0));
    for (const sv of pool) {
      const shard = 's' + (sv.routeShardId || sv.id);
      if (skipShards.includes(shard)) continue;
      let gate = null;
      try { const g = await cli.get(`/api/auth/gate-check?shard=${Number(sv.id) | 0}`); gate = g && g.gate === 'ok'; }
      catch (e) { gate = false; } // 403 membership / 502 = bukan kandidat
      if (gate === true) { _shardCache.ts = Date.now(); _shardCache.shard = shard; return shard; }
    }
  } catch (e) { onEvent && onEvent(`pickHealthyShard err: ${e.message.slice(0, 40)}`); }
  return null;
}

// ── MOUNT: kalau ada mount di slot, pakai speed boost-nya saat jalan (base +25%, client-side legit) ──
const MOUNT_SPEED_PCT = Number(process.env.KINTARA_MOUNT_PCT || 25) / 100; // boost relatif
let _lastPresence = null; // presence terakhir — bukan /status (region & server aktif)
function presenceInfo() {
  const p = _lastPresence;
  return {
    region: p ? String(p.region || '?') : null,
    shard: p ? String(p.shard || '?') : null,
    mount: !!(p && p._rideSpeed),
    connected: !!(p && p.presenceWs && p.presenceWs.readyState === 1),
  };
}
function applyMount(p, bp) {
  try {
    const slots = (bp && bp.mountSlots) || [];
    const has = slots.some((s) => s && /^mount_/.test(String(s.t)));
    if (has) {
      p._rideSpeed = (Number(process.env.KINTARA_WALK_SPEED) || 4.375) * (1 + MOUNT_SPEED_PCT);
      return true;
    }
  } catch {}
  p._rideSpeed = null;
  return false;
}

async function connectPresence(cli, onEvent, attempt = 0, forceShard = null) {
  try {
    const srv = await cli.resolveServer();
    // shard QUEUE url butuh format "sN" (string). srv.shardId udah "s2"; controllerId "s3" juga ok.
    // KINTARA_FORCE_SHARD=s4: bypass auto-pick (zona node per-shard beda — s4 ramai, node world banyak).
    // forceShard param: override per-panggilan (dipakai scanShardsForRocks — gak sentuh env global).
    const ctrl = String(srv.server?.controllerId || srv.controllerId || '');
    let shardStr;
    if (forceShard && /^s\d+$/.test(forceShard)) shardStr = forceShard;
    else if (/^s\d+$/.test(cli._forceShard || '')) shardStr = cli._forceShard; // spread per-wallet (multi mode)
    else if (/^s\d+$/.test(process.env.KINTARA_FORCE_SHARD || '')) shardStr = process.env.KINTARA_FORCE_SHARD;
    else if (/^s\d+$/.test(String(srv.shardId || ''))) shardStr = String(srv.shardId);
    else if (/^s\d+$/.test(ctrl)) shardStr = ctrl;
    else {
      const n = Number(srv.localShardId) > 0 ? Number(srv.localShardId) : 3;
      shardStr = 's' + n;
    }
    const wsBase = srv.wsBaseUrl;
    const base = String(wsBase || '').replace(/^wss:\/\//, '');
    // queue -> connectToken
    const connectToken = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`wss://${base}/ws/queue/${shardStr}`, { headers: { Cookie: cli.cookie, Origin: 'https://kintara.com' } });
      const to = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('queue timeout')); }, 30000);
      ws.on('message', (buf) => { let d; try { d = JSON.parse(buf.toString()); } catch { return; }
        if (d.t === 'queue_ready') { clearTimeout(to); const t = d.connectToken || ''; try { ws.close(); } catch {} resolve(t); } });
      ws.on('error', (e) => { clearTimeout(to); reject(e); });
      ws.on('open', () => ws.send(JSON.stringify({ t: 'q_ping' })));
    });
    // MOUNT: aktifkan riding flag sebelum connect — server nerima, biar jalan 25% lebih cepet (dragon base 25%)
    try {
      const { fetchState, buildBackpackBody } = require('../lib/gameState');
      const st = await fetchState(cli);
      const hasMount = (st.backpack.mountSlots || []).some(s => s && typeof s.t === 'string' && s.t.startsWith('mount_'));
      if (hasMount) {
        st.backpack.mountDragonRiding = true;
        await cli.saveBackpack(buildBackpackBody(st.backpack, st.stateSeq, []));
      }
    } catch {}
    const p = new Presence(shardStr, { clientRef: cli, wsBaseUrl: wsBase, connectToken, savedOutfit: await ensureOutfit(cli) });
    p.setCookie(cli.cookie, cli.player);
    p.tut = -1; // tutorial selesai (akun farm)
    p.on('log', () => {});
    await p.connect();
    await sleep(1400); // cdknya 5 dtk → 2,5 dtk (presence ack udah cukup buat multi-tick)
    // MOUNT: cek slot mount sekali per connect — ada mount = semua walkTo pakai speed boost
    try { applyMount(p, ((await cli.me()).backpack) || {}); } catch {}
    _lastPresence = p; // utk /status: region & shard aktif
    return p;
  } catch (e) {
    // Tahan-502: Cloudflare kadang down ±10-15 mnt → retry jangan cuma 3x.
    // 6 percobaan dgn backoff 15/30/45/60/75 dtk (total ~3,7 mnt) per phase start;
    // kalau masih gagal, FATAL fase → AUTO lanjut fase berikutnya (budget retry baru).
    // anti-probe: max 2 retry dgn backoff acak 20-40s. Retries beruntun (403/502/40x)
    // keliatan kayak scanning ke server — itu pola yang bikin akun di-flag.
    if (attempt < 2) {
      const wait = 20000 + Math.floor(Math.random() * 20000);
      onEvent && onEvent(`⚠️ connect gagal (${String(e.message).slice(0, 40)}) — retry ${attempt + 1} dalam ${Math.round(wait / 1000)} dtk...`);
      await sleep(wait);
      return connectPresence(cli, onEvent, attempt + 1, forceShard);
    }
    throw e;
  }
}

// pasang level-up watcher: tiap event skill_xp cek level naik → onImportant
function watchLevelUps(p, ctx) {
  if (!ctx || !ctx.onImportant) return;
  const { levelFromTotalXp } = require('../lib/skillXp');
  const last = {};
  const SKILL_KEY = { combat: 'combat', woodcutting: 'woodcutting', mining: 'mining', fishing: 'fishing', cooking: 'cooking' };
  const SKILL_NAMES = Object.keys(SKILL_KEY);
  const checkCap = (skill, lv, lastAll) => {
    // capLevel: batas level per sesi (mis. 5) — stop loop saat skill terkait nyentuh batas
    if (ctx.capLevel != null && SKILL_KEY[skill] && lv >= ctx.capLevel) {
      ctx.onImportant(`🎯 ${skill} capai lvl ${ctx.capLevel} — sesi dihentikan`);
      try { ctx._stop = true; } catch {} // FIX: dulu ctx.stop() cuma getter (_stop gak pernah di-set) — sesi gak pernah beneran berhenti
      try { ctx.stop && ctx.stop(); } catch {}
      // laporan "semua lv 5" — dikirim SEKALI per akun, hanya jika SEMUA skill >= capLevel
      try {
        const snapshot = { ...lastAll, [skill]: lv };
        if (SKILL_NAMES.every((s) => snapshot[s] != null && snapshot[s] >= ctx.capLevel)
            && !ctx._allDoneSent) {
          ctx._allDoneSent = true;
          const row = SKILL_NAMES.map((s) => ['✅ ' + s, 'lvl ' + snapshot[s]]);
          // USER: fase-1 tuntas JANGAN lapor Tele — mining diam. (onImportant dinonaktifkan utk event ini)

        }
      } catch {}
    }
  };
  p.on('skill_xp', (xp) => {
    try {
      for (const [skill, total] of Object.entries(xp || {})) {
        const lv = levelFromTotalXp(total);
        if (last[skill] != null && lv > last[skill]) {
          // ⚠️ capLevel aktif (fase 1): level-up individual TIDAK dilaporkan ke Tele —
          // cuma berhenti pas cap tersentuh. Report ke Tele hanya saat ALL skills >= cap.
          checkCap(skill, lv, last);
        }
        last[skill] = lv;
      }
    } catch {}
  });
}

// ============ PERSIST LOOT (client-authoritative, kunci dari rygroup) ============
// Yield v2026 (dari client resmi, nm()=6 hit per node @lv1): 1 node = 6 barang.
const NODE_YIELD = 6;
async function persistLoot(cli, loot, yld = NODE_YIELD) {
  try {
    const st = await gs.fetchState(cli); const bp = st.backpack; const slots = bp.invSlots || [];
    let put = false;
    for (const s of slots) if (s && s.t === loot) { s.n += yld; put = true; break; }
    if (!put) { const e = slots.findIndex((s) => !s); if (e >= 0) slots[e] = { t: loot, n: yld }; }
    bp[loot] = (Number(bp[loot]) || 0) + yld;
    const r = await gs.pushBackpack(cli, bp, st.stateSeq, []);
    return r?.backpack?.[loot] ?? null;
  } catch (e) { return null; }
}
// Queue serial non-blocking: loop gak nunggu 2.4 dtk save — save jalan di belakang, tetap urut (anti stateSeq race).
let _persistChain = Promise.resolve();
function persistLootAsync(cli, loot, yld = NODE_YIELD) {
  _persistChain = _persistChain.then(() => persistLoot(cli, loot, yld)).catch(() => {});
  return _persistChain;
}
async function flushPersist() { await _persistChain; }

function pickNodeFixed(p, kinds, avoid = null, avoidMs = 45000) {
  const here = { c: Math.round(p.pos.x - tileOff(p.region)), r: Math.round(p.pos.z - tileOff(p.region)) };
  const now = Date.now();
  let b = null, bd = Infinity;
  for (const kind of kinds) {
    for (const n of p.knownNodes(kind)) {
      if (n.seen < now - 600000) continue;
      if (avoid && avoid.has(n.key) && now - avoid.get(n.key) < avoidMs) continue; // baru gagal — tunggu respawn
      const h = n.h | 0, hm = n.hm | 0;
      if (hm > 0 && h >= hm) continue; // wear habis (depleted) — jangan pilih
      const un = n.until | 0;
      if (un > 0 && un < now + 15000) continue; // site expired/marked-old: node despawn — jangan pilih
      const [C, R] = n.key.split(',').map(Number);
      const d = Math.hypot(C - here.c, R - here.r);
      if (d > 0.5 && d < bd) { bd = d; b = n; }
    }
  }
  return b;
}

// ============ ZONA RESOURCE WORLD (dari bundle: rock col 6-12 row 46-53, tree sites col 4-14 row 45-54) ============
const WORLD_ROCK_C = { x: 9 - 30.5, z: 49.5 - 30.5 };   // pusat rock zone (col 9, row 49.5)
const WORLD_TREE_C = { x: 5.5 - 30.5, z: 22.5 - 30.5 }; // cluster tree live (col 3-8, row 19-26)

// Pulangkan player ke zona resource world (dipakai /auto sebelum rock/wood — dari pond/wild/eldergrove).
async function gotoResourceZone(p, onEvent, maxSec = 90, zone = 'rock') {
  // kalau bukan world: keluar via setRegion ke tile portal world yang sesuai
  if (p.region === 'pond') { try { p.setRegion('world', 30.5, 0.5); await sleep(1600); } catch {} }
  if (p.region === 'eldergrove') { try { await p.walkTo(0.5, -24.5, { maxSec: 25 }).catch(() => {}); p.setRegion('world', 0.5, 29.5); await sleep(1600); } catch {} }
  if (/^wild/.test(p.region || '')) { try { p.setRegion('world', NORTH_PORTAL.x, NORTH_PORTAL.z + 1); await sleep(1600); } catch {} }
  if (p.region !== 'world') return false;
  const c = zone === 'tree' ? WORLD_TREE_C : WORLD_ROCK_C;
  await p.walkTo(c.x, c.z, { maxSec }).catch(() => {});
  await sleep(900);
  return p.region === 'world';
}

// offset tile per-region: world -30.5 | pond -19.5 | wild* -24.5
function tileOff(region) {
  if (region === 'mine') return -9.5; // bundle: mineOffX/Z -9.5, peta 20x20 tile
  if (/pond|desert/.test(region || '')) return -19.5;
  if (/^wild/.test(region || '')) return -24.5;
  return -30.5;
}

// ============ SCAN SHARD: cari shard yang node rock-nya HIDUP ============
// Node rock beda per-shard. Kalau zona pond & world dua-duanya steril di shard
// aktif, cek shard lain (s1..s6): connect singkat -> masuk world rock zone ->
// tunggu res_snap -> hitung node rock hidup. Balik daftar {shard, live} + best.
// METODE REPO HOBIKNOCK: spread shard per wallet (KINTARA_FORCE_SHARD). Upgrade: scan lintas zona —
// Kintara = 3 zona (asia/eu/us) dgn base WS beda (as./eu./us.kintara.com), shard s1-s3 per zona.
// Dulu scan cuma s1-s6 di base asia → s4-s6 selalu 404 dan eu/us tidak pernah dicoba.
// PATOKAN USER: scan/shard-hop ASIA SAJA (eu/us = buang waktu + jejak probing antar-region)
const ZONE_BASES = ['wss://as.kintara.com'];
async function scanTargets(cli) {
  // KINTARA_SERVER_IDS dipercayai user: scan HANYA server itu (dari /api/servers — dapat base + shard benar)
  const ids = String(process.env.KINTARA_SERVER_IDS || '').split(',').map((x) => Number(x.trim())).filter(Boolean);
  if (ids.length) {
    try {
      const resp = await cli.servers();
      const list = (resp && resp.servers) || [];
      const t = list.filter((s) => ids.includes(Number(s.id))).map((s) => ({ shard: 's' + s.routeShardId, base: s.wsBaseUrl }));
      if (t.length) return t;
    } catch {}
  }
  // prefer zona dari resolveServer (server pilihan) dulu, lalu zona lain
  try { const srv = await cli.resolveServer(); if (srv?.wsBaseUrl) { const i = ZONE_BASES.indexOf(srv.wsBaseUrl); if (i > 0) { ZONE_BASES.splice(i, 1); ZONE_BASES.unshift(srv.wsBaseUrl); } } } catch {}
  const targets = [];
  for (const base of ZONE_BASES) for (const s of ['s1', 's2', 's3']) targets.push({ shard: s, base });
  return targets;
}
function setZoneBase(cli, base, shard) {
  cli._resolveCache = { ts: Date.now(), value: { id: 0, shardId: shard, wsBaseUrl: base, server: { controllerId: shard } } };
}

// CACHE hasil scan antar fase: kalau scan <10 mnt lalu hasilnya kosong semua, jangan scan ulang
// (6 mnt/fase — scan makan 4-6 mnt penuh = fase hangus percuma). Fase tetap jalan & nunggu respawn.
const SCAN_TTL_MS = 10 * 60000;
let _scanCache = { ts: 0, results: [] };
function scanShardsCached(scanFn, cli, onEvent, stop) {
  if (Date.now() - _scanCache.ts < SCAN_TTL_MS) {
    onEvent(`🛰️ scan ${Math.round((SCAN_TTL_MS - (Date.now() - _scanCache.ts)) / 60000)} mnt lagi (cache: ${_scanCache.results.length ? _scanCache.results.map((x) => `${x.shard}=${x.live}`).join(', ') : 'semua kosong'})`);
    return Promise.resolve(_scanCache.results);
  }
  return scanFn(cli, onEvent, undefined, stop).then((r) => {
    _scanCache = { ts: Date.now(), results: r };
    return r;
  });
}

async function scanShardsForTrees(cli, onEvent, shardList = null, stop = null) {
  const targets = shardList ? shardList.map((s) => ({ shard: s, base: 'wss://as.kintara.com' })) : await scanTargets(cli);
  const results = [];
  for (const t of targets) {
    if (stop && stop()) break;
    await sleep(8000); // JEDA antar shard — connect rapat = Cloudflare 403/502 (rate limit), scan jadi gagal semua
    let p = null;
    try {
      setZoneBase(cli, t.base, t.shard);
      p = await connectPresence(cli, onEvent, 0, t.shard);
      if (String(p.shard || '') !== t.shard) { try { p.close(); } catch {} continue; }
      p.setRegion('world', 30.5, 0.5); await sleep(1200);
      await p.walkTo(5 - 30.5, 22 - 30.5, { maxSec: 30 }).catch(() => {}); // pusat cluster tree world
      p.nodes = new Map();
      let wn = 0; while (!(p.nodes && [...p.nodes.values()].some((n) => n.kind === 'tree')) && wn < 8000) { await sleep(500); wn += 500; }
      await sleep(900);
      const live = p.knownNodes('tree').length;
      results.push({ shard: t.shard, base: t.base, live });
      onEvent(`🛰️ ${t.base.replace('wss://', '').split('.')[0]}/${t.shard}: tree=${live}`);
      try { p.close(); } catch {}
      // ketemu shard rame → berhenti scan, langsung pakai ini (hemat waktu sesi)
      if (live >= 3) { results.sort((a, b) => b.live - a.live); return results; }
    } catch (e) { try { p && p.close(); } catch {} results.push({ shard: t.shard, base: t.base, live: 0, err: e.message.slice(0, 30) }); }
  }
  results.sort((a, b) => b.live - a.live);
  return results;
}

// Node rock beda per-shard. Kalau zona pond & world dua-duanya steril di shard
// aktif, cek shard lain (s1..s6): connect singkat -> masuk world rock zone ->
// tunggu res_snap -> hitung node rock hidup. Balik daftar {shard, live} + best.
async function scanShardsForRocks(cli, onEvent, shardList = null, stop = null) {
  const targets = shardList ? shardList.map((s) => ({ shard: s, base: 'wss://as.kintara.com' })) : await scanTargets(cli);
  const results = [];
  for (const t of targets) {
    if (stop && stop()) break; // /stop saat scan shard — jangan lanjut shard berikutnya
    await sleep(8000); // jeda antar shard (anti rate-limit Cloudflare)
    let p = null;
    try {
      setZoneBase(cli, t.base, t.shard);
      p = await connectPresence(cli, onEvent, 0, t.shard);
      if (String(p.shard || '') !== t.shard) { try { p.close(); } catch {} continue; } // connect nyasar — skip
      p.setRegion('world', 30.5, 0.5); await sleep(1200);
      await p.walkTo(9 - 30.5, 49.5 - 30.5, { maxSec: 30 }).catch(() => {}); // pusat zona rock world
      p.nodes = new Map(); // reset biar murni snap shard ini
      let wn = 0; while (!(p.nodes && [...p.nodes.values()].some((n) => n.kind === 'rock')) && wn < 10000) { await sleep(500); wn += 500; }
      await sleep(900);
      const live = p.knownNodes('rock').filter((n) => {
        const h = n.h | 0, hm = n.hm | 0;
        if (hm > 0 && h >= hm) return false;
        if (n.until > 0 && n.until < Date.now() + 15000) return false;
        return (n.seen || 0) > Date.now() - 300000;
      }).length;
      results.push({ shard: t.shard, base: t.base, live });
      onEvent(`📡 ${t.base.replace('wss://', '').split('.')[0]}/${t.shard}: ${live} node rock hidup`);
      try { p.close(); } catch {}
      if (live >= 5) { results.sort((a, b) => b.live - a.live); return results; } // shard rame — berhenti scan
    } catch (e) {
      onEvent(`📡 ${t.base.replace('wss://', '').split('.')[0]}/${t.shard}: skip (${String(e.message).slice(0, 30)})`);
      try { p && p.close(); } catch {}
    }
  }
  results.sort((a, b) => b.live - a.live);
  return results;
}

// ── keluar pond ke WORLD dengan pola terbukti: setRegion langsung (bukan walkTo) ──
// walkTo koordinat world dari pond = nyasar (region beda) → masak selalu gagal.
async function exitPondToWorld(p, onEvent, tx, tz) {
  if (p.region === 'pond') {
    try { p.setRegion('world', 30.5, 0.5); } catch {}
    let w = 0; while (p.region !== 'world' && w < 8000) { await sleep(650); w += 1000; }
  }
  if (p.region === 'world') {
    await p.walkTo(tx, tz, { maxSec: 14 }).catch(() => {});
    await ssleep(800);
  }
  return p.region === 'world';
}

// Masuk Pond (pola runFish TERBUKTI): jalan ke portal world (30.5,0.5) → setRegion pond (-18.5,0.5).
// Return true kalau region === 'pond'.
async function gotoPond(p, onEvent, maxSec = 90) {
  if (p.region === 'pond') return true;
  onEvent && onEvent('🚶 ke Pond (portal timur)...');
  if (p.region !== 'world') {
    // dari region lain: pulang dulu ke world lewat portal masing-masing
    if (p.region === 'eldergrove') { try { await p.walkTo(0.5, -24.5, { maxSec: 25 }).catch(() => {}); p.setRegion('world', 0.5, 29.5); await sleep(1600); } catch {} }
    if (/^wild/.test(p.region || '')) { try { p.setRegion('world', NORTH_PORTAL.x, NORTH_PORTAL.z + 1); await sleep(1600); } catch {} }
    if (p.region !== 'world') return false;
  }
  try { await p.walkTo(30.5, 0.5, { maxSec }).catch(() => {}); } catch {}
  await sleep(800);
  if (Math.abs(p.pos.x - 30.5) > 2 || Math.abs(p.pos.z - 0.5) > 2) {
    try { p.setRegion('world', 30.5, 0.5); await sleep(1100); } catch {}
  }
  try { p.setRegion('pond', -18.5, 0.5); } catch {}
  let w = 0;
  while (p.region !== 'pond' && w < 20000) { await sleep(650); w += 1000; }
  if (p.region === 'pond') { await sleep(1100); }
  return p.region === 'pond';
}

// ============ /rock — panen stone+coal (pace manusia: ~15 node/mnt) ============
async function runRock(ctx) {
  const { cli, stop, onEvent } = ctx;
  // mode: 'any' (default, stone+coal) | 'stone' (skip node coal) | 'coal' (HANYA node coal)
  const mode = ctx.mode || 'any';
  // zone: 'world' (default, zona rock lama) | 'pond' (ZONA BARU — node lebih rapat, respawn cepat)
  let zone = ctx.zone || 'pond'; const zone0 = zone; // zone dinamis: auto pindah pond↔world saat steril
  let emptyRotas = 0, sterilityCount = 0; // penghitung area kosong → trigger pindah zona/shard
  const wantCoal = mode === 'coal';
  const skipCoal = mode === 'stone';
  onEvent(`⛏️ Mulai panen ${mode === 'coal' ? 'COAL (khusus node coal)' : mode === 'stone' ? 'STONE (skip node coal)' : 'stone+coal'}${zone === 'pond' ? ' di POND 🎣' : ''}...`);
  const p = await connectPresence(cli, onEvent);
  watchLevelUps(p, ctx); // notif LEVEL UP ke chat
  try { p.equip('tool_pickaxe'); } catch {} // human-like: bawa pickaxe pas mining
  // MODE WHISPERWOOD: mining rock (stone/coal) TAPI di peta Whisperwood (eldergrove)
  if (zone === 'whisperwood') {
    onEvent('🌲⛏️ mode ROCK di WHISPERWOOD — mining stone/coal di peta eldergrove...');
    const EG_PORTAL = { x: 0.5, z: 30.5 };
    const EG_SPAWN = { x: 0.5, z: -23.5 };
    if (p.region !== 'world') { try { p.setRegion('world', 30.5, 0.5); await sleep(1600); } catch {} }
    try { await p.walkTo(EG_PORTAL.x, EG_PORTAL.z, { maxSec: 45 }); } catch {}
    if (p.region !== 'eldergrove') { try { p.setRegion('eldergrove', EG_SPAWN.x, EG_SPAWN.z); } catch {} }
    for (let i = 0; i < 15 && p.region !== 'eldergrove'; i++) await ssleep(1000);
    if (p.region !== 'eldergrove') { onEvent('⚠️ gagal masuk Whisperwood — fallback POND'); }
    else onEvent('🌲 masuk Whisperwood ✓ — cari node rock...');
  } else if (zone === 'pond') {
    // masuk pond dulu (pola runFish) — node pond rapat & respawn deras
    if (!(await gotoPond(p, onEvent))) {
      onEvent('⚠️ gagal masuk pond — fallback ke zona rock world');
      if (!(await gotoResourceZone(p, onEvent))) onEvent(`⚠️ belum di zona rock (region=${p.region}) — coba node sekitar`);
    }
  } else if (!(await gotoResourceZone(p, onEvent))) onEvent(`⚠️ belum di zona rock (region=${p.region}) — coba node sekitar`);
  // tunggu res_snap ngisi node (pond butuh beberapa detik)
  let waitN = 0;
  while (!(p.nodes && [...p.nodes.values()].some((n) => n.kind === 'rock')) && waitN < 20000) { await sleep(650); waitN += 1000; }
  // Waypoint rotasi POND — 12 titik (tambah 2 biar rotasi lebih rapat, kurangi waktu jalan kosong)
  const POND_WP = [[4,-2],[8,0],[12,4],[6,8],[0,10],[-6,8],[-10,4],[-8,0],[-4,-2],[2,-4],[8,-6],[14,2]];
  let wpIdx = 0, skipStreak = 0, felledSinceMove = 0;
  // ---- AUTO-BANK: inventory stone+coal >= threshold → jalan ke bank, deposit semua, balik mining ----
  const AUTOBANK_MIN = ctx.autoBankMin || 10000; // total stone+coal di inv sebelum trigger
  let lastBankAt = 0, nextBankCheck = 0; // cooldown 10 mnt antar pengecekan inv
  const invTotals = async () => {
    try { const me = await cli.me(); const bp = (me || {}).backpack || {};
      return { stone: Number(bp.stone) || 0, coal: Number(bp.coal) || 0, wood: Number(bp.wood) || 0 };
    } catch { return null; }
  };
  const autoBank = async () => {
    const inv = await invTotals(); if (!inv) return false;
    if (inv.stone + inv.coal < AUTOBANK_MIN) return false;
    onEvent(`🏦 inv penuh (stone=${inv.stone} coal=${inv.coal} ≥ ${AUTOBANK_MIN}) — jalan ke bank...`);
    const now = Date.now();
    try {
      if (p.region === 'pond') await gotoResourceZone(p, onEvent, 60, 'rock'); // keluar pond dulu
      await p.walkTo(bank.BANK_WORLD.x, bank.BANK_WORLD.z, { maxSec: 60 });
      const r = await bank.depositAll(cli, ['stone', 'coal', 'wood', 'metal']);
      if (r.moved && r.moved.length) onEvent(`🏦 banked: ${r.moved.join(', ')}`);
      else onEvent('🏦 bank: tidak ada yang pindah');
      lastBankAt = now;
      return true;
    } catch (e) { onEvent(`⚠️ auto-bank gagal: ${String(e.message).slice(0, 60)}`); return false; }
  };

  const dead = new Map(); // key -> ts blacklist
  let stone = 0, coal = 0, metal = 0, fails = 0, skips = 0;
  let lastFelledAt = Date.now(); // hotfix stuck: ts terakhir sukses panen
  while (!stop()) {
    ctx._lastBeat = Date.now(); // heartbeat mining
    const OFF = tileOff(p.region); // offset live — region bisa berubah pas reconnect
    let tgt = pickNodeFixed(p, ['rock'], dead);
    // filter sesuai mode
    if (tgt && skipCoal && tgt.hasCoal && !tgt.hasMetal) { // node coal murni — buang, tapi jangan blacklist (bisa dipanen mode lain)
      dead.set(tgt.key, Date.now()); skips++; tgt = null; let alt = pickNodeFixed(p, ['rock'], dead);
      while (alt && skipCoal && alt.hasCoal && !alt.hasMetal) { dead.set(alt.key, Date.now()); skips++; alt = pickNodeFixed(p, ['rock'], dead); }
      tgt = alt;
    }
    if (tgt && wantCoal && !tgt.hasCoal) { // mode coal: node bukan coal → blacklist sementara, cari node coal
      dead.set(tgt.key, Date.now()); skips++;
      const cands = [...p.knownNodes('rock')].filter((n) => n.hasCoal && !dead.has(n.key) && (n.seen || 0) > Date.now() - 600000);
      const me = { c: Math.round(p.pos.x - OFF), r: Math.round(p.pos.z - OFF) };
      if (cands.length) {
        cands.sort((a, b) => Math.hypot((a.key.split(',')[0] | 0) - me.c, (a.key.split(',')[1] | 0) - me.r) - Math.hypot((b.key.split(',')[0] | 0) - me.c, (b.key.split(',')[1] | 0) - me.r));
        tgt = cands[0];
      } else tgt = null;
    }
    if (!tgt) {
      // ROTASI AREA: gak ada node hidup sekitar sini → jalan ke waypoint pond berikutnya (jangan muter di tempat)
      if (zone === 'pond') {
        skipStreak++;
        if (skipStreak >= 3 || felledSinceMove === 0) {
          const wp = POND_WP[wpIdx % POND_WP.length]; wpIdx++;
          emptyRotas++; // tiap rotasi habisnya area = sinyal area steril
          onEvent(`🔄 area habis — rotasi ke titik ${wp[0]},${wp[1]}...`);
          await p.walkTo(wp[0], wp[1], { maxSec: 20 }).catch(() => {});
          await ssleep(rnd(500, 1000)); skipStreak = 0; felledSinceMove = 0;
          let wn = 0; while (!(p.nodes && [...p.nodes.values()].some((n) => n.kind === 'rock')) && wn < 8000) { await sleep(650); wn += 1000; }
          // AREA STERIL: 2x putaran waypoint penuh (24 rotasi) tanpa 1 pun felled → PINDAH ZONA otomatis
          if (emptyRotas >= POND_WP.length * 2 && felledSinceMove === 0) {
            emptyRotas = 0; sterilityCount++;
            dead.clear(); // blacklist node zona lama gak boleh ikut ke zona baru
            const target = ctx.lockZone ? zone : (zone === 'pond' ? 'world' : 'pond'); // lockZone: tetap di zona ini, jangan pindah
            onEvent(`🧭 zona ${zone} steril (${sterilityCount}x) — pindah ke ${target === 'pond' ? 'POND' : 'zona rock WORLD'}...`);
            let moved = false;
            if (target === 'pond') moved = await gotoPond(p, onEvent);
            else moved = await gotoResourceZone(p, onEvent);
            if (moved) zone = target; // FIX: sinkronkan var zone dgn region aktual (bug: muter WP pond di world)
            else { // gagal masuk zona target → tetap di zona lama, coba lagi nanti
              onEvent(`⚠️ gagal pindah ke ${target} — tetap di ${zone}`);
            }
            let wn2 = 0; while (!(p.nodes && [...p.nodes.values()].some((n) => n.kind === 'rock')) && wn2 < 5000) { await sleep(650); wn2 += 500; }
            // HOTFIX hang: kalau setelah pindah zona masih tak ada node & presence mati → scan shard langsung
            if (!(p.nodes && [...p.nodes.values()].some((n) => n.kind === 'rock')) && sterilityCount >= 1) {
              onEvent('🛰️ node kosong pasca pindah zona — scan shard langsung...');
              try { p.close(); } catch {}
              try {
                const scan = await Promise.race([
                  scanShardsCached(scanShardsForRocks, cli, onEvent, stop),
                  sleep(120000).then(() => null),
                ]);
                if (scan) {
                  const best = scan.find((x) => x.live >= 3);
                  onEvent(`🛰️ hasil scan: ${scan.map((x) => `${x.base.replace('wss://','').split('.')[0]}/${x.shard}=${x.live}`).join(', ')}`);
                  if (best) {
                    onEvent(`🛰️ pindah ${best.base.replace('wss://','').split('.')[0]}/${best.shard} (${best.live} node hidup)`);
                    setZoneBase(cli, best.base, best.shard);
                    const pn = await Promise.race([connectPresence(cli, onEvent, 0, best.shard), sleep(30000).then(()=>null)]);
                    if (pn) {
                      Object.assign(p, pn);
                      dead.clear(); emptyRotas = 0; skipStreak = 0; felledSinceMove = 0;
                      if (ctx.lockZone ? p.region !== 'world' : p.region !== 'pond') { if (ctx.lockZone) await gotoResourceZone(p, onEvent).catch(()=>{}); else await gotoPond(p, onEvent).catch(()=>{}); }
                    }
                  }
                }
              } catch(e) { onEvent(`scan shard err: ${e.message.slice(0,50)}`); }
            }
            // DUA ZONA STERIL BERUNTUN (pond habis, world habis) → SCAN SEMUA SHARD, reconnect ke yang paling deras
            if (sterilityCount % 2 === 0 && fails >= 40 && felledSinceMove === 0) {
              onEvent('🛰️ dua zona steril — scan shard buat node rock hidup...');
              try { p.close(); } catch {} // tutup sesi lama dulu — jangan 2 sesi 1 akun pas scan
              const scan = await scanShardsCached(scanShardsForRocks, cli, onEvent, stop);
              const best = scan.find((x) => x.live >= 3);
              onEvent(`🛰️ hasil scan: ${scan.map((x) => `${x.base.replace('wss://','').split('.')[0]}/${x.shard}=${x.live}`).join(', ')}`);
              if (best) {
                onEvent(`🛰️ pindah ${best.base.replace('wss://','').split('.')[0]}/${best.shard} (${best.live} node hidup) — reconnect...`);
                try { p.close(); } catch {}
                setZoneBase(cli, best.base, best.shard);
                const pn = await connectPresence(cli, onEvent, 0, best.shard);
                Object.assign(p, pn);
                dead.clear(); emptyRotas = 0; skipStreak = 0; felledSinceMove = 0;
                if (ctx.lockZone) { await gotoResourceZone(p, onEvent); } else { await gotoPond(p, onEvent); } // lockZone: world; else pond dulu
                let wn3 = 0; while (!(p.nodes && [...p.nodes.values()].some((n) => n.kind === 'rock')) && wn3 < 15000) { await sleep(650); wn3 += 1000; }
                if (!(p.nodes && [...p.nodes.values()].some((n) => n.kind === 'rock'))) { // pond kosong di shard baru → world
                  if (await gotoResourceZone(p, onEvent)) zone = 'world';
                  let wn4 = 0; while (!(p.nodes && [...p.nodes.values()].some((n) => n.kind === 'rock')) && wn4 < 10000) { await sleep(650); wn4 += 1000; }
                }
              } else {
                // breather 90 dtk → 9x (10 dtk + cek /stop) — /stop gak perlu nunggu 90 dtk
                onEvent('🛰️ semua shard steril — breather 90 dtk nunggu respawn (/stop responsif)...');
                for (let b = 0; b < 9 && !stop(); b++) await sleep(10000);
              }
            }
          }
          continue;
        }
      }
      if (dead.size) { dead.clear(); onEvent(`♻️ blacklist reset — cari node respawn${skips ? ` (${skips} skip mode ${mode})` : ''}`); skips = 0; }
      await ssleep(rnd(400, 800)); continue; // dipangkas
    }
    emptyRotas = 0; // node ketemu → area ada isi, reset penghitung steril
    // jalan dulu ke samping node (realistis, kaya orang) — jarak pendek karena pilih terdekat
    const [C, R] = tgt.key.split(',').map(Number);
    const dstx = C + OFF, dstz = (R + 1) + OFF;
    if (Math.abs(p.pos.x - dstx) > 0.6 || Math.abs(p.pos.z - dstz) > 0.6) {
      await p.walkTo(dstx, dstz, { maxSec: Math.min(12, 2 + Math.hypot(p.pos.x - dstx, p.pos.z - dstz) / 2) }).catch(() => {});
    }
    const res = await p.harvestNodeV2('rock', tgt.key, !!tgt.hasCoal, !!tgt.hasMetal, { maxSec: 10 });
    if (res.felled) {
      const loot = res.loot || 'stone';
      const y = res.yield || NODE_YIELD; // v2026: amt dari server (random), fallback 6
      persistLootAsync(cli, loot, y);
      if (loot === 'stone') stone += y; else if (loot === 'coal') coal += y; else metal += y;
      ctx.bump('felled'); ctx.bump(loot === 'stone' ? 'stone' : loot === 'coal' ? 'coal' : 'metal');
      onEvent(`✅ rock felled loot=${loot} x${y} (stone+${stone} coal+${coal} metal+${metal})`);
      lastFelledAt = Date.now(); // hotfix stuck: catat panen sukses
      dead.set(tgt.key, Date.now()); // node habis — tunggu respawn
      skipStreak = 0; felledSinceMove++; // panen sukses → reset streak, catat progres sejak rotasi
      await humanPause(); // jeda antar node — humanized long-tail (anti-metronom)
      // AUTO-BANK: cek inv tiap ≥3 jam / counter sesi ≥ threshold — deposit kalau inv stone+coal ≥ 10.000
      const nowB = Date.now();
      if ((stone + coal >= AUTOBANK_MIN || nowB > nextBankCheck)) {
        nextBankCheck = nowB + 10800000; // jangan spam cek — cooldown 3 jam
        if (await autoBank()) {
          const session = { stone, coal };
          onEvent(`⛏️ balik mining — sesi berlanjut (sudah +${session.stone} stone +${session.coal} coal)`);
          // balik ke zona mining
          if (ctx.lockZone) await gotoResourceZone(p, onEvent); else if (!(await gotoPond(p, onEvent))) await gotoResourceZone(p, onEvent);
          let wb = 0; while (!(p.nodes && [...p.nodes.values()].some((n) => n.kind === 'rock')) && wb < 15000) { await sleep(650); wb += 1000; }
        }
      }
    } else {
      fails++; dead.set(tgt.key, Date.now() + (p.region === 'pond' ? 150000 : 0)); // pond: blacklist 2.5 mnt (respawn lambat)
      if (fails % 10 === 1) onEvent(`⚠️ ${fails} node skip (gagal/depleted)`);
      // HOTFIX stuck-harvest: node kelihatan tapi harvest gagal terus (harusnya respawn, server telat sync) →
      // kalau >8 mnt tanpa 1 pun felled, jangan cuma blacklist-reset — scan shard & pindah ke yang deras.
      // v2 (port kintara-bot): gateway error beruntun (502/404) ≥5 → failover INSTAN ke shard sehat.
      if (Date.now() - lastFelledAt > 8 * 60000 && fails % 30 === 0) {
        onEvent('🛰️ >8 mnt zero felled walau node ada — scan shard & pindah...');
        try { p.close(); } catch {}
        try {
          const scan = await Promise.race([
            scanShardsCached(scanShardsForRocks, cli, onEvent, stop),
            sleep(150000).then(() => null),
          ]);
          if (scan && scan.length) {
            onEvent(`🛰️ hasil scan: ${scan.map((x) => `${x.base.replace('wss://','').split('.')[0]}/${x.shard}=${x.live}`).join(', ')}`);
            const best = scan.find((x) => x.live >= 3);
            if (best) {
              setZoneBase(cli, best.base, best.shard);
              const pn = await Promise.race([connectPresence(cli, onEvent, 0, best.shard), sleep(30000).then(()=>null)]);
              if (pn && String(pn.shard || '') === best.shard) {
                Object.assign(p, pn);
                onEvent(`🛰️ pindah shard ${best.shard} OK — lanjut panen`);
              } else { onEvent(`🛰️ pindah shard ${best.shard} gagal — reconnect default`); }
            } else {
              onEvent('🛰️ semua shard kosong — breather 60 dtk');
              for (let b = 0; b < 6 && !stop(); b++) await sleep(10000);
            }
          }
        } catch (e) { onEvent(`scan shard err: ${e.message.slice(0, 50)}`); }
        dead.clear(); fails = 0; lastFelledAt = Date.now(); // reset biar nggak loop trigger
        if (p.region !== 'pond') { await gotoPond(p, onEvent).catch(() => {}); }
        let wr = 0; while (!(p.nodes && [...p.nodes.values()].some((n) => n.kind === 'rock')) && wr < 10000) { await sleep(650); wr += 1000; }
        continue;
      }
      // FAILOVER CEPAT (kintara-bot style): ≥5 gateway error beruntun (502/404/403 di log) →
      // pindah server INSTAN pakai pickHealthyShard — nggak nunggu retry backoff 60-75 dtk berkali-kali.
      // v2: trigger juga kalau stuck >5 mnt walau nggak ada node skip (server dedicated kosong/blokir).
      const stuckNoFelled = Date.now() - lastFelledAt > 5 * 60000;
      if ((fails % 15 === 0 && fails >= 15 && stuckNoFelled) || (stuckNoFelled && fails === 0 && !p.ready)) {
        const skipCur = [String(p.shard || '')];
        const sh = await pickHealthyShard(cli, onEvent, { skipShards: skipCur });
        if (sh && sh !== String(p.shard || '')) {
          onEvent(`♻️ failover cepat: server ${p.shard} bermasalah → coba ${sh} (pickHealthyShard)...`);
          try { p.close(); } catch {}
          const pn = await Promise.race([connectPresence(cli, onEvent, 0, sh), sleep(45000).then(()=>null)]);
          if (pn && String(pn.shard || '') === sh) { // VERIFY: shard baru harus beneran nyambung
            Object.assign(p, pn);
            dead.clear(); skipStreak = 0; felledSinceMove = 0; fails = 0; lastFelledAt = Date.now();
            if (p.region !== 'pond') { await gotoPond(p, onEvent).catch(() => {}); }
            let wf = 0; while (!(p.nodes && [...p.nodes.values()].some((n) => n.kind === 'rock')) && wf < 8000) { await sleep(650); wf += 1000; }
            continue;
          } else {
            // kandidat pertama gagal → coba kandidat berikutnya (skip yg udah dicoba)
            onEvent(`♻️ ${sh} gagal nyambung — cari kandidat lain...`);
            const tried = [...skipCur, sh];
            const sh2 = await pickHealthyShard(cli, onEvent, { skipShards: tried });
            if (sh2) {
              try { p.close(); } catch {}
              const pn2 = await Promise.race([connectPresence(cli, onEvent, 0, sh2), sleep(45000).then(()=>null)]);
              if (pn2 && String(pn2.shard || '') === sh2) {
                Object.assign(p, pn2);
                dead.clear(); skipStreak = 0; felledSinceMove = 0; fails = 0; lastFelledAt = Date.now();
                if (p.region !== 'pond') { await gotoPond(p, onEvent).catch(() => {}); }
                let wg = 0; while (!(p.nodes && [...p.nodes.values()].some((n) => n.kind === 'rock')) && wg < 8000) { await sleep(650); wg += 1000; }
                continue;
              }
            }
            onEvent('♻️ semua kandidat gagal — balik retry di shard asal');
          }
        } else { onEvent('♻️ failover: server sehat nggak ketemu — tetap di sini'); }
        fails = 0; lastFelledAt = Date.now(); // reset biar nggak loop trigger tiap tick
      }
    }
    if (!p.ready) { onEvent('🔌 reconnect...'); try { p.close(); } catch {}
      const pn = await connectPresence(cli, onEvent); Object.assign(p, pn);
      if (zone === 'pond' && p.region !== 'pond') { await gotoPond(p, onEvent); } // masuk pond lagi pasca-reconnect
      let wn = 0; while (!(p.nodes && [...p.nodes.values()].some((n) => n.kind === 'rock')) && wn < 15000) { await sleep(650); wn += 1000; } }
  }
  try { p.close(); } catch {}
  await flushPersist();
  return { stone, coal, metal, fails };
}

// ============ /wood — panen wood ============
async function runWood(ctx) {
  const { cli, stop, onEvent } = ctx;
  // zone: 'pond' (DEFAULT — di pond banyak wood, respawn deras, pola runRock terbukit terbukti) | 'world' (cluster tree lama) | 'whisperwood' (peta eldergrove/Whisperwood)
  let zone = ctx.zone || 'pond';
  if (zone === 'whisperwood') onEvent('🌲 mode WHISPERWOOD — farming wood di eldergrove...');
  else onEvent(`🪓 Mulai panen wood${zone === 'pond' ? ' di POND 🎣' : ''}...`);
  const p = await connectPresence(cli, onEvent);
  watchLevelUps(p, ctx); // notif LEVEL UP ke chat
  try { p.equip('tool_axe'); } catch {} // human-like: bawa axe pas chopping
  const dead = new Map(); // key -> ts blacklist
  let wood = 0, fails = 0;
  const targetWood = ctx.targetWood || 0; // refill potion: auto-berhenti saat bahan cukup (jgn jalan selamanya)
  // Waypoint rotasi: POND = world-coord (persis runRock) | WORLD = tile cluster tree (col 3-8 row 19-26) | WHISPERWOOD = eldergrove grid
  const POND_WP = [[4,-2],[8,0],[12,4],[6,8],[0,10],[-6,8],[-10,4],[-8,0],[-4,-2],[2,-4],[8,-6],[14,2]];
  const TREE_WP = [[4, 20], [7, 20], [8, 23], [6, 25], [3, 25], [5, 22]];
  const WHISPER_WP = [[24,4],[27,6],[29,9],[26,12],[23,14],[21,10],[24,7],[28,13],[22,5],[26,15],[25,8],[29,11]]; // grid eldergrove (col 21-29, row 4-15)
  const WPS = () => zone === 'whisperwood' ? WHISPER_WP : (zone === 'world' ? TREE_WP : POND_WP);
  let wpIdx = 0, emptyTicks = 0, lastEmptyLog = 0, felledSinceMove = 0;
  const hb = ctx.parent || ctx; // refill manual bikin sub-ctx — heartbeat harus balik ke ctx asli (watchdog)
  const waitNodes = async (ms) => { let w = 0; while (!(p.nodes && [...p.nodes.values()].some((n) => n.kind === 'tree')) && w < ms) { await sleep(650); w += 1000; } };
  const gotoZone = async () => {
    if (zone === 'whisperwood') {
      // masuk eldergrove (Whisperwood): portal world col31,row61 → setRegion eldergrove spawn (0.5,-23.5)
      const EG_PORTAL = { x: 0.5, z: 30.5 };
      const EG_SPAWN = { x: 0.5, z: -23.5 };
      if (p.region !== 'world') { try { p.setRegion('world', 30.5, 0.5); await sleep(1600); } catch {} }
      try { await p.walkTo(EG_PORTAL.x, EG_PORTAL.z, { maxSec: 45 }); } catch {}
      if (p.region !== 'eldergrove') { try { p.setRegion('eldergrove', EG_SPAWN.x, EG_SPAWN.z); } catch {} }
      for (let i = 0; i < 15 && p.region !== 'eldergrove'; i++) await ssleep(1000);
      if (p.region !== 'eldergrove') { onEvent('⚠️ gagal masuk Whisperwood — fallback POND'); zone = 'pond'; return; }
      onEvent('🌲 masuk Whisperwood ✓');
      // geser ke tengah grid waypoint (col 25, row 9 → world coord)
      const off = tileOff('eldergrove');
      await p.walkTo(25 + off, 9 + off, { maxSec: 30 }).catch(() => {});
      await waitNodes(12000);
      return;
    }
    if (zone === 'pond') {
      if (p.region !== 'world' && p.region !== 'pond') await gotoResourceZone(p, onEvent, 60, 'rock'); // dari wild/eldergrove: pulang dulu
      if (!(await gotoPond(p, onEvent))) {
        onEvent('⚠️ gagal masuk pond — fallback cluster tree WORLD');
        zone = 'world';
        await gotoResourceZone(p, onEvent, 90, 'tree');
      }
    } else if (!(await gotoResourceZone(p, onEvent, 90, 'tree'))) onEvent(`⚠️ belum di zona tree (region=${p.region}) — coba node sekitar`);
    await waitNodes(12000); // tunggu res_snap ngisi node
  };
  await gotoZone();
  while (!stop() && !(targetWood && wood >= targetWood)) {
    hb._lastBeat = Date.now(); // heartbeat: loop hidup meski area kosong — watchdog jangan bunuh
    const OFF = tileOff(p.region); // offset live — region bisa berubah pas reconnect (pond -19.5 | world -30.5)
    const tgt = pickNodeFixed(p, ['tree'], dead);
    if (!tgt) {
      const known = p.knownNodes('tree').length;
      if (Date.now() - lastEmptyLog > 60000) { lastEmptyLog = Date.now(); onEvent(`⏳ 0 node tree di ${zone === 'pond' ? 'POND' : 'world'} (${known} terlihat — respawn/rotasi)...`); }
      await ssleep(rnd(1200, 2000));
      emptyTicks++;
      // QUICK-ESCAPE: POND semua tree-nya depleted (terlihat tapi gak pickable) 20 tick (~45 dtk)
      // → langsung fallback ke cluster tree WORLD. Jangan nunggu siklus steril penuh (~20 mnt) —
      // dgn sesi auto 6 mnt, bot habis umur sebelum sempat pindah.
      if (zone === 'pond' && emptyTicks >= 20 && !pickNodeFixed(p, ['tree'], dead) && !stop()) {
        onEvent('🧭 POND tree depleted — pindah ke cluster tree WORLD');
        zone = 'world';
        try { await gotoResourceZone(p, onEvent, 60, 'tree'); } catch {}
        await waitNodes(12000);
        continue;
      }
      const WP = WPS();
      // STERIL: >1 putaran waypoint penuh tanpa 1 pun felled → rotasi ulang waypoint.
      // ATURAN USER (26 Sep): SEMUA farming TETAP DI POND — tidak pindah-pindah zona,
      // kecuali fish yang butuh bait (itu otomatis ke Whisperwood bunuh ayam).
      if (emptyTicks >= (WP.length + 1) * 8 && felledSinceMove === 0) {
        emptyTicks = 0; dead.clear(); felledSinceMove = 0;
        if (zone === 'whisperwood') { onEvent('🧭 Whisperwood steril — rotasi ulang grid...'); await gotoZone(); continue; }
        onEvent(`🧭 area POND steril — rotasi ulang waypoint (tetap di POND, aturan user)...`);
        await gotoZone();
        // SHARD-HOP: zona tetap steril (pond & world kosong di shard ini) → scan shard lain, pindah ke yang ada tree
        try {
        // STERIL = TIDAK ADA TREE YANG BISA DITEBANG (pickNodeFixed) — node depleted tetap terlihat
        // tapi gak pickable; dulu dianggap "ada isi" → bot macet 1,5 jam muter di POND kosong.
        const stillEmpty = !pickNodeFixed(p, ['tree'], dead);
          if (stillEmpty && !stop()) {
            onEvent('🛰️ POND & world kosong di shard ini — scan shard buat node tree...');
            try { p.close(); } catch {}
            
            const scan = await Promise.race([scanShardsCached(scanShardsForTrees, cli, onEvent, stop), sleep(90000).then(() => null)]);
            if (scan && scan.length) {
              onEvent(`🛰️ hasil scan: ${scan.map((x) => `${x.base.replace('wss://','').split('.')[0]}/${x.shard}=${x.live}`).join(', ')}`);
              const best = scan.find((x) => x.live >= 1);
              if (best) {
                onEvent(`🛰️ pindah ${best.base.replace('wss://','').split('.')[0]}/${best.shard} (${best.live} tree hidup)`);
                // RETRY 3x dgn jeda — 1x gagal (502 sesaat) jangan langsung nyerah
                let pn = null;
                for (let a = 0; a < 3 && !pn && !stop(); a++) {
                  if (a) await sleep(20000);
                  setZoneBase(cli, best.base, best.shard);
                  pn = await Promise.race([connectPresence(cli, onEvent, 0, best.shard), sleep(20000).then(() => null)]);
                }
                if (pn) { Object.assign(p, pn); await gotoZone(); continue; }
              }
            }
            // FALLBACK: shard-hop gagal/gak ada shard ber-tree → keluar dari POND ke cluster tree WORLD.
            // (POND memang bisa steril total — jangan macet di zona kosong selamanya)
            if (zone === 'pond' && !stop()) {
              onEvent('🧭 POND steril & shard-hop gagal — fallback ke cluster tree WORLD');
              zone = 'world';
              try { await gotoResourceZone(p, onEvent, 90, 'tree'); } catch {}
              await waitNodes(12000);
              continue;
            }
            if (zone === 'world' && !stop()) {
              onEvent('🧭 WORLD steril & shard-hop gagal — fallback ke WHISPERWOOD (eldergrove)');
              zone = 'whisperwood';
              try { await gotoZone(); } catch {}
              await waitNodes(12000);
              continue;
            }
          }
        } catch (e) { onEvent(`scan shard err: ${String(e.message).slice(0, 50)}`); }
        continue;
      }
      if (emptyTicks % 8 === 0) { // tiap 8 tick kosong → geser waypoint
        felledSinceMove = 0;
        if (zone === 'whisperwood' && p.region !== 'eldergrove') { await gotoZone(); continue; }
        if (zone === 'pond' && p.region !== 'pond') { await gotoPond(p, onEvent); await waitNodes(8000); continue; }
        if (zone === 'world' && p.region !== 'world') { await gotoResourceZone(p, onEvent, 60, 'tree'); await waitNodes(8000); continue; }
        const wp = WP[wpIdx % WP.length]; wpIdx++;
        onEvent(`🔄 area kosong — geser ke ${wp[0]},${wp[1]}...`);
        const off0 = tileOff(p.region);
        await p.walkTo(wp[0] + off0, wp[1] + off0, { maxSec: 20 }).catch(() => {});
        await ssleep(900);
        await waitNodes(8000);
        if (dead.size) dead.clear(); // blacklist gak boleh ikut ke titik baru
      }
      continue;
    }
    emptyTicks = 0; // node ketemu → area ada isi, reset siklus rotasi
    // jalan ke samping node (jarak pendek — pickNodeFixed pilih terdekat)
    const [C, R] = tgt.key.split(',').map(Number);
    const dstx = C + OFF, dstz = (R + 1) + OFF;
    if (Math.abs(p.pos.x - dstx) > 0.6 || Math.abs(p.pos.z - dstz) > 0.6) {
      await p.walkTo(dstx, dstz, { maxSec: Math.min(12, 2 + Math.hypot(p.pos.x - dstx, p.pos.z - dstz) / 2) }).catch(() => {});
    }
    const res = await p.harvestNodeV2('tree', tgt.key, false, false, { maxSec: 8 });
    if (res.felled) {
      const y = res.yield || NODE_YIELD; // v2026: amt dari server (random)
      persistLootAsync(cli, 'wood', y);
      wood += y;
      ctx.bump('felled'); ctx.bump('wood');
      felledSinceMove++;
      // HARD CAP F1: cek level langsung ke server tiap 10 node — event skill_xp
      // kadang gak fire, jadi cap 5 bisa kelewatan (kasus Gracee wood lv10)
      if (felledSinceMove % 10 === 0 && ctx.capLevel != null) {
        try {
          const { levelFromTotalXp } = require('../lib/skillXp');
          const st = await cli.playerStats(cli.player.id).catch(() => null);
          const lvNow = st ? levelFromTotalXp((st.skillXp || {}).woodcutting || 0) : 0;
          if (lvNow >= ctx.capLevel) {
            onEvent(`🎯 wood capai lvl ${lvNow} ≥ ${ctx.capLevel} (server check) — sesi dihentikan`);
            break;
          }
        } catch {}
      }
      onEvent(`✅ tree felled (wood+${wood})`);
      dead.set(tgt.key, Date.now());
      await humanPause(); // humanized long-tail (dulu 200-600ms = pola metronom)
    } else {
      fails++; dead.set(tgt.key, Date.now() + (p.region === 'pond' ? 150000 : 0)); // pond: blacklist 2.5 mnt (pola runRock)
      if (fails % 10 === 1) onEvent(`⚠️ ${fails} node skip (gagal/depleted)`);
    }
    if (!p.ready) { onEvent('🔌 reconnect...');
      try { p.close(); } catch {}
      const pn = await connectPresence(cli, onEvent); Object.assign(p, pn);
      if (zone === 'pond' && p.region !== 'pond') { await gotoPond(p, onEvent); await waitNodes(12000); } // masuk pond lagi pasca-reconnect
    }
  }
  if (targetWood && wood >= targetWood) onEvent(`🎯 wood ${wood}/${targetWood} — cukup buat potion, selesai panen`);
  try { p.close(); } catch {}
  await flushPersist();
  return { wood, fails };
}

// ============ /combat — zombie (Wilderness) ============
const MAIN_OFF = -30.5;
const NORTH_PORTAL = { x: 30 - 30.5, z: 0 - 30.5 };
const WILD_OFF = -24.5;
const SAFE_CAMP = { col: 25, row: 47 };
const wildWorld = (col, row) => ({ x: col + WILD_OFF, z: row + WILD_OFF });
const SWING_CD = Math.round(1500 / SPEED); // 1500ms @1x — dipercepat SPEED
const ZOMBIE_LIVES = 5;
// pond layout (global — dipakai runFish & doFishQuest)
const ROAST = { x: -14.5, z: -12.5 }; // roast fire utk cook fish

async function refreshPotions(cli) {
  const me = await cli.me(); const bp = me.backpack || {};
  return { health: Number(bp.potion_health) || 0, shield: Number(bp.potion_shield) || 0 };
}

// ============ GEAR: alat starter gratis ulang via grant-tool (server ngasih terus) ============
// MATI = pedang+beliung+gancu ilang. Sebelum masuk wild lagi: cek & grant yang kurang.
const GEAR_SET = ['wild_sword', 'tool_axe', 'tool_pickaxe', 'tool_fishing_rod'];
async function ensureGear(cli, onEvent) {
  const me = await cli.me(); const bp = me.backpack || {};
  const have = new Set([...(bp.hotbar || []), ...(bp.invSlots || [])].filter(Boolean).map((s) => s.t));
  const got = [];
  for (const g of GEAR_SET) {
    if (have.has(g)) continue;
    try {
      const r = await cli.grantTool(g);
      if (r && r.ok !== false) { got.push(g); onEvent(`🧰 ambil alat: ${g} ✅`); }
      else onEvent(`🧰 grant ${g}: ${r && r.error || 'gagal'}`);
    } catch (e) { onEvent(`🧰 grant ${g} err: ${String(e.message).slice(0, 40)}`); }
  }
  const me2 = await cli.me(); const bp2 = me2.backpack || {};
  const have2 = new Set([...(bp2.hotbar || []), ...(bp2.invSlots || [])].filter(Boolean).map((s) => s.t));
  return { ok: have2.has('wild_sword'), got, have: [...have2].filter((t) => GEAR_SET.includes(t)) };
}

async function ensureCombatSupplies(cli, onEvent) {
  // resep BARU (v2026): health=60 wood, shield=50 stone — beda dr repo lama (6 wood/5 stone)
  const TARGET_H = 6, TARGET_S = 2;
  const COST_H_WOOD = 60, COST_S_STONE = 50;
  const bankCount = (bp, t) => { const s = (bp.bankSlots||[]).find((s) => s && s.t === t); return s ? Number(s.n)||0 : 0; };
  const me = await cli.me(); const bp = me.backpack || {};
  let health = Number(bp.potion_health) || 0, shield = Number(bp.potion_shield) || 0;
  const needH = Math.max(0, TARGET_H - health), needS = Math.max(0, TARGET_S - shield);
  const needWood = needH * COST_H_WOOD, needStone = needS * COST_S_STONE;
  const invWood = (bp.wood||0), invStone = (bp.stone||0);
  onEvent(`🧪 potion: health=${health}/${TARGET_H} shield=${shield}/${TARGET_S} | inv wood=${invWood} stone=${invStone} (bank wood=${bankCount(bp,'wood')} stone=${bankCount(bp,'stone')})`);
  // tarik bahan dari bank kalau kurang (server baru: bahan harus di backpack)
  const shortWood = Math.max(0, needWood - invWood), shortStone = Math.max(0, needStone - invStone);
  if (shortWood > 0 || shortStone > 0) {
    const r = await bank.withdraw(cli, {
      wood: Math.max(0, needWood - invWood),
      stone: Math.max(0, needStone - invStone),
    });
    if (r.moved && r.moved.length) onEvent(`📤 withdraw utk potion: ${r.moved.join(',')}`);
  }
  const buy = async (type, need) => {
    let bought = 0;
    for (let i = 0; i < need; i++) {
      try {
        const r = await cli.alchemistPotionBuy(type, 1);
        if (r && r.ok !== false && !r.error) { bought++; continue; }
        onEvent(`🧪 beli ${type} stop: ${r?.error || 'rejected'}`);
        break;
      } catch (e) { onEvent(`🧪 beli ${type} err: ${String(e.message).slice(0,40)}`); break; }
    }
    return bought;
  };
  if (needH > 0) health += await buy('potion_health', needH);
  if (needS > 0) shield += await buy('potion_shield', needS);
  onEvent(`🧪 stok final: health=${health} shield=${shield}`);
  // guard ekonomi: health potion = nyawa di wild. Kalau health=0 & wood kurang buat beli
  // → jangan masuk wild (gak akan dapet kill, cuma jadi bulu-bulu zombie).
  if (health === 0 && needH > 0) {
    onEvent(`🛑 health potion 0 (butuh ${needH * COST_H_WOOD} wood, kurang) — combat dibatalkan biar gak bunuh diri. Panen /wood dulu.`);
    return { health, shield, fatal: true };
  }
  return { health, shield };
}

async function tryPotion(cli, p, type, pot) {
  const now = Date.now();
  if (now - (tryPotion._t || 0) < 2500) return false;
  if (type === 'potion_health' && pot.health <= 0) return false;
  if (type === 'potion_shield' && pot.shield <= 0) return false;
  tryPotion._t = now;
  try {
    const r = await cli.consumePotion(type);
    if (r && r.ok !== false && !r.error) {
      if (type === 'potion_health') { pot.health--; p.hp = Math.min(100, (p.hp|0) + 30); try { await cli.saveHp(p.hp); } catch {} } // resep baru: 30 HP/3 ticks
      else { pot.shield--; p.shield = 5; }
      return true;
    }
  } catch {}
  return false;
}

async function survival(cli, p, pot, onEvent) {
  const hp = p.hp | 0;
  if (hp <= 0) return 'dead';
  if (hp <= 22) {
    if (pot.health <= 0 && pot.shield <= 0) { onEvent(`🩸 HP ${hp} kritis & potion habis — retreat`); return 'retreat'; }
    return 'retreat';
  }
  if (hp <= 28 && pot.shield > 0 && (p.shield|0) <= 0) await tryPotion(cli, p, 'potion_shield', pot);
  if (hp <= 45 && pot.health > 0) await tryPotion(cli, p, 'potion_health', pot);
  return 'ok';
}

async function retreatHeal(cli, p, pot, onEvent) {
  const sc = wildWorld(SAFE_CAMP.col, SAFE_CAMP.row);
  onEvent(`🏃 retreat ke safe camp (hp=${p.hp})...`);
  await p.walkTo(sc.x, sc.z, { maxSec: 30 });
  await sleep(900);
  for (let i = 0; i < 8 && p.hp < 80 && pot.health > 0; i++) {
    await tryPotion(cli, p, 'potion_health', pot);
    await sleep(2600);
  }
  if (pot.health <= 0 && p.hp <= 22) {
    onEvent('🚪 potion habis & HP rendah — exit ke Mainland');
    p.setRegion('world', NORTH_PORTAL.x, NORTH_PORTAL.z + 1);
    await sleep(1600);
    return 'exited';
  }
  onEvent(`🛡️ recovered hp=${p.hp} — lanjut hunt`);
  return 'recovered';
}

// ============ MANUAL-ONLY: bahan potion habis → panen wood sendiri, beli, lanjut (tanpa stop sesi) ============
async function refillPotionsManual(ctx, p, pot, onEvent) {
  const cli = ctx.cli;
  for (let attempt = 1; attempt <= 3; attempt++) {
    // TARGET (resep v2026: health potion = 60 wood/slot): panen CUKUP buat beli — jgn jalan selamanya
    const me = await cli.me().catch(() => null);
    const haveH = Number(me?.backpack?.potion_health) || 0;
    const needH = Math.max(0, 6 - haveH);
    const targetWood = needH * 60 + 60; // buffer +60
    onEvent(`🪓 MANUAL tanpa batas: bahan potion habis — panen wood target ${targetWood} (usaha ${attempt}/3)...`);
    try { p.close(); } catch {} // 1 akun 1 sesi presence — runWood buka sendiri
    const sub = { cli, stop: ctx.stop, onEvent, counters: ctx.counters, bump: (k) => ctx.bump(k), get: (k) => ctx.get(k), onImportant: ctx.onImportant, manual: true, targetWood, parent: ctx }; // parent: heartbeat runWood balik ke ctx asli (watchdog)
    try { await runWood(sub); } catch (e) { onEvent('⚠️ panen wood err: ' + String(e.message).slice(0, 60)); }
    const r2 = await ensureCombatSupplies(cli, onEvent).catch(() => ({ health: 0, shield: 0, fatal: true }));
    pot.health = r2.health; pot.shield = r2.shield;
    if (!r2.fatal) break;
  }
  if (!(pot.health > 0)) return false; // bahan bener-bener habis di mana-mana
  onEvent('🧪 potion siap lagi — reconnect & lanjut...');
  try { p.close(); } catch {}
  const pn = await connectPresence(cli, onEvent);
  ctx._reattach?.(pn); // listener kill/hp/level-up dipasang ulang di instance BARU
  try { pn.equip('wild_sword'); } catch {}
  return pn; // presence instance BARU — caller WAJIB ganti referensi p
}

// pasang listener combat di instance presence (sesi mulai & SETIAP reconnect/refill —
// listener lama gak ikut pindah ke instance baru, harus dipasang ulang)
function attachCombatEvents(p, ctx, dragon) {
  const { onEvent } = ctx;
  watchLevelUps(p, ctx); // notif LEVEL UP ke chat
  p.on('wm_kill', (d) => {
    if (dragon && Number(d.dr) === 1) { ctx.bump('kill'); onEvent(`☠️ DRAGON KILLED #${ctx.get('kill')}`); ctx.onImportant?.(questPanel('DRAGON KILLED', [['⚔️ Total kill', `${ctx.get('kill')}`]], '🐉')); }
    else if (!dragon && Number(d.zm) === 1) { ctx.bump('kill'); onEvent(`☠️ zombie killed #${ctx.get('kill')}`); if (ctx.get('kill') % 10 === 0) ctx.onImportant?.(questPanel('ZOMBIE MILESTONE', [['⚔️ Kill sesi', `${ctx.get('kill')} 🧟`]], '⚔️')); }
  });
  p.on('hp', (hp) => { if (hp <= 30) onEvent(`🩸 HP=${hp}`); });
}

// reconnect presence (WS beku/matip) — instance BARU + listener terpasang
async function reconnectPresence(oldP, cli, onEvent, ctx, dragon) {
  try { oldP.close(); } catch {}
  const pn = await connectPresence(cli, onEvent);
  attachCombatEvents(pn, ctx, dragon);
  try { pn.equip('wild_sword'); } catch {}
  return pn;
}

async function runCombat(ctx, opts = {}) {
  const { cli, stop, onEvent } = ctx;
  const dragon = !!opts.dragon;
  const label = dragon ? '🐉 BOSS (dragon)' : '🧟 zombie';
  onEvent(`${label} mulai...`);
  let p = await connectPresence(cli, onEvent); // LET: berganti saat reconnect/refill
  ctx._reattach = (pp) => attachCombatEvents(pp, ctx, dragon);
  attachCombatEvents(p, ctx, dragon);
  // BELI POTION DULU (bahan panen masih di backpack — usul user), baru bank sisanya
  try {
    await p.walkTo(bank.BANK_WORLD.x, bank.BANK_WORLD.z, { maxSec: 30 });
    await sleep(900);
  } catch (e) { onEvent('bank walk skip: ' + String(e.message).slice(0, 40)); }
  // urutan baru (usul user): SEMUA inventory disimpan ke bank dulu → baru tarik bahan potion
  try {
    const r = await bank.depositAll(cli);
    if (r && r.moved && r.moved.length) onEvent(`🏦 inventory disimpan: ${r.moved.join(',').slice(0, 80)}`);
  } catch (e) { onEvent('bank deposit skip: ' + String(e.message).slice(0, 40)); }
  try {
    await p.walkTo(bank.BANK_WORLD.x, bank.BANK_WORLD.z, { maxSec: 30 });
    await sleep(900);
  } catch (e) { onEvent('bank walk skip: ' + String(e.message).slice(0, 40)); }
  // GUARD lv combat: fase combat cuma sampai combat lv 5 — di atas itu skip (usul user)
  if (!ctx.manual && !dragon) {
    try {
      const pid = cli.player?.id || ((await cli.me()).player?.id);
      const st = await cli.playerStats(pid).catch(() => ({}));
      const xp = Number((st.skillXp || {}).combat) || 0;
      const clv = Math.floor(xp / 480) + 1;
      if (clv > 5) {
        onEvent(`⏭️ combat lv ${clv} > 5 — fase combat di-skip (aturan user)`);
        try { p.close(); } catch {}
        return { kills: 0, err: 'combat-cap5' };
      }
    } catch {}
  }
  const pot = await ensureCombatSupplies(cli, onEvent);
  if (pot.fatal && !ctx.manual) {
    // FIX: AUTO jangan langsung skip — farm wood sendiri (bahan potion), lalu retry beli.
    const needH = Math.max(1, 6 - pot.health);
    const woodNeed = Math.max(60, needH * 60);
    onEvent(`🪓 AUTO: bahan potion kurang — panen wood target ${woodNeed} dulu, baru beli potion...`);
    try { if (p && p.ready) p.close(); } catch {}
    try { await runWood({ ...ctx, targetWood: woodNeed }); } catch (e) { onEvent('🪓 farm wood err: ' + String(e.message).slice(0, 40)); }
    p = await connectPresence(cli, onEvent);
    attachCombatEvents(p, ctx, dragon);
    try { await p.walkTo(bank.BANK_WORLD.x, bank.BANK_WORLD.z, { maxSec: 30 }); await sleep(900); } catch {}
    const pot2 = await ensureCombatSupplies(cli, onEvent);
    if (pot2.fatal) {
      try { const r = await bank.depositAll(cli); } catch {}
      try { p.close(); } catch {}
      return { kills: 0, err: 'no-potions' };
    }
    Object.assign(pot, pot2);
  }
  if (pot.fatal) {
    const np = await refillPotionsManual(ctx, p, pot, onEvent);
    if (!np) {
      try { const r = await bank.depositAll(cli); } catch {}
      try { p.close(); } catch {}
      return { kills: 0, err: 'no-potions' };
    }
    p = np; // presence baru dari refill
    try { const r = await bank.depositAll(cli); } catch {} // sisa bahan ke bank
  }
  try {
    const r = await bank.depositAll(cli);
    if (r.moved && r.moved.length) onEvent(`🏦 banked sisa: ${r.moved.join(',')}`);
  } catch (e) { onEvent('bank skip: ' + String(e.message).slice(0, 40)); }
  // GUARD: mati zombie = ILANG SEMUA termasuk pedang & peralatan.
  // Sesi baru mulai: alat starter bisa di-gratis ulang (grant-tool) — ambil dulu.
  {
    const g = await ensureGear(cli, onEvent);
    if (!g.ok) {
      onEvent('🛑 alat gak bisa di-gratis ulang — combat DIBATALKAN');
      try { await bank.depositAll(cli); } catch {}
      try { p.close(); } catch {}
      return { kills: 0, err: 'no-sword' };
    }
  }
  // enter wild
  onEvent('⚔️ walk ke north portal...');
  p.equip('wild_sword');
  await p.walkTo(NORTH_PORTAL.x, NORTH_PORTAL.z, { until: () => /^wild/.test(p.region), maxSec: 40 });
  await sleep(900);
  if (!/^wild/.test(p.region)) {
    const sp = wildWorld(25, 48);
    p.setRegion('wild', sp.x, sp.z);
    await sleep(1600);
  }
  if (!/^wild/.test(p.region)) { onEvent('🛑 gagal masuk wild'); try { p.close(); } catch {} return { kills: 0, err: 'no-wild' }; }
  p.sendWildManifest([]);
  onEvent('✅ di Wilderness, tunggu mob...');
  let deaths = 0, retreats = 0, noMob = 0;
  while (!stop()) {
    ctx._lastBeat = Date.now(); // heartbeat: combat loop masih hidup — watchdog jangan bunuh
    // WS BEKU-detek (bug 40mnt diam + mati 4x TANPA log): TCP half-open — readyState OPEN tapi data beku,
    // bot mukul mob hantu sementara char asli dimakan zombie. Data >60dtk tanpa update / kirim gagal 5x → reconnect.
    if (p.staleMs() > 60000 || p.sendFailCount() >= 5) {
      onEvent(`⚠️ WS beku ${Math.round(p.staleMs() / 1000)}dtk (kirim gagal ${p.sendFailCount()}x) — reconnect...`);
      try { p = await reconnectPresence(p, cli, onEvent, ctx, dragon); }
      catch (e) { onEvent('⚠️ reconnect gagal: ' + String(e.message).slice(0, 50)); await ssleep(15000); continue; }
      continue; // loop ulang: survival/region-check atur posisi
    }
    // tunggu mob
    for (let w = 0; w < 15 && !p.wildMobs.some((m) => m.alive && (dragon ? m.d === 1 : true)); w++) {
      await sleep(1100);
      ctx._lastBeat = Date.now(); // heartbeat saat tunggu mob — watchdog gak boleh bunuh fase ini
      if (w === 5) p.sendWildManifest([]);
    }
    const pool = p.wildMobs.filter((m) => m.alive && (dragon ? m.d === 1 : true));
    if (!pool.length) {
      noMob++;
      ctx._lastBeat = Date.now(); // heartbeat saat gak ada mob — loop masih hidup
      if (noMob % 5 === 0) onEvent('⏳ nunggu mob respawn...');
      // di luar wild & gak ada mob (mis. habis reconnect/mati) — jangan nunggu selamanya, masuk lagi
      if (noMob >= 2 && !/^wild/.test(p.region)) {
        onEvent('🔄 di luar wild tanpa mob — masuk wild lagi');
        p.wildMobs = [];
        await p.walkTo(NORTH_PORTAL.x, NORTH_PORTAL.z, { until: () => /^wild/.test(p.region), maxSec: 30 }).catch(() => {});
        if (!/^wild/.test(p.region)) { const sp = wildWorld(25, 48); p.setRegion('wild', sp.x, sp.z); await sleep(1600); }
        p.sendWildManifest([]);
        noMob = 0;
      }
      await ssleep(3000); continue;
    }
    noMob = 0;
    const sv = await survival(cli, p, pot, onEvent);
    if (sv === 'dead') {
      deaths++;
      onEvent(`💀 MATI #${deaths} — bawaan ilang semua, re-gear & masuk lagi...`); // SETIAP mati ke-log (dulu: diam total)
      p.wildMobs = []; // buang data mob basi — jangan mukul hantu
      p.setRegion('world', NORTH_PORTAL.x, NORTH_PORTAL.z + 1);
      await ssleep(5000);
      // MATI = ILANG SEMUA (pedang, potion, resource bawaan).
      // Death cap 2/sesi: HANYA AUTO. MANUAL = tanpa batas — lanjut sampai /stop.
      if (deaths >= 2 && !ctx.manual) { onEvent('🛑 mati 2x dalam sesi — STOP (cap anti bunuh diri). Repari pedang dulu (/combat lagi besok).'); return { kills: ctx.get('kill') || 0, deaths, retreats, err: 'death-cap' }; }
      if (deaths >= 2 && ctx.manual) onEvent(`💀 mati ${deaths}x — MANUAL tanpa batas: ambil alat & lanjut...`);
      try {
        // MATI = ILANG SEMUA (pedang, potion, resource bawaan).
        // Strategi user: auto ambil alat-alat dulu (grant-tool gratis), baru masuk lagi.
        const g = await ensureGear(cli, onEvent);
        if (!g.ok) { onEvent('🛑 alat gak bisa di-gratis ulang — STOP.'); return { kills: ctx.get('kill') || 0, deaths, retreats, err: 'sword-lost' }; }
        // refill potion dari bahan bank: withdraw wood/stone → beli
        const r2 = await ensureCombatSupplies(cli, (m) => {});
        pot.health = r2.health; pot.shield = r2.shield;
        if (r2.fatal && ctx.manual) { // MANUAL: panen bahan sendiri, jangan stop
          const np = await refillPotionsManual(ctx, p, pot, onEvent);
          if (!np) { onEvent('🛑 bahan potion habis total — stop.'); return { kills: ctx.get('kill') || 0, deaths, retreats, err: 'no-potions' }; }
          p = np; // presence baru dari refill
        } else if (r2.fatal) { onEvent('🛑 potion gak bisa diisi (bahan habis) — stop combat'); return { kills: ctx.get('kill') || 0, deaths, retreats, err: 'no-potions' }; }
        p.equip('wild_sword');
        // semua resource di-bank DULU — yang masuk wild cuma alat + potion
        try { const rb = await bank.depositAll(cli); if (rb.moved?.length) onEvent(`🏦 bank lagi: ${rb.moved.join(',')}`); } catch {}
        // masuk wild lagi
        await p.walkTo(NORTH_PORTAL.x, NORTH_PORTAL.z, { until: () => /^wild/.test(p.region), maxSec: 30 }).catch(() => {});
        if (!/^wild/.test(p.region)) {
          const sp = wildWorld(25, 48);
          p.setRegion('wild', sp.x, sp.z);
          await sleep(1600);
        }
        p.sendWildManifest([]);
      } catch (e) { onEvent('⚠️ pasca-mati err: ' + String(e.message).slice(0, 60)); }
      continue;
    }
    if (sv === 'retreat') {
      const r = await retreatHeal(cli, p, pot, onEvent);
      if (r === 'exited' && !ctx.manual) return { kills: ctx.get('kill') || 0, deaths, retreats, exited: true };
      if (r === 'exited') { // MANUAL tanpa batas: refill bahan & masuk wild lagi (region-check bawah yg masukin)
        onEvent('🔄 MANUAL: potion habis, keluar wild — panen bahan & refill...');
        const np = await refillPotionsManual(ctx, p, pot, onEvent);
        if (!np) { onEvent('🛑 bahan habis total — stop.'); return { kills: ctx.get('kill') || 0, deaths, retreats, err: 'no-potions' }; }
        p = np; // presence baru dari refill
      }
      retreats++; continue;
    }
    // region check: kalau kelempar ke world (mis. exit wild gak sengaja), masuk lagi
    if (!/^wild/.test(p.region)) {
      onEvent('🔄 keluar dari wild tanpa sengaja — masuk lagi');
      p.wildMobs = [];
      await p.walkTo(NORTH_PORTAL.x, NORTH_PORTAL.z, { until: () => /^wild/.test(p.region), maxSec: 30 }).catch(() => {});
      if (!/^wild/.test(p.region)) {
        const sp = wildWorld(25, 48);
        p.setRegion('wild', sp.x, sp.z);
        await sleep(1600);
      }
      p.sendWildManifest([]);
      continue;
    }
    // target paling TERISOLASI (bukan sekadar terdekat): mukul di kerumunan = kena serang balik beruntun
    let target = null, bd = Infinity, bScore = Infinity;
    const me = p.wildTile();
    for (const m of pool) {
      if (m.col == null) continue;
      const d = Math.max(Math.abs(m.col - me.col), Math.abs(m.row - me.row));
      if (d > 40) continue; // batas longgar: mob sering spawn di POJOK wild (d 20-40) — cap lama 10 bikin silent spin 0 kill
      let nbrs = 0; // zombie lain radius 2 dari target — bakal ikut nyerang kita
      for (const o of pool) if (o !== m && o.col != null && Math.max(Math.abs(o.col - m.col), Math.abs(o.row - m.row)) <= 2) nbrs++;
      const score = d + nbrs * 5; // prioritas: dekat + sepi
      if (score < bScore) { bScore = score; bd = d; target = m; }
    }
    if (!target) {
      // silent-spin guard: mob ada tapi semua di luar radius — JANGAN diem, log + beat
      ctx._lastBeat = Date.now();
      if (!ctx._farLogAt || Date.now() - ctx._farLogAt > 60000) { ctx._farLogAt = Date.now(); onEvent(`⏳ ${pool.length} mob hidup tapi jauh (min ${bd === Infinity ? '?' : bd} tile) — jalan dekatin`); }
      // jalan ke mob terdekat, jangan diem di tempat (loop bawah bakal mukul begitu dalam jarak)
      const near = pool.reduce((a, b2) => {
        const da = a.col == null ? Infinity : Math.max(Math.abs(a.col - me.col), Math.abs(a.row - me.row));
        const db = b2.col == null ? Infinity : Math.max(Math.abs(b2.col - me.col), Math.abs(b2.row - me.row));
        return db < da ? b2 : a;
      }, pool[0]);
      if (near && near.col != null) {
        const dest = wildWorld(near.col, near.row + 1);
        await p.walkTo(dest.x, dest.z, { maxSec: 20, until: () => p.hp <= 22 || stop() || !/^wild/.test(p.region) }).catch(() => {});
      }
      await ssleep(1000); continue;
    }
    if (bd > 1) {
      const dest = wildWorld(target.col, target.row + 1);
      await p.walkTo(dest.x, dest.z, { maxSec: 18, until: () => p.hp <= 22 });
      await ssleep(400);
      if (p.hp <= 22) continue;
    }
    const ti = target.i;
    const tt = p.wildMobs[ti];
    if (!tt || !tt.alive) { await sleep(300); continue; }
    p.equip('wild_sword');
    for (let swing = 0; swing < (dragon ? 40 : ZOMBIE_LIVES + 3); swing++) {
      if (stop()) break;
      if (!/^wild/.test(p.region)) break; // keluar wild — stop mukul hantu
      const m = p.wildMobs[ti];
      if (!m || !m.alive) break;
      // stale guard: data mob lebih dari 2 mnt tanpa update & 12 swing tanpa kill → skip
      const c = Math.max(Math.abs(m.col - p.wildTile().col), Math.abs(m.row - p.wildTile().row));
      if (c > 1) break;
      if (!p.sendWildMobHit(ti, 1)) break; // WS mati — jangan swing mob hantu & jangan feed watchdog hit palsu
      ctx.bump('hits'); // watchdog: hanya hit yg BENER2 terkirim ke server
      if (p.staleMs() > 45000) { onEvent('⚠️ data server beku saat fight — putus, reconnect di loop atas'); break; }
      await sleep(SWING_CD);
      const sv2 = await survival(cli, p, pot, onEvent);
      if (sv2 === 'retreat') break;
      if (sv2 === 'dead') break;
    }
    await ssleep(600);
  }
  try { if (/^wild/.test(p.region)) { p.setRegion('world', NORTH_PORTAL.x, NORTH_PORTAL.z + 1); await sleep(1100); } } catch {}
  try { p.close(); } catch {}
  return { kills: ctx.get('kill') || 0, deaths, retreats };
}

// ============ /spinner — selesaikan quest dulu (fishing loop) lalu spin ============
// panel helper local (gaya stats-box, sama kayak telegram-ctl)
function questPanel(title, rows, icon = '📋') {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const w = Math.max(...rows.map((r) => esc(r[0]).replace(/[^\x20-\x7E]/g, '').length + 2));
  const lines = rows.map(([k, v]) => `${esc(k).padEnd(w)} : <b>${esc(v)}</b>`);
  return `<code>${icon} <b>${esc(title)}</b>\n${lines.join('\n')}</code>`;
}

async function runSpinner(ctx) {
  const { cli, stop, onEvent } = ctx;
  const say = (m) => { onEvent(m); (ctx.onImportant || (() => {}))(m); }; // quest progress → chat
  onEvent('🎡 Cek quest dulu...');
  const q = await cli.dailyQuestProgress().catch(() => null);
  const quests = q?.dailyQuestConfig?.quests || [];
  const prog = q?.dailyQuest?.prog || {};
  const claimed = q?.dailyQuest?.claimed || {};
  // claim yang sudah selesai
  for (const quest of quests) {
    const pr = prog[quest.id] || 0;
    if (pr >= quest.target && !claimed[quest.id]) {
      try { await cli.dailyQuestClaim(quest.id); say(`🎁 quest ${quest.kind} diklaim (+${quest.rewardXpSpreadTotal}XP)`); } catch {}
    }
  }
  // cari quest belum selesai -> kerjain sesuai jenis
  let remaining = quests.filter((x) => (prog[x.id] || 0) < x.target && !claimed[x.id]);
  // refresh prog setelah claim
  const q2 = await cli.dailyQuestProgress().catch(() => null);
  remaining = (q2?.dailyQuestConfig?.quests || []).filter((x) => ((q2?.dailyQuest?.prog || {})[x.id] || 0) < x.target && !((q2?.dailyQuest?.claimed || {})[x.id]));
  // QUEST PANEL: progress semua quest dlm 1 box (bar progress + persen)
  const qIcon = { wood: '🪓', mine: '⛏', stone: '🪨', coal: '⚫', fish: '🎣', kill: '⚔️', combat: '⚔️' };
  if (remaining.length) {
    const rows = remaining.map((x) => {
      const pr = ((q2?.dailyQuest?.prog || {})[x.id] || 0);
      const pct = Math.min(100, Math.round((pr / Math.max(1, x.target)) * 100));
      const bar = '█'.repeat(Math.round(pct / 10)) + '░'.repeat(10 - Math.round(pct / 10));
      return [`${qIcon[x.kind] || '📋'} ${x.kind}`, `${bar} ${pr}/${x.target} (${pct}%)`];
    });
    say(questPanel('DAILY QUEST — PROGRESS', rows));
  } else {
    say('📋 Semua daily quest selesai ✅');
  }
  for (const quest of remaining) {
    if (stop()) return { spun: false };
    const kind = quest.kind;
    onEvent(`▶️ kerjain quest ${kind} (${((q2?.dailyQuest?.prog || {})[quest.id] || 0)}/${quest.target})`); // file only
    if (kind === 'fish') await doFishQuest(ctx, quest);
    else if (kind === 'wood' || kind === 'chop' || kind === 'gather_wood' || /wood/.test(kind)) await doWoodQuest(ctx, quest);
    else if (kind === 'mine' || kind === 'stone' || kind === 'coal' || /mine|stone|coal/.test(kind)) await doRockQuest(ctx, quest);
    else if (kind === 'kill' || /combat|zombie|hunt/.test(kind)) await doCombatQuest(ctx, quest);
    else onEvent(`⚠️ quest kind "${kind}" belum didukung — skip`);
  }
  // klaim ulang
  const q3 = await cli.dailyQuestProgress().catch(() => null);
  for (const quest of (q3?.dailyQuestConfig?.quests || [])) {
    const pr = (q3?.dailyQuest?.prog || {})[quest.id] || 0;
    const cl = (q3?.dailyQuest?.claimed || {})[quest.id];
    if (pr >= quest.target && !cl) { try { await cli.dailyQuestClaim(quest.id); say(questPanel('QUEST SELESAI — CLAIMED', [[`${qIcon[quest.kind] || '📋'} ${quest.kind}`, `${quest.target}/${quest.target} ✅`]], '🎁')); } catch {} }
  }
  // spin
  onEvent('🎡 spin...');
  try {
    const r = await cli.dailySpinnerSpin();
    if (r && r.ok !== false) {
      const grant = r.grant || r.reward || r.prize || {};
      const icon = { gold: '🪙', wood: '🪵', stone: '🪨', coal: '⚫', metal: '🔩', fish: '🎣' }[grant.type] || '🎁';
      onEvent(`🎉 SPIN: ${icon} ${grant.type || '?'} +${grant.n || grant.amount || '?'} ${r.crit ? '(CRIT!)' : ''}`);
      (ctx.onImportant || (() => {}))(questPanel('SPIN RESULT', [
        ['🎁 Hadiah', `${icon} ${grant.n || grant.amount || '?'} ${grant.type || '?'}`],
        ['🎲 Crit', r.crit ? 'YA! 🔥' : 'no'],
      ], '🎡'));
      return { spun: true, grant };
    }
    return { spun: false, err: r?.error || 'rejected' };
  } catch (e) { return { spun: false, err: e.message }; }
}

async function doFishQuest(ctx, quest) {
  const { cli, stop, onEvent } = ctx;
  const PORTAL = { x: 61 - 30.5, z: 31 - 30.5 };
  const FISH_SPOT = { x: -11.5, z: 0 };
  // PROTOCOL BETUL (sama kayak runFish): cast ke tile spot aktif → tunggu fish_bite
  // → strike → reel → grantFishXp{mountCatch, shardId}. Cast palsu = server gak ngecount.
  const FISH_STRIKE_MS = 2350, FISH_REEL_MS = 1480;
  // ROD WAJIB (sama kayak runFish): server cuma push fish_spots kalau rod equipped.
  try {
    const me = await cli.me(); const bp = me.backpack || {};
    const have = new Set([...(bp.hotbar || []), ...(bp.invSlots || [])].filter(Boolean).map((s) => s.t));
    if (!have.has('tool_fishing_rod')) {
      onEvent('🧰 rod gak ada (mati?) — ambil gratis...');
      const r = await cli.grantTool('tool_fishing_rod');
      if (r && r.ok !== false) onEvent('🧰 rod ✅ diambil');
      else onEvent('❌ grant rod gagal: ' + ((r && r.error) || '?'));
    }
  } catch (e) { onEvent('⚠️ cek rod err: ' + String(e.message).slice(0, 50)); }
  let p = await connectPresence(cli, onEvent);
  watchLevelUps(p, ctx); // notif LEVEL UP ke chat
  // pastikan bait (quest fish makan bait_feather per cast)
  // PATCH: target 15 + budget 4 mnt — dengan sesi auto 10 mnt, jangan habiskan sesi cuma farming feather
  const bait0 = await ensureBait(cli, p, onEvent, 15, stop).catch(() => 0);
  onEvent(`🪶 bait siap: ${bait0}`);
  try {
    try { p.equip('tool_fishing_rod'); } catch {} // WAJIB: equip rod sebelum nunggu spot
    if (p.region !== 'pond') {
      onEvent('🎣 walk ke Pond...');
      await p.walkTo(PORTAL.x, PORTAL.z, { until: () => p.region === 'pond', maxSec: 30 });
      await sleep(900);
      if (p.region !== 'pond') { p.setRegion('pond', PORTAL.x, PORTAL.z); await sleep(1600); }
      if (p.region === 'pond') { p.pos.x = -18.5; p.pos.z = 0; await p.walkTo(FISH_SPOT.x, FISH_SPOT.z, { maxSec: 12 }); }
    }
    let casts = 0, ok = 0;
    let fishQN = Number(((await cli.me().catch(() => ({}))).backpack || {}).fish || 0); // counter lokal ikan mentah
    let noSpotMin = 0; // guard 3 menit tanpa spot → cek rod & stop kalau mati total
    while (!stop()) {
      if (casts % 20 === 0 && casts > 0) { // cek quest tiap 20 cast (hemat HTTP; dulu tiap cast)
        const q = await cli.dailyQuestProgress().catch(() => null);
        const qq = (q?.dailyQuestConfig?.quests || []).find((x) => x.id === quest.id);
        const pr = (q?.dailyQuest?.prog || {})[quest.id] || 0;
        if (qq && pr >= qq.target) { onEvent(`✅ quest fish selesai (${pr}/${qq.target})`); (ctx.onImportant || (() => {}))(questPanel('QUEST SELESAI', [['🎣 fish', `${pr}/${qq.target} ✅`]], '✅')); break; }
      }
      if (p.region !== 'pond') { onEvent('🔌 keluar pond — reconnect'); try { p.close(); } catch {} p = await connectPresence(cli, onEvent); p.setRegion('pond', -11.5, 0); await sleep(1600); continue; }
      // cari spot aktif terdekat (server-driven, bukan tile statis)
      let spot = p.nearestFishSpot ? p.nearestFishSpot(p.pondTile().col, p.pondTile().row, 6) : null;
      if (!spot) {
        noSpotMin++;
        // tiap 1 menit tanpa spot: cek rod (mati/hilang?) & re-equip
        if (noSpotMin % 12 === 1) { // iterasi ke-1,13,25... (~tiap 60 dtk)
          onEvent('⏳ nunggu fish_spots...' + (noSpotMin > 12 ? ` (${Math.floor(noSpotMin/12)} menit)` : ''));
          try { p.equip('tool_fishing_rod'); } catch {} // re-equip: kadang server "lupa" push
        }
        if (noSpotMin >= 36) { // 3 menit gak ada spot → cek rod beneran + stop kalau gak ada
          onEvent('🛑 3 menit gak ada spot — cek rod...');
          try {
            const me = await cli.me(); const bp = me.backpack || {};
            const have = new Set([...(bp.hotbar || []), ...(bp.invSlots || [])].filter(Boolean).map((s) => s.t));
            if (have.has('tool_fishing_rod')) { onEvent('🧰 rod masih ada — spot emang kosong, lanjut tunggu'); noSpotMin = 12; }
            else {
              const r = await cli.grantTool('tool_fishing_rod');
              if (r && r.ok !== false) { onEvent('🧰 rod ✅ diambil ulang'); try { p.equip('tool_fishing_rod'); } catch {} noSpotMin = 0; }
              else { onEvent('❌ rod gak bisa diambil — stop sesi. Coba /fish lagi nanti.'); break; }
            }
          } catch (e) { onEvent('⚠️ cek rod err — lanjut'); }
        }
        await ssleep(5000); continue;
      }
      noSpotMin = 0;
      const pt = p.pondTile();
      const n = p.fishSpotSize || 2;
      const dc = Math.max(spot.c - pt.col, pt.col - (spot.c + n - 1), 0);
      const dr = Math.max(spot.r - pt.row, pt.row - (spot.r + n - 1), 0);
      if (Math.max(dc, dr) > 3) {
        const ccol = Math.max(2, spot.c - 2), crow = spot.r + ((n - 1) >> 1);
        await p.walkTo(ccol - 19.5, crow - 20, { maxSec: 12 }).catch(() => {});
      }
      // SHORE FIX: jangan cast dari tengah air (keliatan bot) — pastiin berdiri di darat
      if (!(await standShoreTile(p, spot, p.fishSpotSize || 2, onEvent))) {
        await ssleep(3000); continue;
      }
      const castCol = spot.c, castRow = spot.r + ((n - 1) >> 1);
      p.fishBiteAt = null;
      p.setFishing(castCol, castRow, 0); // wait phase — mulai cast bener
      casts++; ctx.bump('cast');
      // tunggu fish_bite — EVENT-DRIVEN (reaksi instan, dulu polling 1 dtk)
      const biteAt = await waitForBite(p, 20000, stop);
      if (!biteAt) { p.setAct(null); await ssleep(rnd(300, 800)); continue; }
      const waitMs = Math.max(0, biteAt - Date.now());
      if (waitMs > 0) await sleep(waitMs);
      p.setFishing(castCol, castRow, 1); await sleep(FISH_STRIKE_MS); // strike
      p.setFishing(castCol, castRow, 2); await sleep(FISH_REEL_MS);   // reel
      try {
        const shardNum = Number(String(p.shard || '').replace(/[^0-9]/g, '')) || 1;
        const g = await cli.grantFishXp({ mountCatch: true, shardId: shardNum });
        p.setAct(null);
        if (g?.ok !== false) { ok++; ctx.bump('fish'); fishQN++; onEvent(`🐟 quest catch ${ok}/${casts} fish=${fishQN}`); }
      } catch (e) { p.setAct(null); await ssleep(2000); }
      // masak tiap 8 ikan — pakai helper (keluar pond benar + retry ROAST)
      if (fishQN >= 8) {
        onEvent('🍳 masak batch (quest)...');
        const r = await cookBatchAtRoast(ctx, p, fishQN);
        if (r.cooked > 0) fishQN -= r.cooked;
        p = r.p || p;
        if (!(await gotoPond(p, onEvent))) onEvent('⚠️ gagal balik pond (quest)');
        if (p.region === 'pond') {
          try { p.equip('tool_fishing_rod'); } catch {}
          await sleep(900);
          await p.walkTo(FISH_SPOT.x, FISH_SPOT.z, { maxSec: 12 }).catch(() => {});
        }
      }
    }
  } finally { try { p.close(); } catch {} }
}

async function doWoodQuest(ctx, quest) {
  const { cli, stop, onEvent } = ctx;
  let p = await connectPresence(cli, onEvent);
  watchLevelUps(p, ctx); // notif LEVEL UP ke chat
  let done = 0;
  while (!stop()) {
    const q = await cli.dailyQuestProgress().catch(() => null);
    const qq = (q?.dailyQuestConfig?.quests || []).find((x) => x.id === quest.id);
    const pr = (q?.dailyQuest?.prog || {})[quest.id] || 0;
    if (qq && pr >= qq.target) { onEvent(`✅ quest wood selesai (${pr}/${qq.target})`); (ctx.onImportant || (() => {}))(questPanel('QUEST SELESAI', [['🪓 wood', `${pr}/${qq.target} ✅`]], '✅')); break; }
    const tgt = pickNodeFixed(p, ['tree']);
    if (!tgt) { await sleep(rnd(1000, 2000)); continue; }
    const res = await p.harvestNodeV2('tree', tgt.key, false, false, { maxSec: 12 });
    if (res.felled) { const y = res.yield || NODE_YIELD; persistLootAsync(cli, 'wood', y); done += y; if (done % 5 < y) onEvent(`🪓 wood quest: ${done} felled`); }
    else if (p.nodes && p.nodes.has(tgt.key)) p.nodes.delete(tgt.key);
    if (!p.ready) { onEvent('🔌 reconnect...'); try { p.close(); } catch {} p = await connectPresence(cli, onEvent); }
  }
  try { p.close(); } catch {}
}

async function doRockQuest(ctx, quest) {
  const { cli, stop, onEvent } = ctx;
  let p = await connectPresence(cli, onEvent);
  watchLevelUps(p, ctx); // notif LEVEL UP ke chat
  let done = 0;
  while (!stop()) {
    const q = await cli.dailyQuestProgress().catch(() => null);
    const qq = (q?.dailyQuestConfig?.quests || []).find((x) => x.id === quest.id);
    const pr = (q?.dailyQuest?.prog || {})[quest.id] || 0;
    if (qq && pr >= qq.target) { onEvent(`✅ quest mine selesai (${pr}/${qq.target})`); (ctx.onImportant || (() => {}))(questPanel('QUEST SELESAI', [['⛏ mine', `${pr}/${qq.target} ✅`]], '✅')); break; }
    const tgt = pickNodeFixed(p, ['rock']);
    if (!tgt) { await sleep(rnd(1000, 2000)); continue; }
    const res = await p.harvestNodeV2('rock', tgt.key, !!tgt.hasCoal, !!tgt.hasMetal, { maxSec: 12 });
    if (res.felled) { const y = res.yield || NODE_YIELD; persistLootAsync(cli, res.loot || 'stone', y); done += y; if (done % 5 < y) onEvent(`⛏️ mine quest: ${done} felled`); }
    else if (p.nodes && p.nodes.has(tgt.key)) p.nodes.delete(tgt.key);
    if (!p.ready) { onEvent('🔌 reconnect...'); try { p.close(); } catch {} p = await connectPresence(cli, onEvent); }
  }
  try { p.close(); } catch {}
}

async function doCombatQuest(ctx, quest) {
  await runCombat(ctx, { dragon: false });
}

// ============ /tutorial — selesaikan tutorial 26 step via API ============
const TUT_STEPS = [
  ['open_map', 'Welcome'], ['meet_lumberjack', 'Lumberjack'], ['chop_tree', 'Chop a Tree'],
  ['meet_miner', 'Miner'], ['mine_resources', 'Mine'], ['meet_foreman', 'Foreman'],
  ['open_build', 'Build'], ['place_firepit', 'Firepit'], ['visit_bank', 'Bank'],
  ['visit_cosmetics', 'Cosmetics'], ['get_sword', 'Sword'], ['hit_dummy', 'Dummy'],
  ['collect_feather', 'Feather'], ['make_bait', 'Bait'], ['catch_fish', 'Fish'],
  ['cook_fish', 'Cook'], ['reach_wilderness', 'Wilderness'], ['visit_alchemist', 'Alchemist'],
  ['visit_arena', 'Arena'], ['inspect_player', 'Friend'], ['open_friends', 'Friends'],
  ['open_inventory', 'Inventory'], ['open_leaderboard', 'Rankings'], ['open_stats', 'Stats'],
  ['open_outfit', 'Look'], ['open_marketplace', 'Marketplace'],
  ['card_daily', 'Daily Card'], ['card_housing', 'Housing Card'],
];

async function runTutorial(ctx) {
  const { cli, stop, onEvent } = ctx;
  onEvent('📖 Cek tutorial step...');
  const me = await cli.me();
  let step = Number(me.tutorialStep);
  if (!(step >= 0)) step = -1;
  if (step < 0 || step > TUT_STEPS.length - 1) { onEvent('✅ Tutorial udah selesai (atau akun bukan akun baru)'); return { done: true, already: true }; }
  onEvent(`📖 Tutorial step ${step + 1}/${TUT_STEPS.length}: ${TUT_STEPS[Math.max(0, step)][1]}...`);
  // advance satu-satu; server validasi fromStep == stored
  let okCount = 0, refused = 0;
  while (step < TUT_STEPS.length - 1 && !stop()) {
    const r = await cli.post('/api/auth/tutorial-progress', { action: 'advance', fromStep: step })
      .catch((e) => ({ ok: false, error: e.message }));
    if (r && r.ok !== false && typeof r.tutorialStep === 'number') {
      step = r.tutorialStep; okCount++;
      onEvent(`✅ step → ${step + 1} (${TUT_STEPS[Math.min(step, TUT_STEPS.length-1)][1]})`);
      await sleep(rnd(1200, 2500)); // humanlike
    } else if (r && typeof r.tutorialStep === 'number') {
      step = r.tutorialStep; refused++; // server koreksi — adopt
    } else {
      refused++; onEvent(`⚠️ advance ditolak (step ${step}) — coba lagi`);
      if (refused > 3) break;
      await sleep(1600);
    }
  }
  // step terakhir: finish
  if (step >= TUT_STEPS.length - 1) {
    const r = await cli.post('/api/auth/tutorial-progress', { action: 'advance', fromStep: TUT_STEPS.length - 1 }).catch(() => null);
    if (r && typeof r.tutorialStep === 'number') step = r.tutorialStep;
  }
  const done = !(Number(step) >= 0 && Number(step) <= TUT_STEPS.length - 1) || Number(step) < 0 ? false : Number(step) >= TUT_STEPS.length;
  onEvent(step >= TUT_STEPS.length || step === -1 && okCount === 0 ? '🎉 Tutorial selesai!' : `📖 Tutorial berhenti di step ${step + 1}`);
  return { step, okCount };
}

// ============ BAIT FARM — kill chicken eldergrove (am_ev) → feather → exchange bait ============
// am_ev: {t:'am_ev', region:'eldergrove', a:'hit', i:<idx 0-11>, px, pz}
// server ACK kill: broadcast {t:'am_ev', by:<id>, a:'hit', ck:1}
async function huntChickens(p, cli, onEvent, want = 5, budgetMs = 120000, stop = null) {
  const t0 = Date.now();
  let feathers = 0;
  // equip sword + ke eldergrove: 2-fase — jalan portal world (col31,row61)→ setRegion eldergrove spawn (0.5,-23.5)
  if (p.region !== 'eldergrove') {
    onEvent('🚶 ke Whisperwood (portal timur)...');
    // FIX: kalau masih di pond, keluar dulu (setRegion world — pola terbukti), JANGAN walkTo koordinat world dari pond
    if (p.region === 'pond') {
      try { p.setRegion('world', 30.5, 0.5); } catch {}
      let w = 0; while (p.region !== 'world' && w < 8000) { await sleep(650); w += 1000; }
      onEvent(`🌍 keluar pond → world (${p.region})`);
    }
    const EG_PORTAL = { x: 0.5, z: 30.5 };      // world col 31, row 61
    const EG_SPAWN = { x: 0.5, z: -23.5 };     // eldergrove col 25, row 1
    if (p.region !== 'world') { try { p.setRegion('world', 30.5, 0.5); await sleep(1600); } catch {} }
    try { await p.walkTo(EG_PORTAL.x, EG_PORTAL.z, { maxSec: 60 }); } catch {}
    await sleep(800);
    const nearPortal = Math.abs(p.pos.x - EG_PORTAL.x) < 2.5 && Math.abs(p.pos.z - EG_PORTAL.z) < 2.5;
    if (!nearPortal && p.region === 'world') {
      onEvent('🧭 gak nyampe portal — teleport ke portal dulu...');
      try { p.setRegion('world', EG_PORTAL.x, EG_PORTAL.z); await sleep(1400); } catch {}
    }
    if (p.region === 'world' && Math.abs(p.pos.x - EG_PORTAL.x) < 2.5 && Math.abs(p.pos.z - EG_PORTAL.z) < 2.5) {
      p.setRegion('eldergrove', EG_SPAWN.x, EG_SPAWN.z); // dari tile portal → server validasi transisi
    } else if (p.region !== 'eldergrove') {
      p.setRegion('eldergrove', EG_SPAWN.x, EG_SPAWN.z); // fallback
    }
    for (let i = 0; i < 15 && p.region !== 'eldergrove'; i++) await ssleep(1000);
    if (p.region !== 'eldergrove') { onEvent('⚠️ gagal masuk Whisperwood'); return 0; }
    onEvent('🌲 masuk Whisperwood ✓');
    let w = 0; while (!p.chickens && w < 8000) { await sleep(650); w += 1000; } // tunggu snap bawa ambientChickens
  }
  try { p.equip('wild_sword'); } catch {}
  let killWait = new Promise((resolve) => {
    const h = async (d) => {
      if (d && d.t === 'am_ev' && d.a === 'hit' && Number(d.ck) === 1 && Number(d.by) === Number(p.myId)) {
        feathers++;
        onEvent(`🐔 chicken killed (feather ${feathers}/${want})`);
        // client-authoritative: tulis loot ke backpack + push (1 feather + 1 raw_chicken per kill)
        await persistLoot(cli, 'feather', 1).catch(() => {});
        await persistLoot(cli, 'raw_chicken', 1).catch(() => {});
        const c = (p.chickens || []).find((x) => x.i === d.i);
        if (c) c.alive = false;
        if (feathers >= want) resolve();
      }
    };
    p.on('msg', h);
    p._chickenHandler = h;
  });
  try {
    while (feathers < want && Date.now() - t0 < budgetMs && !(stop && stop())) {
      const ch = (p.chickens || []).filter((c) => c.alive && c.x != null);
      if (!ch.length) { await sleep(1100); continue; }
      // chicken terdekat
      let best = null, bd = Infinity;
      for (const c of ch) {
        const d = Math.abs(c.x - p.pos.x) + Math.abs(c.z - p.pos.z);
        if (d < bd) { bd = d; best = c; }
      }
      if (!best) { await sleep(1100); continue; }
      // dekati chicken (jalan sampai jarak < 2)
      if (bd > 2.5) {
        try { await p.walkTo(best.x, best.z, { maxSec: Math.min(20, 2 + bd / 3) }); } catch {}
      }
      // smash hit berkali-kali (cooldown 700ms, sampai hp drop / mati)
      for (let k = 0; k < 12; k++) {
        if (!best || best.alive === false) break;
        try {
          p.presenceWs.send(JSON.stringify({ t: 'am_ev', region: 'eldergrove', a: 'hit', i: best.i, px: p.pos.x, pz: p.pos.z, n: 1 }));
        } catch { break; }
        await sleep(700);
        // refresh dari snap terbaru
        const cur = (p.chickens || []).find((c) => c.i === best.i);
        if (cur && cur.alive === false) break;
        if (cur && cur.hp != null && best.hp != null && cur.hp < best.hp) { best = cur; }
      }
      await sleep(800);
    }
  } finally {
    if (p._chickenHandler) { try { p.removeListener('msg', p._chickenHandler); } catch {} delete p._chickenHandler; }
  }
  // keluar eldergrove 2-fase: jalan ke exit tile (col 25, row 0 → x=0.5, z=-24.5) → setRegion world (0.5, 29.5)
  if (p.region === 'eldergrove') {
    try { await p.walkTo(0.5, -24.5, { maxSec: 30 }); } catch {}
    p.setRegion('world', 0.5, 29.5);
    let w = 0; while (p.region !== 'world' && w < 8000) { await sleep(650); w += 1000; }
  }
  return feathers;
}

/** Pastikan bait_feather cukup (target default 40). Kalau kurang: farm chicken + exchange. */
// ── farm Worm Bait (UPDATE server: ayam dihapus, umpan skrg dari gundukan cacing) ──
// 2 gundukan hardcoded di Whisperwood (dari bundle client): w=(21,27), e=(28,28), offset -24.5.
// Protocol: berdiri adjacent (chebyshev ≤1 tile) → WS {t:'wdig', id} → server toast "+N Worm Bait".
async function farmWorms(p, cli, onEvent, want = 20, budgetMs = 180000, stop = null) {
  const MOUNDS = [
    { id: 'ww_worms_w', standX: 22 - 24.5, standZ: 27 - 24.5 },
    { id: 'ww_worms_e', standX: 29 - 24.5, standZ: 28 - 24.5 },
  ];
  const t0 = Date.now();
  let bait = 0;
  const h = (m) => { const s = typeof m === 'string' ? m : JSON.stringify(m); const g = s.match(/Worm Bait/g); if (g) bait += g.length * 3; };
  p.on('msg', h);
  try {
    // masuk eldergrove (keluar pond dulu kalau perlu — pola gotoPond terbukti)
    if (p.region !== 'eldergrove') {
      if (p.region === 'pond') { try { p.setRegion('world', 30.5, 0.5); } catch {} let w = 0; while (p.region !== 'world' && w < 8000) { await sleep(650); w += 1000; } }
      if (p.region !== 'world') { try { p.setRegion('world', 30.5, 0.5); await sleep(1600); } catch {} }
      try { await p.walkTo(0.5, 30.5, { maxSec: 60 }); } catch {}
      await sleep(800);
      p.setRegion('eldergrove', 0.5, -23.5);
      for (let i = 0; i < 12 && p.region !== 'eldergrove'; i++) await ssleep(1000);
      if (p.region !== 'eldergrove') { onEvent('⚠️ gagal masuk Whisperwood buat gali cacing'); return 0; }
    }
    onEvent('🪱 gundukan cacing — mulai gali...');
    let mi = 0, dryStreak = 0;
    while (bait < want && Date.now() - t0 < budgetMs && !(stop && stop())) {
      const m = MOUNDS[mi % MOUNDS.length];
      try { await p.walkTo(m.standX, m.standZ, { maxSec: 20 }); } catch {}
      await sleep(600);
      let gotBefore = bait;
      for (let k = 0; k < 4 && bait < want && Date.now() - t0 < budgetMs; k++) {
        try { p.presenceWs.send(JSON.stringify({ t: 'wdig', id: m.id })); } catch { break; }
        await sleep(1300);
      }
      dryStreak = bait === gotBefore ? dryStreak + 1 : 0;
      mi++;
      if (dryStreak >= 4) { onEvent('🪱 gundukan kering — cooldown, tunggu...'); await sleep(15000); dryStreak = 0; }
    }
  } finally { try { p.removeListener('msg', h); } catch {} }
  return bait;
}

async function ensureBait(cli, p, onEvent, target = 40, stop = null) {
  const countType = (bp, t) => (bp.invSlots || []).filter((s) => s && s.t === t).reduce((a, s) => a + (s.n || 0), 0) || (bp[t] || 0);
  const bp = (await cli.me().catch(() => ({}))).backpack || {};
  let bait = countType(bp, 'bait_feather'), feather = countType(bp, 'feather');
  if (bait >= target) return bait;
  // exchange semua feather dulu (response = backpack server baru)
  while (feather > 0 && bait < target) {
    try {
      const r = await cli.fishingExchange('bait_feather');
      if (r?.ok === false || !r?.backpack) break;
      bait = countType(r.backpack, 'bait_feather'); feather = countType(r.backpack, 'feather');
    } catch { break; }
  }
  if (bait >= target) return bait;
  // BATCH BESAR: farm SEMUA kekurangan sekali jalan ke Whisperwood (bukan 12-12).
  // budget 10 mnt — chicken respawn ±30 dtk; total transisi cukup 1x per fase.
  const need = target - bait;
  // FARM WORMS: ayam sudah gak di-spawn server — umpan sekarang digali dari gundukan cacing
  if (bait < target) {
    onEvent(`🪱 bait kurang (${bait}/${target}) — gali cacing di Whisperwood (target +${need})...`);
    const got = await farmWorms(p, cli, onEvent, need, 180000, stop ? () => stop() : null);
    bait += got;
    onEvent(`🪱 gali selesai: +${got} bait (total ${bait})`);
  }
  return bait;
}
// Alur (dari game client): cast ke tile dlm spot aktif -> wait (fph=0) ->
// server kirim fish_bite {ms} -> saat ms habis: strike (fph=1) 2.35s -> reel (fph=2) 1.48s ->
// POST grant-fish-xp {mountCatch:true, shardId}
const FISH_STRIKE_MS = 2350;
const FISH_REEL_MS = 1480;

// ── tunggu fish_bite EVENT-DRIVEN (dulu polling 1 dtk = buang ~0.5 dtk/cast) ──
// Resolve = timestamp bite, atau null kalau: spot pindah / timeout / stop.
function waitForBite(p, timeoutMs = 20000, stop = null) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); clearInterval(iv); p.removeListener('fish_bite', onBite); resolve(v); };
    const onBite = () => { if (p.fishBiteAt) finish(p.fishBiteAt); };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const iv = setInterval(() => {
      if (stop && stop()) return finish(null);
      if (p.tileInFishSpot && p.tileInFishSpot(p.fishCastCol, p.fishCastRow) === false) finish(null); // spot pindah
      if (p.fishBiteAt) finish(p.fishBiteAt);
    }, 250);
    p.on('fish_bite', onBite);
    if (p.fishBiteAt) onBite(); // udah keburu dateng sebelum listener nempel
  });
}


// ============ cook-at-roast helper (dipakai runFish & runCook & doFishQuest) ============
// UPDATE SERVER 18 Sep: roast pit PINDAH ke POND — tile footprints ["5,6","6,6","5,7","6,7"] & ["18,34","19,34","18,35","19,35"]
// (dari client resmi: POND_ROAST_PIT_TILE_SETS, pond offset 19.5). Harus berdiri CARDINAL-ADJACENT ke footprint.
// Presence WAJIB pakai connectToken dari queue_ready (?kt=) + masuk pond lewat PORTAL (anti-teleport) — fixed di presenceWs.js & gotoPond.
const POND_ROAST_SPOTS = [[-15.5, -13.5], [-13.5, -13.5], [-15.5, -11.5], [-13.5, -11.5], [-14.5, -14.5], [-14.5, -12.5]];
async function cookBatchAtRoast(ctx, p, count) {
  const { cli, stop, onEvent } = ctx;
  let cooked = 0, fails = 0;
  // FUEL CHECK: masak butuh raw fish + WOOD (bahan bakar roast pit). Wood abis = gagal selamanya.
  // Fix 16 Sep: cek dulu, kalau kurang → panen wood dulu (runWood di POND — cepet), baru masak.
  try {
    const bp0 = ((await cli.me()).backpack) || {};
    const needWood = Math.min(12, Math.max(4, count)); // ±1 wood/ikan, buffer dikit
    const haveWood = Number(bp0.wood) || 0;
    if (haveWood < needWood) {
      onEvent(`🪵 wood kurang buat masak (${haveWood}/${needWood}) — panen wood dulu (target ${needWood - haveWood})...`);
      try { if (p && p.ready) p.close(); } catch {} // 1 akun 1 sesi presence — runWood buka sendiri
      const gotWood = await runWood({ ...ctx, targetWood: needWood - haveWood, wood0: haveWood });
      onEvent(`🪵 wood siap: +${gotWood.wood || 0} — balik ke ROAST...`);
      p = await connectPresence(cli, onEvent); // sesi presence baru buat masak
    }
  } catch (e) { onEvent('⚠️ cek wood err: ' + String(e.message).slice(0, 50)); }
  // 1) pastikan di POND (roast pit pond), lalu jalan ke spot adjacent pit
  if (p.region !== 'pond') {
    onEvent('🚶 ke roast pit (pond — via portal)...');
    if (!await gotoPond(p, onEvent)) { onEvent('⚠️ gagal masuk pond — cook dibatalkan ronde ini'); return 0; }
  }
  let best = null, bestD = 1e9;
  for (const [sx, sz] of POND_ROAST_SPOTS) {
    const d = Math.hypot(sx - p.pos.x, sz - p.pos.z);
    if (d < bestD) { bestD = d; best = [sx, sz]; }
  }
  if (best && bestD > 0.5) {
    onEvent(`🚶 jalan ke roast pit pond (${best[0]},${best[1]}) d=${bestD.toFixed(1)}`);
    await p.walkTo(best[0], best[1], { maxSec: 45 }).catch(() => {});
  }
  try { p.setAct && p.setAct(null); } catch {}
  try { p._sendPos && p._sendPos(true); } catch {}
  await ssleep(800);
  // 2) masak loop (4.5 dtk/ikan — timer server, JANGAN diubah)
  while (!stop() && cooked < count) {
    try {
      const r = await cli.grantCookXp({ mode: 'fish' });
      if (r?.ok !== false) { cooked++; ctx.bump('cooked'); persistLootAsync(cli, 'cooked_fish_meat', 1); persistLootAsync(cli, 'fish', -1); }
      else fails++;
    } catch { fails++; }
    if (fails > 4) {
      onEvent(`⚠️ masak gagal ${fails}x — reset pos ke roast pit & retry...`);
      if (p.region !== 'pond') { if (!await gotoPond(p, onEvent)) { onEvent('⚠️ gagal balik ke pond — cook stop'); return cooked; } }
      const [rx, rz] = POND_ROAST_SPOTS[(fails / 5 | 0) % POND_ROAST_SPOTS.length];
      await p.walkTo(rx, rz, { maxSec: 30 }).catch(() => {});
      await ssleep(1200); fails = 0;
    }
    if (cooked % 4 === 0 || cooked === count) onEvent(`🍳 masak ${cooked}/${count}`);
    await ssleep(4500); // 4.5 dtk/ikan — timer server
  }
  // return { cooked, p } — p bisa GANTI di tengah (reconnect setelah farm wood);
  // caller WAJIB adopt p balik, kalau nggak fishing lanjutan pakai presence mati (fish_spots gak pernah datang)
  return { cooked, p };
}

// ============ /cook — masak semua ikan mentah (dipakai /fish & /cook) ============
async function runCook(ctx) {
  const { cli, stop, onEvent } = ctx;
  const me0 = await cli.me().catch(() => ({}));
  const raw = (me0.backpack || {}).fish || 0;
  onEvent(`🍳 Mulai masak — ${raw} ikan mentah`);
  if (raw < 1) {
    onEvent('⚠️ gak ada ikan mentah — mancing dulu biar ada bahan masak...');
    // FIX: jangan cuma return — mancing beneran (fish→cook rantai biar cook gak macet selamanya)
    try { await runFish({ ...ctx, cookAfter: true }); } catch (e) { onEvent('⚠️ fish utk cook err: ' + String(e.message).slice(0, 40)); }
    const me1 = await cli.me().catch(() => ({}));
    const raw1 = ((me1.backpack || {}).fish) || 0;
    if (raw1 < 1) { onEvent('⚠️ fish gagal dapat ikan — cook skip putaran ini'); return { cooked: 0, err: 'no_fish' }; }
    const r = await cookBatchAtRoast(ctx, await connectPresence(cli, onEvent), raw1);
    return { cooked: r.cooked };
  }
  const p = await connectPresence(cli, onEvent);
  watchLevelUps(p, ctx);
  // walk & masak via helper yang sama (ROAST world — portal pond-aware, anti koordinat nyasar)
  const r = await cookBatchAtRoast(ctx, p, raw);
  try { p.close(); } catch {}
  await flushPersist();
  return { cooked: r.cooked };
}

async function runFish(ctx) {
  const { cli, stop, onEvent } = ctx;
  const PORTAL = { x: 61 - 30.5, z: 31 - 30.5 };
  const FISH_SPOT = { x: -11.5, z: 0 };
  onEvent('🎣 Mulai mancing (protokol baru)...');
  // ROD WAJIB: server cuma push fish_spots kalau rod EQUIPPED. Mati = rod ilang.
  // Cek + grant dulu SEBELUM connect (biar gak nunggu spot 1.5 jam kayak kemarin).
  try {
    const me = await cli.me(); const bp = me.backpack || {};
    const have = new Set([...(bp.hotbar || []), ...(bp.invSlots || [])].filter(Boolean).map((s) => s.t));
    if (!have.has('tool_fishing_rod')) {
      onEvent('🧰 rod gak ada (mati?) — ambil gratis...');
      const r = await cli.grantTool('tool_fishing_rod');
      if (r && r.ok !== false) onEvent('🧰 rod ✅ diambil');
      else onEvent('❌ grant rod gagal: ' + ((r && r.error) || '?'));
    }
  } catch (e) { onEvent('⚠️ cek rod err: ' + String(e.message).slice(0, 50)); }
  let p = await connectPresence(cli, onEvent);
  watchLevelUps(p, ctx); // notif LEVEL UP ke chat
  // BAIT WAJIB: tiap catch makan 1 bait_feather. Pastikan stok dulu.
  const bait0 = await ensureBait(cli, p, onEvent, 15, stop).catch((e) => { onEvent('⚠️ bait: ' + String(e.message).slice(0, 50)); return 0; });
  onEvent(`🪶 bait siap: ${bait0}`);
  if (bait0 === 0) {
    onEvent('🛑 SKIP mancing: gak ada bait & gundukan cacing kering — coba lagi nanti');
    return { err: 'no-bait', cast: 0, fish: 0 };
  }
  let casts = 0, ok = 0, cooked = 0;
  let fishN = Number(((await cli.me().catch(() => ({}))).backpack || {}).fish || 0); // counter lokal — diupdate respons grantFishXp (hemat cli.me() tiap cast)
  let rodlessWarn = 0; // guard: nunggu spot miring tanpa rod = stop, jangan bakar waktu
  try {
    while (!stop()) {
      if (p.region !== 'pond') {
        onEvent('🚶 ke Pond...');
        // FIX: rod harus EQUIPPED SEBELUM transisi — server cuma push fish_spots kalau
        // pesan masuk pond bawa eq=tool_fishing_rod (equip setelah masuk = spot gak pernah datang)
        try { p.equip('tool_fishing_rod'); } catch {}
        // FIX 2: region apapun (eldergrove/mine/wild) → pulang ke world dulu via gotoPond
        // (dulu: walkTo portal pakai koordinat region aktif = nyasar, transisi ditolak server)
        if (p.region !== 'world') {
          if (!(await gotoPond(p, onEvent))) { onEvent('⚠️ gagal ke pond via gotoPond — retry 5 dtk'); await sleep(5000); continue; }
        } else {
          // 2-fase: jalan ke portal world (col 61, row 31 → 30.5, 0.5) → setRegion pond spawn (-18.5, 0.5)
          try { await p.walkTo(30.5, 0.5, { maxSec: 60 }); } catch {}
          if (Math.abs(p.pos.x - 30.5) < 1.5 && Math.abs(p.pos.z - 0.5) < 1.5) {
            p.setRegion('pond', -18.5, 0.5);
            let w = 0; while (p.region !== 'pond' && w < 10000) { await sleep(650); w += 1000; }
          }
          if (p.region === 'pond') {
            p.pos.x = -18.5; p.pos.z = 0;
            await p.walkTo(FISH_SPOT.x, FISH_SPOT.z, { maxSec: 12 }).catch(() => {});
          }
        }
        if (p.region !== 'pond') { await sleep(1600); continue; }
      }
      // tunggu fish_spots dari hub (datang setelah equip rod)
      let spot = null;
      {
        let waited = 0;
        while (!spot && waited < 30000 && !stop()) {
          spot = p.nearestFishSpot(p.pondTile().col, p.pondTile().row, 5);
          if (!spot) { if (waited === 0) onEvent('⏳ nunggu fish_spots...'); await sleep(500); waited += 500; }
        }
        // GUARD RODLESS: 60 dtk tanpa spot & rod gak equipped → cek & grant rod.
        // (server push fish_spots HANYA kalau rod equipped — tanpa rod = nunggu selamanya)
        if (!spot) {
          rodlessWarn++;
          if (rodlessWarn === 1) {
            onEvent('⚠️ 60 dtk gak ada spot — cek rod...');
            try {
              const me = await cli.me(); const bp = me.backpack || {};
              const have = new Set([...(bp.hotbar || []), ...(bp.invSlots || [])].filter(Boolean).map((s) => s.t));
              if (have.has('tool_fishing_rod')) {
                try { p.equip('tool_fishing_rod'); } catch {}
                onEvent('🧰 rod ada tapi gak equipped — di-equip ulang');
              } else {
                const r = await cli.grantTool('tool_fishing_rod');
                if (r && r.ok !== false) { onEvent('🧰 rod ✅ diambil ulang — equip'); try { p.equip('tool_fishing_rod'); } catch {} }
                else onEvent('❌ grant rod gagal: ' + ((r && r.error) || '?'));
              }
            } catch (e) { onEvent('⚠️ cek rod err: ' + String(e.message).slice(0, 50)); }
          } else if (rodlessWarn >= 3 && !ctx.manual) {
            onEvent(`🛑 ${rodlessWarn * 60} dtk gak ada spot (rod bermasalah?) — stop sesi fish. Restart /fish buat coba lagi.`);
            break;
          } else if (rodlessWarn >= 3) {
            // MANUAL tanpa batas: jangan stop — cycle ulang, cek rod lagi & terus tunggu spot
            onEvent(`⏳ MANUAL: ${rodlessWarn * 60} dtk gak ada spot — cek rod ulang, lanjut tunggu...`);
            rodlessWarn = 0;
          }
        } else rodlessWarn = 0;
        // semua spot di luar range 5? ambil terdekat apa pun & jalan mendekat
        if (!spot && Array.isArray(p.fishSpots) && p.fishSpots.length) {
          const pt = p.pondTile();
          let bs = null, bd = Infinity;
          for (const s of p.fishSpots) {
            const d = Math.abs(s.c - pt.col) + Math.abs(s.r - pt.row);
            if (d < bd) { bd = d; bs = s; }
          }
          if (bs) {
            const n = p.fishSpotSize || 2;
            const goCol = Math.max(2, bs.c - 2), goRow = bs.r + ((n - 1) >> 1);
            // pond tile -> pos: x = col - 19.5, z = row - 20
            await p.walkTo(goCol - 19.5, goRow - 20, { maxSec: 15 }).catch(() => {});
            spot = p.nearestFishSpot(p.pondTile().col, p.pondTile().row, 5);
          }
        }
      }
      if (!spot) { await ssleep(2000); continue; }
      const pt = p.pondTile();
      const n = p.fishSpotSize || 2;
      const dc = Math.max(spot.c - pt.col, pt.col - (spot.c + n - 1), 0);
      const dr = Math.max(spot.r - pt.row, pt.row - (spot.r + n - 1), 0);
      if (Math.max(dc, dr) > 3) {
        // pond tile -> pos: x = col - 19.5, z = row - 20 (mapping terverifikasi live)
        const ccol = Math.max(2, spot.c - 2), crow = spot.r + ((n - 1) >> 1);
        await p.walkTo(ccol - 19.5, crow - 20, { maxSec: 12 }).catch(() => {});
      }
      // SHORE FIX: jangan cast dari tengah air (keliatan bot) — pastiin berdiri di darat
      if (!(await standShoreTile(p, spot, n, onEvent))) {
        await ssleep(3000); continue;
      }
      // cast: pilih tile dlm spot (c = sisi barat spot, r tengah)
      const castCol = spot.c, castRow = spot.r + ((n - 1) >> 1);
      p.fishBiteAt = null;
      p.setFishing(castCol, castRow, 0); // wait
      casts++; ctx.bump('cast');
      // tunggu fish_bite — EVENT-DRIVEN (reaksi instan, dulu polling 1 dtk)
      const biteAt = await waitForBite(p, 20000, stop);
      if (!biteAt) { // gak ada gigitan / spot pindah — cancel & re-cast
        p.setAct(null);
        await ssleep(rnd(300, 800));
        continue;
      }
      // tunggu sampai ms habis lalu strike
      const waitMs = Math.max(0, biteAt - Date.now());
      if (waitMs > 0) await sleep(waitMs);
      p.setFishing(castCol, castRow, 1); // strike
      await sleep(FISH_STRIKE_MS);
      p.setFishing(castCol, castRow, 2); // reel
      await sleep(FISH_REEL_MS);
      try {
        const shardNum = Number(String(p.shard || '').replace(/[^0-9]/g, '')) || 1;
        const g = await cli.grantFishXp({ mountCatch: true, shardId: shardNum });
        p.setAct(null);
        if (g?.ok !== false) { ok++; ctx.bump('fish'); const nf = Number(g?.backpack?.fish); if (Number.isFinite(nf)) fishN = nf; else fishN++; onEvent(`🐟 catch ok (${ok}/${casts}) fish=${g?.backpack?.fish ?? fishN} bait=${(g?.backpack?.invSlots || []).filter(s => s && s.t === 'bait_feather').reduce((a, s) => a + (s.n || 0), 0)}`); }
        else onEvent(`❌ grant gagal: ${g?.error || '?'}`);
      } catch (e) {
        p.setAct(null);
        const m = String(e.message || '');
        if (/not_in_pond/.test(m)) p.region = 'world';
        else if (/missing_bait/.test(m)) {
          onEvent('🪶 bait habis — farm ulang...');
          p.setAct(null); try { p.setRegion('world', 0.5, 29.5); } catch {}
          const b = await ensureBait(cli, p, onEvent, 40, stop).catch(() => 0);
          onEvent(`🪶 bait siap: ${b}`);
        }
        else if (/fish_spot_required/.test(m)) onEvent('💨 spot pindah — cari spot baru');
        else onEvent('cast err: ' + m.slice(0, 40));
        await sleep(1100);
      }
      // masak tiap 8 ikan — pakai counter fishN (respons grantFishXp; buang cli.me() per cast)
      if (fishN >= 8) {
        onEvent('🍳 masak batch...');
        const r = await cookBatchAtRoast(ctx, p, fishN);
        cooked += r.cooked; fishN = Math.max(0, fishN - r.cooked);
        p = r.p || p; // WAJIB adopt — presence bisa diganti pas farm wood di dalam cook
        onEvent(`🍳 batch done: +${r.cooked} cooked (total ${cooked})`);
        // balik ke pond & re-equip rod (pola gotoPond terbukti — bukan walkTo dari world)
        // rod DI-EQUIP SEBELUM transisi (server validasi eq di pesan masuk pond)
        try { p.equip('tool_fishing_rod'); } catch {}
        if (p.region === 'pond') { // paksa keluar pond dulu biar re-entry bawa rod (fish_spots butuh itu)
          try { p.setRegion('world', 30.5, 0.5); } catch {}
          let w = 0; while (p.region !== 'world' && w < 8000) { await sleep(650); w += 1000; }
        }
        if (!(await gotoPond(p, onEvent))) onEvent('⚠️ gagal balik pond — coba loop berikutnya');
        if (p.region === 'pond') {
          try { p.equip('tool_fishing_rod'); } catch {}
          await sleep(900);
          await p.walkTo(FISH_SPOT.x, FISH_SPOT.z, { maxSec: 12 }).catch(() => {});
        }
      }
      if (!p.ready) { onEvent('🔌 reconnect...'); try { p.close(); } catch {} p = await connectPresence(cli, onEvent); }
      await humanPause(); // jeda antar cast — humanized long-tail
    }
  } finally { try { p.close(); } catch {} }
  return { casts, ok, cooked };
}

// ============ EXPORT ============


// ============ /sc — MINING DI TAMBANG (region 'mine') — stone+coal, offset tile -9.5 ============
// Node rock di mine gak di-broadcast di res_snap — discovery via brute harv (res_evt node lain = source of truth).
// Ritme: 1 swing / 2.8 dtk (client resmi mineRockDuration), hit tanpa proof — server push action_proof.
async function harvestMineNode(p, tgt, onEvent, stop) {
  const [C, R] = tgt.key.split(',').map(Number);
  const OFF = -9.5;
  p.pos.x = C + OFF; p.pos.z = (R + 1) + OFF;
  let h = 0, hm = 99, loot = null, amt = null, myProof = '';
  const onEvt = (d) => {
    if (d.by === p.myId && (d.keys || []).includes(tgt.key)) {
      h = d.h | 0; hm = d.hm | 0; if (d.actionProof) myProof = d.actionProof;
      if (d.loot) loot = d.loot; if (d.amt != null) amt = Number(d.amt) | 0;
      // pelajari kebenaran hasCoal dari ACK — simpan ke peta node
      if (d.hasCoal != null) { const cur = (p.nodes || new Map()).get(tgt.key); if (cur) cur.hasCoal = !!d.hasCoal; }
    }
    if (d.t === 'action_proof' && (d.keys || []).includes(tgt.key)) myProof = d.proof || myProof;
  };
  p.on('res_evt', onEvt); p.on('msg', onEvt);
  try {
    for (let swing = 0; swing < 10 && !stop(); swing++) {
      const mp = Math.min(1, (swing * 2800 + 1400) / 2800);
      const b = { t: 'pos', region: 'mine', x: p.pos.x, y: 0.25, z: p.pos.z, ry: 0, mov: false,
        outfit: (p.savedOutfit && Object.keys(p.savedOutfit || {}).length) ? p.savedOutfit : { outfitSchema: 15, hat: 0, top: 0, pants: 0, shoe: 0, skinTone: 1 },
        le: p.lifeEpoch | 0, tut: (p.tut != null ? p.tut : -1), act: 'mine', eq: 'tool_pickaxe', mc: C, mr: R, mp };
      try { p.presenceWs.send(JSON.stringify(b)); } catch {}
      await sleep(1400);
      if (hm < 99 && h >= hm) break;
      const hit = { t: 'harv_hit', region: 'mine', k: 'rock', keys: [tgt.key], hasCoal: !!tgt.hasCoal, hasMetal: !!tgt.hasMetal };
      if (myProof) hit.actionProof = myProof;
      try { p.presenceWs.send(JSON.stringify(hit)); } catch {}
      await sleep(1400);
      if (hm < 99 && h >= hm) break;
    }
    await sleep(600);
  } finally {
    p.removeListener('res_evt', onEvt); p.removeListener('msg', onEvt);
    p.clearAct && p.clearAct();
  }
  const felled = hm < 99 && h >= hm;
  return { felled, h, hm, loot, yield: amt != null ? amt : 6 };
}
async function runMine(ctx) {
  const { cli, stop, onEvent } = ctx;
  const MINE_GRID = []; // grid tile mine: 0..19 (peta 20x20, offset -9.5)
  for (let c = 0; c <= 19; c++) for (let r = 0; r <= 19; r++) MINE_GRID.push(`${c},${r}`);
  onEvent('⛏️ masuk TAMBANG (region mine) — mining stone+coal...');
  const p = await connectPresence(cli, onEvent);
  watchLevelUps(p, ctx);
  try { p.equip('tool_pickaxe'); } catch {}
  try { p.setRegion('mine', 0.5, 0.5); await sleep(1500); } catch {}
  for (let i = 0; i < 10 && p.region !== 'mine'; i++) await sleep(1000);
  if (p.region !== 'mine') { onEvent('⚠️ gagal masuk region mine'); return; }
  await sleep(2000);
  // tunggu lifeEpoch dari snap self (wajib buat ACK harvest di mine)
  let lw = 0; while ((p.lifeEpoch | 0) === 0 && lw < 10000) { await sleep(500); lw += 500; }
  onEvent(`🔧 lifeEpoch=${p.lifeEpoch} region=${p.region}`);
  let lastDiscovery = 0;
  // LAYOUT RESMI dari client bundle (buildMineScene): 43 tile rock di mine — gak perlu discovery
  const MINE_ROCK_TILES = '2,6 3,6 6,2 11,1 11,2 12,1 12,2 17,6 17,7 18,12 19,12 14,9 5,8 5,9 0,11 0,12 1,11 1,12 8,13 9,13 4,15 15,17 1,1 3,4 7,11 13,2 16,4 18,2 0,9 2,13 7,17 12,11 15,15 19,10 8,5 11,8 4,10 14,6 17,16 1,16 9,3 6,7 16,8'.split(' ');
  const seedRockMap = () => {
    if (!p.nodes) p.nodes = new Map();
    const now = Date.now();
    for (const k of MINE_ROCK_TILES) {
      const cur = p.nodes.get(k) || {};
      p.nodes.set(k, { kind: 'rock', hasCoal: !!cur.hasCoal, hasMetal: false, seen: now });
    }
    lastDiscovery = Date.now();
  };
  seedRockMap();
  const discover = () => seedRockMap();
  const dead = new Map();
  let stone = 0, coal = 0, metal = 0, fails = 0;
  const tileOffMine = -9.5; // offset mine resmi (bundle)
  while (!stop()) {
    ctx._lastBeat = Date.now();
    // HP watch: bats/golem ngejar — kalau HP kritis, lari ke spawn & tunggu regen
    if ((p.hp | 0) < 50) {
      onEvent(`❤️ HP ${p.hp} — kabur ke spawn, tunggu regen...`);
      try { p.setRegion('mine', 0.5, 0.5); } catch {}
      let w = 0; while ((p.hp | 0) < 90 && !stop() && w < 60000) { await sleep(2000); w += 2000; }
      dead.clear();
    }
    let tgt = pickNodeFixed(p, ['rock'], dead);
    // KUNCI: node harus di dalam grid tambang 20x20 — res_evt region lain bocor masuk peta
    while (tgt) {
      const [c0, r0] = tgt.key.split(',').map(Number);
      if (c0 >= 0 && c0 <= 19 && r0 >= 0 && r0 <= 19) break;
      dead.set(tgt.key, Date.now() + 3600000); // bukan node mine — blacklist permanen-ish
      tgt = pickNodeFixed(p, ['rock'], dead);
    }
    if (!tgt && Date.now() - lastDiscovery > 20000) discover(); // area kosong — discovery ulang
    if (!tgt) { if (process.env.KINTARA_MINE_DEBUG) onEvent(`[dbg] nodes=${[...(p.nodes||new Map()).values()].filter(n=>n.kind==='rock').length} region=${p.region} hp=${p.hp}`); await ssleep(rnd(600, 1200)); continue; }
    if (dead.size > 400) dead.clear();
    const [C, R] = tgt.key.split(',').map(Number);
    const dstx = C + tileOffMine, dstz = (R + 1) + tileOffMine;
    if (Math.abs(p.pos.x - dstx) > 0.6 || Math.abs(p.pos.z - dstz) > 0.6) {
      await p.walkTo(dstx, dstz, { maxSec: Math.min(12, 2 + Math.hypot(p.pos.x - dstx, p.pos.z - dstz) / 2) }).catch(() => {});
    }
    if ((p.hp | 0) < 50) continue; // recheck pasca jalan
    if (process.env.KINTARA_MINE_DEBUG) onEvent(`[dbg] harvest ${tgt.key} pos=(${p.pos.x.toFixed(1)},${p.pos.z.toFixed(1)})`);
    // Mine: swing lambat 2.8 dtk, tanpa early-abort — server push action_proof sendiri
    const res = await harvestMineNode(p, tgt, onEvent, stop).catch(() => ({}));
    if (process.env.KINTARA_MINE_DEBUG) onEvent(`[dbg] hasil ${tgt.key}: ${JSON.stringify(res)}`);
    if (res.felled) {
      const loot = res.loot || (tgt.hasCoal ? 'coal' : 'stone');
      const y = res.yield || 6;
      persistLootAsync(cli, loot, y);
      if (loot === 'stone') stone += y; else if (loot === 'coal') coal += y; else metal += y;
      ctx.bump('felled'); ctx.bump(loot === 'stone' ? 'stone' : loot === 'coal' ? 'coal' : 'metal');
      onEvent(`✅ tambang felled loot=${loot} x${y} (stone+${stone} coal+${coal} metal+${metal})`);
      dead.set(tgt.key, Date.now()); fails = 0;
      await humanPause();
    } else {
      dead.set(tgt.key, Date.now()); fails++;
      if (fails >= 25) { dead.clear(); fails = 0; discover(); onEvent('♻️ banyak node basi — rediscovery'); }
    }
  }
  try { p.close(); } catch {}
}
// ── SHORE FIX: bot harus berdiri di DARAT (tile di luar semua rect fishSpots = air).
// Kalau tile sekarang masih di dalam spot (tengah air!), jalan ke tile shore kandidat
// (ring keliling rect spot, jarak 1 tile) dan verifikasi lagi. Return true = aman darat.
function tileInAnySpot(col, row, spots, n) {
  for (const s of spots || []) {
    if (col >= s.c && col < s.c + n && row >= s.r && row < s.r + n) return true;
  }
  return false;
}
async function standShoreTile(p, spot, n, onEvent) {
  const spots = p.fishSpots || [spot];
  const pt = p.pondTile();
  if (!tileInAnySpot(pt.col, pt.row, spots, n)) return true; // udah darat
  // kandidat shore: keliling rect spot jarak 1 (barat, selatan, utara, timur)
  const cands = [];
  for (let r = spot.r; r < spot.r + n; r++) cands.push({ c: spot.c - 1, r });
  for (let c = spot.c; c < spot.c + n; c++) cands.push({ c, r: spot.r + n });
  for (let c = spot.c; c < spot.c + n; c++) cands.push({ c, r: spot.r - 1 });
  for (let r = spot.r; r < spot.r + n; r++) cands.push({ c: spot.c + n, r });
  const good = cands.filter((t) => !tileInAnySpot(t.c, t.r, spots, n) && t.c >= 1 && t.r >= 1);
  for (const t of good) {
    try { await p.walkTo(t.c - 19.5, t.r - 20, { maxSec: 10 }); } catch { continue; }
    const nt = p.pondTile();
    if (!tileInAnySpot(nt.col, nt.row, spots, n)) {
      if (onEvent) onEvent('🚶 geser ke darat (shore) dulu — gak mancing dari tengah air');
      return true;
    }
  }
  return false; // semua kandidat gagal — jangan cast (biar gak keliatan bot di air)
}

// ── OUTFIT: char gak boleh keliatan polos ke player lain (fallback default = telanjang = sinyal bot).
// Kalau me().outfit kosong/0 → generate outfit random, save ke server, cache. Sekali doang per connect.
const OUTFIT_MAX = { hat: 6, top: 8, pants: 6, shoe: 5 };
async function ensureOutfit(cli) {
  try {
    const me = await cli.me();
    const o = (me && me.outfit) || {};
    const dressed = !!(o && (o.top || o.pants || o.hat || o.shoe));
    if (dressed) { cli._outfitCache = o; return o; }
    const hex = () => Math.floor(Math.random() * 0xffffff);
    const outfit = {
      outfitSchema: 15, hat: rnd(OUTFIT_MAX.hat), top: rnd(OUTFIT_MAX.top), pants: rnd(OUTFIT_MAX.pants), shoe: rnd(OUTFIT_MAX.shoe),
      hatC: hex(), topC: hex(), pantsC: hex(), shoeC: hex(), strapC: hex(), skinTone: 1 + rnd(6),
      aura: null, cape: null, eyeFx: null, hatFx: null, wings: null,
      topFx: null, pantsFx: null, shoeFx: null, glasses: null,
      faceMask: null, handProp: null, torsoDecal: null, pantsPattern: null, shoeCosmetic: null,
    };
    await cli.saveOutfit({ outfit }).catch(() => {});
    cli._outfitCache = outfit;
    return outfit;
  } catch { return cli._outfitCache || null; }
}

// ── HUMAN GAP: delay antar aksi farming pakai distribusi long-tail (bukan metronom!).
// 70%: 1.5–7 dtk | 25%: 7–20 dtk (melamun sebentar) | 5%: 20–70 dtk (lihat map/cek quest).
// Dulu rnd(200,600) → 41% jeda PERSIS 5 dtk di 16k penebangan = fingerprint bot (2x restricted).
function humanGap() {
  const r = Math.random();
  if (r < 0.70) return rnd(1500, 7000);
  if (r < 0.95) return rnd(7000, 20000);
  return rnd(20000, 70000);
}
async function humanPause() { await ssleep(humanGap()); }

// ── BANK OTOMATIS (improve #6): kalau backpack >=18/24 slot, deposit semua ke bank ──
async function bankIfFull(cli, onEvent, threshold = 18) {
  const me = await cli.me();
  const used = (me.backpack.invSlots || []).filter(Boolean).length;
  if (used < threshold) return null;
  const n = await bank.depositAll(cli);
  if (n > 0) log(`[bank] otomatis deposit ${n} item (backpack ${used}/24 penuh)`);
  return n;
}

module.exports = { runRock, runWood, runCombat, runSpinner, runTutorial, runFish, runCook, connectPresence, persistLoot, pickNodeFixed, huntChickens, runMine, ensureGear, presenceInfo, bankIfFull };
