#!/usr/bin/env node
// ============================================================
// MICAPROFITA-ELSA · ORGAN 2: radar-roso-likuidasi (v3, hukum 42)
// Pendengar WS likuidasi Gate per-order realtime + MAGNET & BAHAN
// BAKAR (F2, BAGIAN 4) + kejadian realtime (BAGIAN 10).
// Siklus tulis 60s; WS hidup terus, sambung ulang dihitung jujur.
// Output: db/<koin>/radar-roso/likuidasi-nadi.json + pid-likuidasi
// Pemakaian: node scripts/radar-roso-likuidasi.mjs [KOIN]  (SUKU=1 → uji)
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import {
  bacaKonfig, tulisAtom, dirKoin, tidur, ambilJson,
  hitungF2, pocDariCandle, angka, fmtUsd,
} from './radar-roso-lib.mjs';

// FOKUS SATU JALUR: koin yang dipelajari = ELSA (perintah pemilik 2026-12-02)
const KOIN = (process.argv[2] ?? 'ELSA').toUpperCase();
const DIR = dirKoin(KOIN);
const F_NADI = path.join(DIR, 'likuidasi-nadi.json');
const F_PID = path.join(DIR, 'pid-likuidasi');
const F_EPISODE = path.join(DIR, 'episode.json');
const F_LOCK = path.join(DIR, 'likuidasi.lock');
const TULIS_MS = 60_000;
const SUKU = process.env.SUKU === '1';

fs.mkdirSync(DIR, { recursive: true });
// singleton: lockfile + cek pid hidup — organ yang hidup tidak digandakan,
// lock usang (pid sudah mati) diambil alih
if (fs.existsSync(F_LOCK)) {
  try {
    const pidLama = Number(fs.readFileSync(F_LOCK, 'utf8').trim());
    if (pidLama && pidLama !== process.pid) {
      process.kill(pidLama, 0);
      console.log(`[likuidasi ${KOIN}] sudah hidup (pid ${pidLama}) — keluar tanpa menggandakan`);
      process.exit(0);
    }
  } catch { /* pid mati — lock usang, ambil alih */ }
  fs.rmSync(F_LOCK, { force: true });
}
try {
  fs.writeFileSync(F_LOCK, String(process.pid), { flag: 'wx' });
} catch {
  console.log(`[likuidasi ${KOIN}] kunci diambil proses lain — keluar`);
  process.exit(0);
}

const konfig = bacaKonfig(KOIN);
const S = konfig.simbol;
fs.writeFileSync(F_PID, String(process.pid));
console.log(`[likuidasi ${KOIN}] organ 2 hidup pid=${process.pid} — pendengar WS Gate menyala`);

// ---------- keadaan (BAGIAN 10) ----------
const lahir = new Date().toISOString();
let pesanTotal = 0;
let kejadianKoin = 0;
let sambungUlang = 0;
let koneksi = 'PUTUS';
let kejadian = [];        // ring: { t, sisi, harga, usd, sumber, dasar }
let markCache = null;     // mark futures untuk menentukan sisi (PERKIRAAN)
let ws = null;

// episode persisten: naik saat arah target serok berbalik
function bacaEpisode() {
  try {
    const j = JSON.parse(fs.readFileSync(F_EPISODE, 'utf8'));
    return { nomor: j.episode ?? 1, arah: j.arah ?? null };
  } catch { return { nomor: 1, arah: null }; }
}
function simpanEpisode(ep) { tulisAtom(F_EPISODE, { ...ep, at: new Date().toISOString() }); }

// quanto multiplier kontrak (FAKTA) supaya USD per kejadian terukur benar
async function ambilQuanto() {
  try {
    const { j } = await ambilJson(`https://api.gateio.ws/api/v4/futures/usdt/contracts/${S.gateFutures}`);
    return Number(j.quanto_multiplier ?? 1);
  } catch { return null; }
}
let quanto = await ambilQuanto();
console.log(`[likuidasi ${KOIN}] quanto_multiplier = ${quanto ?? 'NULL (usd pakai size×price, PERKIRAAN)'}`);

// mark price untuk menentukan sisi likuidasi
async function segarkanMark() {
  try {
    const { j } = await ambilJson(`https://api.gateio.ws/api/v4/futures/usdt/tickers?contract=${S.gateFutures}`);
    markCache = Number(j[0]?.mark_price ?? j[0]?.last_price) || null;
  } catch { /* pakai mark lama */ }
}

