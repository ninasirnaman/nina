#!/usr/bin/env node
// ============================================================
// MICAPROFITA-ELSA · ORGAN 1: radar-roso (radar-roso-v3, hukum 42)
// Siklus 300s — strip pasar derivatif (BAGIAN 2) + 12 sumber
// (BAGIAN 1) + MESIN ARAH/ARUS V1 (F1, BAGIAN 3).
// Output: db/<koin>/radar-roso/radar.json + pid
// Pemakaian: node scripts/radar-roso.mjs [KOIN]   (SUKU=1 → satu siklus uji)
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import {
  bacaKonfig, tulisAtom, tanamTemplate, dirKoin, tidur, rpcList,
  ambilJson, ukur, hitungF1, pocDariCandle, angka, pctStr, fmtUsd, clamp,
} from './radar-roso-lib.mjs';

// FOKUS SATU JALUR: koin yang dipelajari = ELSA (perintah pemilik 2026-12-02 —
// "koin lain itu beda jalur"). Argumen selain ELSA ditolak oleh seedKonfig.
const KOIN = (process.argv[2] ?? 'ELSA').toUpperCase();
const DIR = dirKoin(KOIN);
const F_RADAR = path.join(DIR, 'radar.json');
const F_PID = path.join(DIR, 'pid');
const F_LOCK = path.join(DIR, 'radar.lock');
const SIKLUS_MS = 300_000;
const SUKU = process.env.SUKU === '1';

// singleton — organ yang hidup tidak digandakan (flock gaya siklus-mandiri)
fs.mkdirSync(DIR, { recursive: true });
// singleton: lockfile + cek pid hidup — organ yang hidup tidak digandakan,
// lock usang (pid sudah mati) diambil alih
if (fs.existsSync(F_LOCK)) {
  try {
    const pidLama = Number(fs.readFileSync(F_LOCK, 'utf8').trim());
    if (pidLama && pidLama !== process.pid) {
      process.kill(pidLama, 0);
      console.log(`[radar-roso ${KOIN}] sudah hidup (pid ${pidLama}) — keluar tanpa menggandakan`);
      process.exit(0);
    }
  } catch { /* pid mati — lock usang, ambil alih */ }
  fs.rmSync(F_LOCK, { force: true });
}
try {
  fs.writeFileSync(F_LOCK, String(process.pid), { flag: 'wx' });
} catch {
  console.log(`[radar-roso ${KOIN}] kunci diambil proses lain — keluar`);
  process.exit(0);
}

const konfig = bacaKonfig(KOIN);
tanamTemplate(KOIN);
fs.writeFileSync(F_PID, String(process.pid));
console.log(`[radar-roso ${KOIN}] organ 1 hidup pid=${process.pid} siklus=${SIKLUS_MS / 1000}s`);

const S = konfig.simbol;
const RPCS = rpcList(konfig.rantai); // ELSA = Base

async function rpcRantai(method, params) {
  let err;
  for (const url of RPCS) {
    try {
      const r = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(9000),
      });
      const j = await r.json();
      if (j.result != null) return j.result;
      err = new Error(j.error?.message ?? 'hasil kosong');
    } catch (e) { err = e; }
  }
  throw err ?? new Error(`RPC ${konfig.rantai} gagal semua`);
}

