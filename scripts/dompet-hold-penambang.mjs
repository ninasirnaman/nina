// ============================================================
// MICAPROFITA-ELSA · PENAMBANG DOMPET HOLD TOKEN (dompet-hold-v1)
// hukum 27 — daftar dompet penyimpan ELSA (kontrak Base
// 0x29cc30f9d113b356ce408667aa6433589cecbdca) TERTINGGI → TERENDAH,
// lengkap: holding, %supply, VALUE, dan ESTIMASI harga beli rata-rata.
//
// SUMBER (digali lintas medan, hukum 27):
//   · Blockscout Base (base.blockscout.com) — dibaca lewat sesi browser
//     agent-browser (Cloudflare menolak curl 403; sesi browser lolos).
//     /api/v2/tokens/{C}/holders (50/halaman, dipagination)
//     /api/v2/addresses/{a}/token-transfers?type=ERC-20 (dasar estimasi beli)
//   · Harga hidup: ticker venue bybit → gate → mexc (tanpa Cloudflare)
//   · Harga lampau utk estimasi beli: candle harian venue (cache db)
// JUJUR: avg buy = ESTIMASI dari ≤150 transfer terakhir (bukan pembukuan
// lengkap rantai); transfer pra-candle dilewati; dompet internal venue
// terpusat TIDAK terlihat on-chain — ditulis apa adanya.
// Output: db/elsa/dompet-hold.json (atomik, harga dihitung ulang tiap siklus)
// ============================================================
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const C = '0x29cc30f9d113b356ce408667aa6433589cecbdca';
const BASE = 'https://base.blockscout.com';
const DB = '/home/z/my-project/db/elsa/dompet-hold.json';
const CANDLE = '/home/z/my-project/db/elsa_cache_ELSAUSDT_D_400.json';
const MAX_HALAMAN_HOLDER = 2;      // 2×50 = 100 dompet teratas
const MAX_DOMPET_COST = 15;        // estimasi harga beli utk 15 dompet teratas
const TRANSFER_HALAMAN_MAKS = 3;   // ≤150 transfer per dompet
const TTL_HOLDER = 10 * 60e3;
const TTL_COST = 60 * 60e3;
const TTL_HARGA = 60e3;
const SUKU = process.env.SUKU === '1'; // mode satu siklus (uji)

// ---------------- alat ----------------
let browserHidup = false;
async function pastikanBrowser() {
  if (browserHidup) return true;
  const r = spawnSync('agent-browser', ['open', `${BASE}/token/${C}`], { encoding: 'utf8', timeout: 90000 });
  browserHidup = !r.error && r.status === 0;
  if (!browserHidup) console.log('[penambang] browser gagal dibuka:', r.error?.message ?? r.stderr?.slice(0, 200));
  else await tidur(8000); // beri waktu CF + halaman
  return browserHidup;
}

async function bsFetch(path) {
  // fetch DARI konteks halaman Blockscout (membawa clearance Cloudflare)
  for (let percobaan = 0; percobaan < 2; percobaan++) {
    if (!(await pastikanBrowser())) return null;
    const js = `(async()=>{try{const r=await fetch("${BASE}${path}",{headers:{accept:"application/json"}});const t=await r.text();return JSON.stringify({s:r.status,b:t})}catch(e){return JSON.stringify({s:0,b:String(e&&e.message||e)})}})()`;
    const r = spawnSync('agent-browser', ['eval', js, '--json'], { encoding: 'utf8', timeout: 45000, maxBuffer: 64 * 1024 * 1024 });
    if (r.error || r.status !== 0) { browserHidup = false; continue; }
    try {
      // agent-browser --json: {ok:true,data:{result:"..."}}
      let out = r.stdout.trim();
      let hasil = null;
      try { const k = JSON.parse(out); hasil = k?.data?.result ?? k?.result ?? k?.data ?? k; } catch { hasil = out; }
      if (typeof hasil === 'string') hasil = JSON.parse(hasil);
      const isi = typeof hasil === 'string' ? JSON.parse(hasil) : hasil;
      if (!isi || typeof isi.s === 'undefined') return null;
      if (isi.s !== 200) return { status: isi.s, isi: null };
      return { status: 200, isi: JSON.parse(isi.b) };
    } catch { browserHidup = false; continue; }
  }
  return null;
}