// ---------- pendengar WS ----------
function sambung() {
  try {
    ws = new WebSocket('wss://fx-ws.gateio.ws/v4/ws/usdt');
    ws.onopen = () => {
      koneksi = 'MENDENGAR';
      ws.send(JSON.stringify({ time: Math.floor(Date.now() / 1000), channel: 'futures.limit_liquidation', event: 'subscribe', payload: [S.gateFutures] }));
      ws.send(JSON.stringify({ time: Math.floor(Date.now() / 1000), channel: 'futures.ping' }));
      console.log(`[likuidasi ${KOIN}] WS MENDENGAR — channel futures.limit_liquidation (${S.gateFutures})`);
    };
    ws.onmessage = (ev) => {
      pesanTotal++;
      let j;
      try { j = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (j.channel !== 'futures.limit_liquidation') return;
      const rows = Array.isArray(j.result) ? j.result : j.result ? [j.result] : [];
      for (const r of rows) {
        if (r.contract !== S.gateFutures) continue;
        kejadianKoin++;
        const harga = Number(r.price);
        const size = Number(r.size ?? 0);
        const usd = Math.abs(size * (quanto ?? 1) * (harga || markCache || 0));
        // sisi: harga jauh di bawah mark = long yang dilikuidasi (panen bawah);
        // di atas mark = short yang dimakan (serok atas) — inference dilabel PERKIRAAN
        const sisi = markCache && harga
          ? (harga < markCache * 0.997 ? 'LONG' : harga > markCache * 1.003 ? 'SHORT' : 'NULL')
          : 'NULL';
        const dasar = sisi === 'NULL' ? 'ASUMSI' : 'PERKIRAAN';
        kejadian.unshift({
          t: Number(r.time) ? Number(r.time) * 1000 : Date.now(),
          sisi, harga, usd: Number(usd.toFixed(2)),
          sumber: `Gate WS limit_liquidation size=${size} quanto=${quanto ?? 'NULL'} mark=${markCache ?? 'NULL'}`,
          dasar,
        });
        if (kejadian.length > 500) kejadian.length = 500;
      }
    };
    ws.onerror = () => { /* onclose yang menangani */ };
    ws.onclose = () => {
      koneksi = 'PUTUS';
      sambungUlang++;
      console.log(`[likuidasi ${KOIN}] WS PUTUS — sambung ulang #${sambungUlang}`);
      setTimeout(sambung, 5000);
    };
    // ping tiap 20s agar koneksi tidak dibuang venue
    clearInterval(ws._ping);
    ws._ping = setInterval(() => {
      if (ws.readyState === 1) ws.send(JSON.stringify({ time: Math.floor(Date.now() / 1000), channel: 'futures.ping' }));
    }, 20_000);
  } catch (e) {
    koneksi = 'PUTUS';
    sambungUlang++;
    setTimeout(sambung, 8000);
  }
}

async function hargaKini() {
  try {
    const { j } = await ambilJson(`https://api.gateio.ws/api/v4/spot/tickers?currency_pair=${S.gateSpot}`);
    return Number(j[0]?.last) || null;
  } catch { return markCache; }
}

async function pocFallback() {
  try {
    const fp = path.join(DIR, 'oi-deret.json');
    if (fs.existsSync(fp)) {
      const j = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (j.poc) return j.poc;
    }
    const { j } = await ambilJson(`https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=${S.gateSpot}&interval=1h&limit=200`);
    const candles = j.map((a) => ({ t: Number(a[0]), o: Number(a[5]), h: Number(a[3]), l: Number(a[4]), c: Number(a[2]), v: Number(a[1]) })).filter((c) => c.c > 0);
    return pocDariCandle(candles);
  } catch { return null; }
}

async function satuTulis() {
  await segarkanMark();
  const harga = await hargaKini();
  if (!harga) { console.log(`[likuidasi ${KOIN}] harga NULL — tulis nadi ditunda`); return null; }
  const ep = bacaEpisode();
  const k24 = kejadian.filter((k) => Date.now() - k.t < 24 * 3600e3);
  const f2 = hitungF2({ harga, kejadian: k24, poc: await pocFallback(), episode: ep.nomor });
  // episode naik bila arah target serok berbalik
  if (ep.arah && f2.targetSerok.arah !== ep.arah) { ep.nomor += 1; simpanEpisode({ nomor: ep.nomor, arah: f2.targetSerok.arah }); }
  else simpanEpisode({ nomor: ep.nomor, arah: f2.targetSerok.arah });

  const terakhir = kejadian[0] ?? null;
  const payload = {
    at: new Date().toISOString(), koin: KOIN, organ: 'radar-roso-v3-organ2',
    koneksi,
    kejadianKoin, pesanTotal, sambungUlang,
    sejakLahir: lahir,
    klasterTerakhir: terakhir ? { sisi: terakhir.sisi, usd: terakhir.usd, harga: terakhir.harga, waktu: new Date(terakhir.t).toISOString(), dasar: terakhir.dasar } : null,
    kejadian: kejadian.slice(0, 30),
    f2,
    hargaKini: harga,
    catatanJujur: [
      'sisi kejadian ditentukan dari harga vs mark (PERKIRAAN) — Gate tidak menandai sisi secara langsung',
      `quanto_multiplier ${quanto ?? 'NULL'} — bila NULL, usd kejadian = size×price (PERKIRAAN)`,
      'klaster dibangun hanya dari kejadian yang tersiar WS; likuidasi besar lintas venue lain tak terlihat — NULL jujur',
    ],
  };
  tulisAtom(F_NADI, payload);
  console.log(`[likuidasi ${KOIN}] nadi ditulis — ${kejadianKoin} kejadian · target ${f2.targetSerok.arah} @ ${angka(f2.targetSerok.harga, 5)} · ep ${f2.episode}`);
  return payload;
}

if (SUKU) {
  await segarkanMark();
  await satuTulis();
} else {
  sambung();
  for (;;) {
    try { await satuTulis(); } catch (e) { console.log(`[likuidasi ${KOIN}] tulis gagal: ${e.message} — tetap hidup`); }
    await tidur(TULIS_MS);
  }
}