async function stripPasar(catatan) {
  // ---- 1) Gate futures kontrak: funding indicative, mark, index, OI users
  const gKontrak = await ukur('1. Gate futures kontrak (funding, OI, mark)', async () => {
    const { j, ms, at } = await ambilJson(`https://api.gateio.ws/api/v4/futures/usdt/contracts/${S.gateFutures}`);
    return `mark ${j.mark_price ?? 'NULL'} · index ${j.index_price ?? 'NULL'} · funding indicative ${pctStr(Number(j.funding_rate_indicative ?? 0) * 100, 4)} · komisi long ${j.long_users ?? 'NULL'} / short ${j.short_users ?? 'NULL'} user — sumber Gate v4 ditarik ${at} (${ms}ms)`;
  });

  // ---- 2) Gate contract_stats 5m
  const gStats5m = await ukur('2. Gate contract_stats 5m (OI, LSR, likuidasi)', async () => {
    const { j, at } = await ambilJson(`https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=${S.gateFutures}&interval=5m&limit=6`);
    if (!j.length) throw new Error('kosong');
    // baris interval muda bisa 0 — ambil baris terakhir yang benar-benar terisi (FAKTA)
    const r = [...j].reverse().find((x) => Number(x.lsr_taker) > 0) ?? j[j.length - 1];
    lsrTaker5m = Number(r.lsr_taker); lsrAkun5m = Number(r.lsr_account);
    return `OI ${angka(Number(r.open_interest))} koin / ${fmtUsd(Number(r.open_interest_usd))} · lsr_taker ${angka(r.lsr_taker, 2)} · lsr_akun ${angka(r.lsr_account, 3)} · top L/S ${angka(r.top_long_size)} / ${angka(r.top_short_size)} · liq L/S ${fmtUsd(Number(r.long_liq_usd_new || 0))}/${fmtUsd(Number(r.short_liq_usd_new || 0))} — ditarik ${at}`;
  });

  // ---- 3) Gate contract_stats 1h (riwayat panjang → delta OI 12j)
  const gStats1h = await ukur('3. Gate contract_stats 1h (riwayat panjang)', async () => {
    const { j, at } = await ambilJson(`https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=${S.gateFutures}&interval=1h&limit=14`);
    if (!j.length) throw new Error('kosong');
    const kini = j[j.length - 1];
    const lama = j.find((x) => Date.now() / 1000 - Number(x.time) >= 12 * 3600) ?? j[0];
    oiKini = Number(kini.open_interest); oiUsdKini = Number(kini.open_interest_usd);
    topLong = Number(kini.top_long_size); topShort = Number(kini.top_short_size);
    if (lama && Number(lama.open_interest) > 0) deltaOI12j = ((oiKini - Number(lama.open_interest)) / Number(lama.open_interest)) * 100;
    return `${j.length} titik 1j · OI ${angka(oiKini)} · delta 12j ${pctStr(deltaOI12j, 1)} — ditarik ${at}`;
  });

  // ---- 4) Gate funding history (100 titik)
  const gFunding = await ukur('4. Gate funding history (100 titik)', async () => {
    const { j, at } = await ambilJson(`https://api.gateio.ws/api/v4/futures/usdt/funding_rate?contract=${S.gateFutures}&limit=100`);
    if (!j.length) throw new Error('kosong');
    const pairs = j.map((x) => ({ r: Number(x.r), t: Number(x.t) })).filter((p) => Number.isFinite(p.r) && Number.isFinite(p.t)).sort((a, b) => a.t - b.t);
    fundingKini = pairs[pairs.length - 1].r;
    fundingMean = pairs.reduce((s, p) => s + p.r, 0) / pairs.length;
    fundingRiwayat = pairs.slice(-6).map((p) => `${p.r}@${new Date(p.t * 1000).toISOString().slice(0, 16)}`).join(' ');
    return `${pairs.length} titik · kini ${pctStr(fundingKini * 100, 4)} · rata ${pctStr(fundingMean * 100, 4)} — ditarik ${at}`;
  });

  // ---- 5) Gate spot order book (dinding, imbalance)
  const gOb = await ukur('5. Gate spot order book (dinding, imbalance)', async () => {
    const { j, at } = await ambilJson(`https://api.gateio.ws/api/v4/spot/order_book?currency_pair=${S.gateSpot}&limit=20`);
    const bid = (j.bids ?? []).reduce((s, [_, v]) => s + Number(_) * Number(v), 0);
    const ask = (j.asks ?? []).reduce((s, [_, v]) => s + Number(_) * Number(v), 0);
    if (bid + ask <= 0) throw new Error('kosong');
    bidImbalance = (bid - ask) / (bid + ask);
    return `bid ${fmtUsd(bid)} vs ask ${fmtUsd(ask)} · imbalance ${bidImbalance.toFixed(3)} — ditarik ${at}`;
  });

  // ---- 6) Gate spot ticker (harga acuan)
  const gTicker = await ukur('6. Gate spot ticker (harga acuan)', async () => {
    const { j, at } = await ambilJson(`https://api.gateio.ws/api/v4/spot/tickers?currency_pair=${S.gateSpot}`);
    if (!j.length) throw new Error('kosong');
    hargaSpot = Number(j[0].last);
    chg24j = Number(j[0].change_percentage);
    return `last ${angka(hargaSpot, 5)} · 24j ${pctStr(chg24j, 2)} · hi/lo ${angka(Number(j[0].high_24h), 5)}/${angka(Number(j[0].low_24h), 5)} · vol ${fmtUsd(Number(j[0].quote_volume))} — ditarik ${at}`;
  });

  // ---- 7) BingX perp OI + premium lintas venue
  const gBingx = await ukur('7. BingX perp OI (premium lintas venue)', async () => {
    const a = await ambilJson(`https://open-api.bingx.com/openApi/swap/v2/quote/premiumIndex?symbol=${S.bingx}`);
    const b = await ambilJson(`https://open-api.bingx.com/openApi/swap/v2/quote/openInterest?symbol=${S.bingx}`);
    markFutures = Number(a.j.data?.markPrice);
    const oi = Number(b.j.data?.openInterest);
    if (hargaSpot && markFutures) premiumBingxPct = ((markFutures - hargaSpot) / hargaSpot) * 100;
    return `mark ${angka(markFutures, 5)} (premium spot ${pctStr(premiumBingxPct, 2)}) · OI ${angka(oi, 0)} koin · funding ${pctStr(Number(a.j.data?.lastFundingRate ?? 0) * 100, 4)} — ditarik ${a.at}`;
  });

  // ---- 8) MEXC spot (premium lintas venue)
  const gMexc = await ukur('8. MEXC spot (premium lintas venue)', async () => {
    const { j, at } = await ambilJson(`https://api.mexc.com/api/v3/ticker/price?symbol=${S.mexc}`);
    const p = Number(j.price);
    if (!p) throw new Error('kosong');
    const prem = hargaSpot ? ((p - hargaSpot) / hargaSpot) * 100 : null;
    return `harga ${angka(p, 5)} · premium vs Gate ${pctStr(prem, 2)} — ditarik ${at}`;
  });

  // ---- 9) Rantai Base (kontrak + totalSupply via eth_call)
  const gRantai = await ukur(`9. Rantai ${konfig.rantai} (saldo & usia dompet)`, async () => {
    if (!konfig.kontrak) throw new Error('kontrak NULL jujur — isi konfig.json');
    const code = await rpcRantai('eth_getCode', [konfig.kontrak, 'latest']);
    if (!code || code === '0x') throw new Error('bukan kontrak');
    const sup = await rpcRantai('eth_call', [{ to: konfig.kontrak, data: '0x18160ddd' }, 'latest']); // totalSupply()
    const total = parseInt(sup, 16) / Math.pow(10, konfig.desimal);
    return `kontrak hidup di ${konfig.rantai} · totalSupply ${angka(total / 1e9, 2)}M ${KOIN} (FAKTA rantai) · dompet tua ${(konfig.dompetTua.length)} terdaftar — ${new Date().toISOString()}`;
  });

  // ---- 10) Explorer sapu holder (BscScan API; butuh key)
  const gHolder = await ukur('10. Explorer sapu holder (daftar pemegang top)', async () => {
    const key = process.env.BSCSCAN_API_KEY ?? '';
    if (!key) throw new Error('BSCSCAN_API_KEY belum diset — NULL jujur, sumber tidak dikarang (sapu holder lanjut via dompet-hold-penambang)');
    const { j } = await ambilJson(`https://api.bscscan.com/api?module=token&action=tokenholderlist&contractaddress=${konfig.kontrak}&page=1&offset=20&apikey=${key}`);
    if (j.status !== '1') throw new Error(j.message ?? 'ditolak');
    return `${(j.result ?? []).length} pemegang top tergali (FAKTA BscScan) — ${new Date().toISOString()}`;
  });

  // ---- 11) Pendengar WS likuidasi (status dari organ 2)
  const gWs = await ukur('11. Pendengar WS likuidasi (per-order realtime)', async () => {
    const fp = path.join(DIR, 'likuidasi-nadi.json');
    if (!fs.existsSync(fp)) throw new Error('nadi likuidasi belum lahir — organ 2 belum bernapas');
    const j = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const umur = Date.now() - new Date(j.at).getTime();
    if (umur > 4 * 60_000) throw new Error(`nadi ${Math.round(umur / 60000)} mnt usang — organ 2 mati`);
    if (j.koneksi !== 'MENDENGAR') throw new Error(`koneksi ${j.koneksi}`);
    return `${j.kejadianKoin} kejadian ${KOIN} · ${j.pesanTotal} pesan · sambung ulang ${j.sambungUlang} · klaster terakhir ${j.klasterTerakhir ? `${j.klasterTerakhir.sisi} ${fmtUsd(j.klasterTerakhir.usd)} @ ${angka(j.klasterTerakhir.harga, 5)}` : 'NULL'}`;
  });

  // ---- 12) Sumber gelap terjadwal (lapisan-4)
  const gGelap = await ukur('12. Sumber gelap terjadwal (lapisan-4 blog/mirror)', async () => {
    const hidup = [];
    for (const s of konfig.sumberGelap ?? []) {
      if (!s.url) { hidup.push(`${s.nama}: URL kosong — NULL jujur`); continue; }
      try {
        const r = await fetch(s.url, { signal: AbortSignal.timeout(9000) });
        hidup.push(`${s.nama}: HTTP ${r.status} (${r.ok ? 'HIDUP' : 'DITOLAK'})`);
      } catch (e) { hidup.push(`${s.nama}: MATI (${e.message.slice(0, 40)})`); }
    }
    if (!hidup.length) throw new Error('daftar gelap kosong');
    return hidup.join(' · ');
  });

  catatan.push(...[gKontrak, gStats5m, gStats1h, gFunding, gOb, gTicker, gBingx, gMexc, gRantai, gHolder, gWs, gGelap]);
  return { gStats5m, gTicker };
}