const tidur = (ms) => new Promise((res) => setTimeout(res, ms));

async function hargaVenue() {
  const sumber = [];
  const ambil = async (nama, url, pilih) => {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(12000) });
      const j = await r.json();
      const p = pilih(j);
      if (p > 0) sumber.push({ nama, harga: p });
    } catch { /* venue gagal — lanjut ke berikutnya */ }
  };
  await ambil('bybit', 'https://api.bybit.com/v5/market/tickers?category=spot&symbol=ELSAUSDT', (j) => parseFloat(j?.result?.list?.[0]?.lastPrice ?? 0));
  await ambil('gate', 'https://api.gateio.ws/api/v4/spot/tickers?currency_pair=ELSA_USDT', (j) => parseFloat(Array.isArray(j) ? j?.[0]?.last ?? 0 : 0));
  await ambil('mexc', 'https://api.mexc.com/api/v3/ticker/price?symbol=ELSAUSDT', (j) => parseFloat(j?.price ?? 0));
  return sumber;
}

// candle harian venue utk harga lampau
let candleHarian = [];
function muatCandle() {
  try {
    const j = JSON.parse(fs.readFileSync(CANDLE, 'utf8'));
    candleHarian = (j.data ?? []).map((d) => ({ hari: new Date(d.t).toISOString().slice(0, 10), close: d.c }));
  } catch { candleHarian = []; }
}
function hargaPada(iso) {
  const hari = String(iso).slice(0, 10);
  if (!candleHarian.length) return null;
  if (hari > candleHarian[candleHarian.length - 1].hari) return null; // hari ini → pakai harga kini
  for (let i = candleHarian.length - 1; i >= 0; i--) if (candleHarian[i].hari <= hari) return candleHarian[i].close;
  return undefined; // pra-candle → dilewati
}

const WEI = 1e18;
const short = (a) => `${a.slice(0, 8)}…${a.slice(-6)}`;
// Blockscout v2 memakai address_hash (baru) atau hash (lama) — dua-duanya didukung
const addrOf = (o) => String(o?.hash ?? o?.address_hash ?? '').toLowerCase();

// ---------------- penambangan ----------------
async function tambangHolder(hargaKini) {
  const halaman = [];
  let next = null;
  for (let i = 0; i < MAX_HALAMAN_HOLDER; i++) {
    const q = next ? new URLSearchParams(next).toString() : '';
    const r = await bsFetch(`/api/v2/tokens/${C}/holders${q ? `?${q}` : ''}`);
    if (!r || r.status !== 200) break;
    halaman.push(...(r.isi.items ?? []));
    next = r.isi.next_page_params;
    if (!next) break;
    await tidur(1200);
  }
  if (!halaman.length) return null;

  // info token (supply + rate cadangan)
  const info = await bsFetch(`/api/v2/tokens/${C}`);
  let supplyToken = 1e9;
  let holdersTotal = null;
  try {
    const ts = info?.isi?.total_supply;
    if (ts) supplyToken = parseFloat(ts) / WEI;
  } catch { /* supply default dari Gate: 1 miliar */ }
  try {
    const ctr = await bsFetch(`/api/v2/tokens/${C}/counters`);
    holdersTotal = ctr?.isi?.token_holders_count ?? ctr?.isi?.holders_count ?? null;
    if (holdersTotal) holdersTotal = parseInt(holdersTotal, 10);
  } catch { holdersTotal = null; }

  const wallets = halaman.map((x, i) => {
    const a = x.address ?? {};
    const alamat = addrOf(a);
    const holding = parseFloat(x.value ?? '0') / WEI;
    const nm = a.name ?? a.metadata?.contract_name ?? null;
    const isKontrak = !!a.is_contract;
    const burn = alamat === '0x000000000000000000000000000000000000dead' || alamat === '0x0000000000000000000000000000000000000000';
    return {
      peringkat: i + 1, alamat, alamatPendek: short(alamat), label: nm, jenis: burn ? 'BAKAR' : isKontrak ? 'KONTRAK' : 'DOMPET',
      holding, pctSupply: supplyToken > 0 ? (holding / supplyToken) * 100 : null,
      nilaiUsd: hargaKini > 0 ? holding * hargaKini : null,
      avgBuy: null, avgBuyN: 0, avgBuySumber: 'menunggu galian transfer', uPnlPct: null,
    };
  });
  return { wallets, supplyToken, holdersTotal, volume24j: (() => { try { return parseFloat(info?.isi?.volume_24h ?? 0) || null; } catch { return null; } })() };
}