function stripMentah() {
  return {
    hargaSpotTerakhir: hargaSpot, chg24j,
    markFutures: markFutures ?? hargaSpot,
    oiKoin: oiKini, oiUsd: oiUsdKini,
    fundingKini, fundingMean,
    fundingRiwayat,
    lsrTaker: lsrTaker5m, lsrAkun: lsrAkun5m,
    topTraderLong: topLong, topTraderShort: topShort,
    deltaOI12j, takerSkew1j: lsrTaker5m,
    bidImbalance,
    premiumFuturesPct: premiumBingxPct,
    liqLong24jUsd: liqLongUsd, liqShort24jUsd: liqShortUsd,
    sumberWaktu: new Date().toISOString(),
  };
}

// state sementara antar probe (diisi stripPasar)
let lsrTaker5m = null, lsrAkun5m = null, liqLongUsd = 0, liqShortUsd = 0;
let hargaSpot = null, chg24j = null, markFutures = null, oiKini = null, oiUsdKini = null, topLong = null, topShort = null;
let deltaOI12j = null, fundingKini = null, fundingMean = null, fundingRiwayat = '', bidImbalance = null, premiumBingxPct = null;

// BAGIAN 2 juga minat liq USD dari stats 5m — ambil dari probe 2 langsung:
async function pungutLiq(catatan) {
  try {
    const { j } = await ambilJson(`https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=${S.gateFutures}&interval=1h&limit=24`);
    const k = j[j.length - 1] ?? {};
    liqLongUsd = Number(k.long_liq_usd_new || k.long_liq_usd || 0);
    liqShortUsd = Number(k.short_liq_usd_new || k.short_liq_usd || 0);
  } catch { /* diakui NULL jujur */ }
}