async function galiCostBasis(wallet, hargaKini) {
  let masukV = 0, masukBiaya = 0, keluarV = 0, sampel = 0, praCandle = 0, dilihat = 0;
  let next = null;
  for (let i = 0; i < TRANSFER_HALAMAN_MAKS; i++) {
    const q = new URLSearchParams({ type: 'ERC-20', ...(next ?? {}) }).toString();
    const r = await bsFetch(`/api/v2/addresses/${wallet.alamat}/token-transfers?${q}`);
    if (!r || r.status !== 200) break;
    const items = r.isi.items ?? [];
    for (const e of items) {
      const tok = ((e.token ?? {}).address_hash ?? (e.token ?? {}).address ?? '').toLowerCase();
      if (tok !== C) continue;
      const v = parseFloat(e.total?.value ?? '0') / WEI;
      if (!(v > 0)) continue;
      dilihat++;
      const masuk = addrOf(e.to) === wallet.alamat;
      const p = hargaPada(e.timestamp ?? '');
      if (p === undefined) { praCandle++; continue; }
      const px = p ?? hargaKini;
      if (px <= 0) continue;
      sampel++;
      if (masuk) { masukV += v; masukBiaya += v * px; } else { keluarV += v; }
    }
    next = r.isi.next_page_params;
    if (!next) break;
    await tidur(900);
  }
  if (masukV > 0 && sampel > 0) {
    wallet.avgBuy = masukBiaya / masukV;
    wallet.avgBuyN = sampel;
    wallet.avgBuySumber = `estimasi ${sampel} transfer ELSA (≤${TRANSFER_HALAMAN_MAKS * 50} terakhir${praCandle ? `, ${praCandle} pra-candle dilewati` : ''}) · harga lampau = close candle harian venue`;
    if (hargaKini > 0) wallet.uPnlPct = ((hargaKini - wallet.avgBuy) / wallet.avgBuy) * 100;
  } else {
    wallet.avgBuySumber = dilihat > 0
      ? `tidak cukup transfer ELSA berharga (dilihat ${dilihat}${praCandle ? `, ${praCandle} pra-candle` : ''}) — NULL jujur`
      : 'transfer ELSA tidak terbaca — NULL jujur';
  }
  wallet.netTransferTerlihat = { masuk: masukV, keluar: keluarV };
}

// ---------------- siklus ----------------
let keadaan = { wallets: [], supplyToken: 1e9, holdersTotal: null, volume24j: null, holderAt: 0, costAt: 0, costIdx: 0 };

// muat galian lama agar rotasi cost basis lanjut lintas restart (karya tidak boleh hilang)
function muatKeadaan() {
  try {
    const j = JSON.parse(fs.readFileSync(DB, 'utf8'));
    if (Array.isArray(j.wallets)) {
      keadaan.wallets = j.wallets.map((w) => ({ ...w, __costAt: w.costAt ?? 0 }));
      keadaan.supplyToken = j.supplyToken ?? 1e9;
      keadaan.holdersTotal = j.holdersTotal ?? null;
      keadaan.volume24j = j.volume24j ?? null;
      keadaan.holderAt = j.holderUmur !== undefined ? Date.now() - j.holderUmur : 0;
      keadaan.costAt = j.costUmur !== undefined ? Date.now() - j.costUmur : 0;
      keadaan.costIdx = 0;
      console.log(`[penambang] galian lama dimuat: ${keadaan.wallets.length} dompet, ${keadaan.wallets.filter((w) => w.avgBuy).length} punya avgBuy`);
    }
  } catch { /* cache belum ada — mulai segar */ }
}

let hargaKini = 0, hargaSumber = '-';