async function satuSiklus() {
  const t0 = new Date().toISOString();
  const catatan = [];
  const stripBagian = await stripPasar(catatan);
  if (!stripBagian.gTicker.status.includes('HIDUP')) catatan.push({
    nama: 'harga acuan', status: 'MATI', hasil: 'Gate ticker gagal — F1 turun ke ASUMSI', at: t0,
  });
  await pungutLiq(catatan);
  const strip = stripMentah();

  // deret OI + POC (untuk panel & F2 organ 2 menyusul)
  let poc = null;
  try {
    const { j } = await ambilJson(`https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=${S.gateSpot}&interval=1h&limit=200`);
    const candles = j.map((a) => ({ t: Number(a[0]), o: Number(a[5]), h: Number(a[3]), l: Number(a[4]), c: Number(a[2]), v: Number(a[1]) }))
      .filter((c) => c.c > 0).sort((a, b) => a.t - b.t);
    poc = pocDariCandle(candles);
    tulisAtom(path.join(DIR, 'oi-deret.json'), { at: t0, poc, candles: candles.slice(-200) });
  } catch { /* diakui */ }

  const f1 = hitungF1({ strip, bobot: konfig.bobotF1 });

  const payload = {
    at: t0, koin: KOIN, organ: 'radar-roso-v3-organ1',
    klaim: konfig.kontrak ? `MEKANIK DALANG — koin ${konfig.nama} (${konfig.rantai}) kontrak ${konfig.kontrak}` : 'kontrak NULL jujur — isi konfig.json',
    sumber: catatan,
    strip,
    f1,
    poc,
    catatanJujur: [
      'satuan lsr_taker Gate ditebak (persen vs rasio) — dilabel CAMPURAN/PERKIRAAN',
      'delta OI 12j dari rentang titik 1j pertama yang >= 12 jam — bisa mundur lebih tua',
      'likuidasi USD 24j dari stats 1h terakhir (akumulasi interval) — bukan total harian murni',
      'premium lintas venue pakai BingX mark vs Gate spot — MEXC hanya ditulis di sumber 8',
      'dompet tua & harga beli rantai belum tergali sampai pemilik mengisi konfig.dompetTua — NULL jujur',
    ],
  };
  tulisAtom(F_RADAR, payload);
  const hidup = catatan.filter((c) => c.status === 'HIDUP').length;
  console.log(`[radar-roso ${KOIN}] radar.json ditulis — sumber ${hidup}/${catatan.length} HIDUP · F1 ${f1.arah} skor ${f1.skor} · BBM ${f1.bbm}`);
}

if (SUKU) {
  await satuSiklus();
} else {
  for (;;) {
    try { await satuSiklus(); } catch (e) { console.log(`[radar-roso ${KOIN}] siklus gagal: ${e.message} — tetap hidup`); }
    await tidur(SIKLUS_MS);
  }
}