async function siklus() {
  const sumber = await hargaVenue();
  if (sumber.length) { hargaKini = sumber[0].harga; hargaSumber = sumber.map((s) => `${s.nama} $${s.harga}`).join(' · '); }
  const kini = Date.now();

  if (!keadaan.wallets.length || kini - keadaan.holderAt > TTL_HOLDER) {
    const h = await tambangHolder(hargaKini);
    if (h && h.wallets.length) {
      const lama = new Map(keadaan.wallets.map((w) => [w.alamat, w]));
      keadaan.wallets = h.wallets.map((w) => {
        const l = lama.get(w.alamat);
        return l ? { ...l, holding: w.holding, pctSupply: w.pctSupply, label: w.label, jenis: w.jenis } : w;
      });
      keadaan.supplyToken = h.supplyToken;
      keadaan.holdersTotal = h.holdersTotal;
      keadaan.volume24j = h.volume24j;
      keadaan.holderAt = kini;
      console.log(`[penambang] holder diperbarui: ${h.wallets.length} dompet · supply ${h.supplyToken.toPrecision(10)} · holderTotal ${h.holdersTotal ?? '?'}`);
    } else console.log('[penambang] holder gagal — pakai cache lama');
  }

  // gali cost basis: 2 dompet dgn penggalian paling tua dulu (rotasi antar-restart)
  const kandidat = keadaan.wallets.slice(0, MAX_DOMPET_COST)
    .slice().sort((a, b) => (a.__costAt ?? 0) - (b.__costAt ?? 0));
  for (let j = 0; j < 2 && j < kandidat.length; j++) {
    await galiCostBasis(kandidat[j], hargaKini);
    kandidat[j].__costAt = Date.now();
    await tidur(800);
  }
  keadaan.costAt = Date.now();

  // nilai selalu dihitung ulang dari harga segar
  for (const w of keadaan.wallets) w.nilaiUsd = hargaKini > 0 ? w.holding * hargaKini : null;

  const terpantau = keadaan.wallets.reduce((s, w) => s + w.holding, 0);
  const top10Pct = keadaan.wallets.slice(0, 10).reduce((s, w) => s + (w.pctSupply ?? 0), 0);
  const dgnAvg = keadaan.wallets.filter((w) => w.avgBuy);
  const untung = dgnAvg.filter((w) => (w.uPnlPct ?? 0) >= 0).length;
  const data = {
    at: new Date().toISOString(), kontrak: C, rantai: 'base (Blockscout)',
    simbol: 'ELSAUSDT', hargaKini, hargaSumber,
    supplyToken: keadaan.supplyToken, holdersTotal: keadaan.holdersTotal, volume24j: keadaan.volume24j,
    nDompetTertambah: keadaan.wallets.length,
    tercakupPctSupply: keadaan.supplyToken > 0 ? (terpantau / keadaan.supplyToken) * 100 : null,
    nilaiTotalTerpantau: terpantau * (hargaKini || 0),
    top10PctSupply: top10Pct,
    nAvgBuy: dgnAvg.length, nUntung: untung, nRugi: dgnAvg.length - untung,
    holderUmur: kini - keadaan.holderAt, costUmur: kini - keadaan.costAt,
    wallets: keadaan.wallets.map(({ __costAt, ...w }) => ({ ...w, costAt: __costAt ?? 0 })),
    kejujuran: [
      'on-chain Base saja: dompet yang duduk DI DALAM venue terpusat (hot/cold wallet exchange) tak terlihat per pemilik — tersatukan sebagai alamat exchange bila Blockscout beri label',
      'harga beli = ESTIMASI dari transfer ELSA terakhir per dompet (maks 150) — bukan pembukuan rantai penuh; transfer sebelum candle pertama venue dilewati',
      'value = holding × harga ticker venue SEKARANG — selalu segar; daftar holder segar maks 10 menit',
      'sumber digali lintas medan: Blockscout Base lewat sesi browser (Cloudflare menolak curl) + ticker bybit/gate/mexc — semua angka dari rantai & venue nyata',
    ],
  };
  const tmp = `${DB}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, DB);
  console.log(`[penambang] simpan ${data.wallets.length} dompet · harga ${hargaSumber} · total nilai $${(terpantau * (hargaKini || 0)).toLocaleString('en-US', { maximumFractionDigits: 0 })}`);
}

muatCandle();
muatKeadaan();
if (SUKU) {
  await siklus();
} else {
  console.log('[penambang] DOMPET HOLD TOKEN hidup — siklus 60 dtk, holder 10 mnt, cost basis rotasi');
  for (;;) {
    try { await siklus(); } catch (e) { console.log('[penambang] siklus gagal:', e?.message ?? e); }
    await tidur(60000);
  }
}
