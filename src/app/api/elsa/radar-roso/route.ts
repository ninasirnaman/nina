// ============================================================
// MICAPROFITA-ELSA · API RADAR ROSO — GET /api/elsa/radar-roso
// (radar-roso-v1, hukum 36) — saraf antara mata dan otak.
//
// TANGGA ANTI-MATI (semangat hukum 33/35 — sinyal lemah pun aliran
// informasi tidak boleh mati):
//   1. venue hidup  → candle fresh Bybit + derivatif linear + probe
//   2. cache miner  → db/elsa/riwayat_jam.json digabung anti-dob
//   3. snapshot disk → db/elsa/radar-roso/kesan-terakhir.json
//      (usang berapapun umurnya lebih baik daripada radar bisu)
// Setiap sumber dilabeli BUKTI/ASUMSI — yang mati DINYATAKAN.
// ============================================================
import { NextResponse } from 'next/server';
import fs from 'node:fs';
import { hitungRoso, type RosoData, type SumberPesan, type DerivRoso } from '@/lib/elsa/radar-roso';
import type { CandleJ } from '@/lib/elsa/wallstreet';
// LAPISAN PASAR CADANGAN (v1) — candle & derivatif segar bila Bybit menolak
import { perpKlinesCadangan } from '@/lib/elsa/pasar-cadangan';

export const dynamic = 'force-dynamic';

const F_CANDLE = '/home/z/my-project/db/elsa/riwayat_jam.json';
const F_DOMPET = '/home/z/my-project/db/elsa/dompet-hold.json';
const F_SNAP = '/home/z/my-project/db/elsa/radar-roso/kesan-terakhir.json';
const KONTRAK = '0x29cC30f9D113B356Ce408667aa6433589CeCBDcA';
const VESTING = '0xe261b366f231b12fcb58d6bbd71e57faee82431d';

const cacheTTL = new Map<string, { at: number; val: unknown }>();
const TTL = 60_000;

function bacaJson<T>(fp: string): T | null {
  try {
    if (!fs.existsSync(fp)) return null;
    return JSON.parse(fs.readFileSync(fp, 'utf8')) as T;
  } catch {
    return null;
  }
}

// ---- candle: fresh kline 1000 + cache miner digabung anti-dob ----
async function candleRoso(): Promise<{ data: CandleJ[]; sumber: string }> {
  let data: CandleJ[] = [];
  let sumber = '';
  try {
    const r = await fetch(
      'https://api.bybit.com/v5/market/kline?category=spot&symbol=ELSAUSDT&interval=60&limit=1000',
      { signal: AbortSignal.timeout(15000) },
    );
    const j = (await r.json()) as { result?: { list?: string[][] } };
    const rows = j?.result?.list ?? [];
    data = rows
      .map((a) => ({ t: Number(a[0]), o: parseFloat(a[1]), h: parseFloat(a[2]), l: parseFloat(a[3]), c: parseFloat(a[4]), v: parseFloat(a[5]) }))
      .filter((c) => c.t > 0 && c.c > 0)
      .sort((a, b) => a.t - b.t);
    if (data.length) sumber = `Bybit kline 1j fresh ${data.length} candle`;
  } catch {
    // LAPISAN PASAR CADANGAN (v1): Bybit menolak — candle 1j SEGAR dari BingX/Bitget
    try {
      const cad = await perpKlinesCadangan('60', 1000);
      if (cad.length) { data = cad; sumber = `LAPISAN PASAR CADANGAN (Bybit ditolak): kline 1j fresh ${cad.length} candle BingX/Bitget`; }
    } catch { /* cache miner menyusul */ }
    if (!data.length) sumber = 'Bybit kline menolak';
  }
  const cache = bacaJson<{ data?: CandleJ[] }>(F_CANDLE);
  const cs = cache?.data ?? [];
  if (cs.length) {
    const tF = data.length ? data[0].t : Infinity;
    const history = cs.filter((c) => c.t < tF);
    if (data.length) {
      data = [...history, ...data];
      sumber = `cache miner ${history.length} + kline fresh (${sumber}) — digabung anti-dob`;
    } else {
      data = cs;
      sumber = `cache miner ${cs.length} candle (venue menolak — detektor jalan dari cache, hukum 33)`;
    }
  }
  return { data, sumber: sumber || 'tanpa candle — buta diakui' };
}

// ---- derivatif linear: funding + OI (lengkap dengan seri untuk korelasi sweep) + LSR ----
async function derivatifRoso(): Promise<{ deriv: DerivRoso | null; oiSeries: { t: number; oi: number }[] }> {
  try {
    const [fRes, oiRes, lsrRes] = await Promise.all([
      fetch('https://api.bybit.com/v5/market/funding/history?category=linear&symbol=ELSAUSDT&limit=200', { signal: AbortSignal.timeout(12000) }),
      fetch('https://api.bybit.com/v5/market/open-interest?category=linear&symbol=ELSAUSDT&intervalTime=1h&limit=200', { signal: AbortSignal.timeout(12000) }),
      fetch('https://api.bybit.com/v5/market/account-ratio?category=linear&symbol=ELSAUSDT&period=1d&limit=30', { signal: AbortSignal.timeout(12000) }),
    ]);
    const fJ = (await fRes.json()) as { result?: { list?: { fundingRate: string; fundingRateTimestamp: string }[] } };
    const oiJ = (await oiRes.json()) as { result?: { list?: { openInterest: string; timestamp: string }[] } };
    const lsrJ = (await lsrRes.json()) as { result?: { list?: { buyRatio: string; sellRatio: string; timestamp: string }[] } };
    const fL = [...(fJ?.result?.list ?? [])].sort((a, b) => Number(a.fundingRateTimestamp) - Number(b.fundingRateTimestamp));
    const oiL = [...(oiJ?.result?.list ?? [])].sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
    const lsrL = [...(lsrJ?.result?.list ?? [])].sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
    if (!fL.length && !oiL.length) return { deriv: null, oiSeries: [] };
    const rates = fL.map((x) => parseFloat(x.fundingRate)).filter((x) => !Number.isNaN(x));
    const oiKini = oiL.length ? parseFloat(oiL[oiL.length - 1].openInterest) : null;
    const nowMs = Date.now();
    const oiLama = oiL.find((x) => nowMs - Number(x.timestamp) >= 7 * 864e5 * 0.95) ?? oiL[0];
    const oiDelta = oiKini != null && oiLama && parseFloat(oiLama.openInterest) > 0
      ? ((oiKini - parseFloat(oiLama.openInterest)) / parseFloat(oiLama.openInterest)) * 100
      : null;
    const lsrKini = lsrL.length ? lsrL[lsrL.length - 1] : null;
    return {
      deriv: {
        oi: oiKini,
        oiDelta7dPct: oiDelta,
        fundingKini: rates.length ? rates[rates.length - 1] : null,
        fundingMean: rates.length ? rates.reduce((s, x) => s + x, 0) / rates.length : null,
        fundingMin: rates.length ? Math.min(...rates) : null,
        fundingMax: rates.length ? Math.max(...rates) : null,
        lsrBuy: lsrKini ? parseFloat(lsrKini.buyRatio) * 100 : null,
        lsrSell: lsrKini ? parseFloat(lsrKini.sellRatio) * 100 : null,
        sumber: `Bybit linear ELSAUSDT: funding ${fL.length} titik · OI 1h ${oiL.length} titik · LSR 1d ${lsrL.length} titik (BUKTI venue)`,
      },
      oiSeries: oiL.map((x) => ({ t: Number(x.timestamp), oi: parseFloat(x.openInterest) })).filter((p) => p.oi > 0),
    };
  } catch {
    // LAPISAN PASAR CADANGAN (v1): Bybit menolak — funding dari BingX,
    // OI dari Bitget, LSR dari Gate akun NYATA; sejarah Bybit diakui tak ada
    try {
      const deriv: DerivRoso = {
        oi: null, oiDelta7dPct: null,
        fundingKini: null, fundingMean: null, fundingMin: null, fundingMax: null,
        lsrBuy: null, lsrSell: null,
        sumber: 'LAPISAN PASAR CADANGAN (Bybit ditolak): ',
      };
      const catatan: string[] = [];
      try {
        const j = await fetch('https://open-api.bingx.com/openApi/swap/v2/quote/fundingRate?symbol=ELSA-USDT&limit=32', { signal: AbortSignal.timeout(9000) }).then((r) => r.json()) as { data?: { fundingRate?: string }[] };
        const rates = (j.data ?? []).map((x) => parseFloat(x.fundingRate ?? 'nan')).filter((x) => !Number.isNaN(x));
        if (rates.length) {
          deriv.fundingKini = rates[rates.length - 1];
          deriv.fundingMean = rates.reduce((s, x) => s + x, 0) / rates.length;
          deriv.fundingMin = Math.min(...rates);
          deriv.fundingMax = Math.max(...rates);
          catatan.push(`funding BingX ${rates.length} titik`);
        }
      } catch { /* diakui */ }
      try {
        const j = await fetch('https://api.bitget.com/api/v2/mix/market/open-interest?symbol=ELSAUSDT&productType=USDT-FUTURES', { signal: AbortSignal.timeout(9000) }).then((r) => r.json()) as { data?: { openInterestList?: { symbol?: string; size?: string }[] } };
        const list = j.data?.openInterestList ?? [];
        const o = list.find((x) => x.symbol === 'ELSAUSDT') ?? list[0];
        const oiKoin = Number(o?.size ?? 0);
        if (oiKoin > 0) { deriv.oi = Math.round(oiKoin); catatan.push('OI Bitget (unit koin ELSA)'); }
      } catch { /* diakui */ }
      try {
        const j = await fetch('https://api.gateio.ws/api/v4/futures/usdt/contracts/ELSA_USDT', { signal: AbortSignal.timeout(9000) }).then((r) => r.json()) as { long_users?: string | number; short_users?: string | number };
        const lo = Number(j.long_users ?? 0), sh = Number(j.short_users ?? 0);
        if (lo + sh > 0) {
          deriv.lsrBuy = (lo / (lo + sh)) * 100;
          deriv.lsrSell = (sh / (lo + sh)) * 100;
          catatan.push(`LSR akun NYATA Gate (${lo}L/${sh}S)`);
        }
      } catch { /* diakui */ }
      if (!catatan.length) return { deriv: null, oiSeries: [] };
      deriv.sumber += catatan.join(', ') + ' — BUKTI venue hidup, unit dilabel; sejarah 7d Bybit diakui tak ada (terbuka)';
      return { deriv, oiSeries: [] };
    } catch {
      return { deriv: null, oiSeries: [] };
    }
  }
}

// ---- JARING PENYELAM: probe jalur terang & jalur gelap ----
async function probe(nama: string, jenis: 'TERANG' | 'GELAP', rarity: number, fn: () => Promise<string>): Promise<SumberPesan> {
  const at = new Date().toISOString();
  const t0 = Date.now();
  try {
    const hasil = await fn();
    return { nama, jenis, status: 'HIDUP', ms: Date.now() - t0, hasil, rarity, at };
  } catch (e) {
    return {
      nama, jenis, status: 'MATI', ms: Date.now() - t0,
      hasil: `ditolak: ${e instanceof Error ? e.message.slice(0, 80) : 'gagal'} — dicatat, bukan disembunyikan`,
      rarity, at,
    };
  }
}

async function probeBuyoka(): Promise<string> {
  const r = await fetch('https://yuyanaka.blogspot.com/2026/12/buyoka.html', { signal: AbortSignal.timeout(9000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const t = await r.text();
  const adaTempur = t.includes('RENCANA TEMPUR HARIAN');
  return `blogspot perintah pemilik hidup — templat "RENCANA TEMPUR HARIAN" ${adaTempur ? 'TERDETEKSI di halaman' : 'belum terbaca jelas'} (BUKTI galian)`;
}

async function probeDex(): Promise<string> {
  const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${KONTRAK}`, { signal: AbortSignal.timeout(9000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = (await r.json()) as { pairs?: { liquidity?: { usd?: number }; priceUsd?: string; volume?: { h24?: number } }[] };
  const pairs = j.pairs ?? [];
  const liq = pairs.reduce((s, p) => s + (p.liquidity?.usd ?? 0), 0);
  const vol = pairs.reduce((s, p) => s + (p.volume?.h24 ?? 0), 0);
  const harga = pairs[0]?.priceUsd ?? null;
  return `harga gelap rantai Base $${harga ? Number(harga).toFixed(4) : '—'} · likuiditas DEX $${(liq / 1000).toFixed(0)}rb · vol 24j $${(vol / 1e6).toFixed(2)}jt · ${pairs.length} pool — di bawah permukaan venue`;
}

async function probeVesting(): Promise<string> {
  // eth_call balanceOf(VESTING) — selector 0x70a08231 + alamat padded
  const dataHex = '0x70a08231' + '000000000000000000000000' + VESTING.slice(2).toLowerCase();
  const r = await fetch('https://base-rpc.publicnode.com', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: KONTRAK, data: dataHex }, 'latest'] }),
    signal: AbortSignal.timeout(9000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = (await r.json()) as { result?: string };
  const hex = j.result;
  if (!hex || hex === '0x') throw new Error('hasil kosong');
  const bal = parseInt(hex, 16) / 1e18;
  return `gudang vesting terukur LANGSUNG dari rantai Base: ${(bal / 1e6).toFixed(1)}jt ELSA (${((bal / 1e9) * 100).toFixed(1)}% supply) — saksi gelap yang tak bisa berbohong`;
}

// ============================================================
export async function GET() {
  const at0 = new Date().toISOString();
  const hit = cacheTTL.get('roso');
  if (hit && Date.now() - hit.at < TTL) return NextResponse.json(hit.val as RosoData);

  try {
    const [cRes, dRes, dompetRaw, ...probes] = await Promise.all([
      candleRoso(),
      derivatifRoso(),
      Promise.resolve(bacaJson<{ supplyToken?: number; volume24j?: number | null; wallets?: {
        alamat: string; alamatPendek?: string; label: string | null; jenis: string; holding: number;
        pctSupply: number | null; avgBuy: number | null; uPnlPct: number | null;
        netTransferTerlihat?: { masuk?: number; keluar?: number } | null;
      }[] }>(F_DOMPET)),
      probe('Yuyanaka-Buyoka (blogspot perintah)', 'TERANG', 1, probeBuyoka),
      probe('DexScreener rantai Base (harga gelap)', 'GELAP', 3, probeDex),
      probe('RPC Base langsung (gudang vesting)', 'GELAP', 3, probeVesting),
    ]);

    const sumberLangka: SumberPesan[] = [...probes];
    if (dRes.deriv) {
      sumberLangka.push({
        nama: 'venue derivatif (funding/OI/LSR)', jenis: 'TERANG', status: 'HIDUP', ms: 0,
        hasil: `${dRes.deriv.sumber} — whisper leverage venue`, rarity: 1, at: at0,
      });
    } else {
      sumberLangka.push({
        nama: 'venue derivatif (funding/OI/LSR)', jenis: 'TERANG', status: 'MATI', ms: 0,
        hasil: 'semua venue menolak — komponen funding/OI ditandai ASUMSI, radar menolak mengarang', rarity: 1, at: at0,
      });
    }

    const hargaKini = cRes.data.length ? cRes.data[cRes.data.length - 1].c : null;

    const payload = hitungRoso({
      candles: cRes.data,
      hargaKini,
      derivatif: dRes.deriv,
      oiSeries: dRes.oiSeries,
      dompet: (dompetRaw?.wallets ?? []).map((w) => ({ ...w, netTransferTerlihat: { masuk: w.netTransferTerlihat?.masuk ?? 0, keluar: w.netTransferTerlihat?.keluar ?? 0 } })),
      supplyToken: dompetRaw?.supplyToken ?? 0,
      volume24j: dompetRaw?.volume24j ?? null,
      sumberLangka,
    });
    if (!cRes.data.length) {
      payload.mode = 'DEGRADED';
      payload.modeTeks = 'candle tak terbaca dari venue maupun cache — radar bicara dari dompet on-chain & probe saja; yang buta dinyatakan';
    }

    // snapshot disk — wasiat data: bila semua sumber mati besok, radar tetap punya kesan terakhir
    try {
      fs.mkdirSync('/home/z/my-project/db/elsa/radar-roso', { recursive: true });
      fs.writeFileSync(F_SNAP, JSON.stringify({ at: payload.at, payload }, null, 1));
    } catch { /* abai */ }

    cacheTTL.set('roso', { at: Date.now(), val: payload });
    return NextResponse.json(payload);
  } catch (e) {
    // ANTI-MATI total: semua sumber tumbang — sajikan snapshot usang apa adanya
    const snap = bacaJson<{ payload: RosoData }>(F_SNAP);
    if (snap?.payload) {
      const umurMnt = Math.round((Date.now() - new Date(snap.payload.at).getTime()) / 60000);
      const degradasi: RosoData = {
        ...snap.payload,
        mode: 'DEGRADED',
        modeTeks: `snapshot usang ${umurMnt} menit — sumber hidup menolak (${e instanceof Error ? e.message.slice(0, 60) : 'gagal'}); radar tetap bicara dari wasiat datanya, tidak bisu (hukum 36)`,
      };
      return NextResponse.json(degradasi);
    }
    return NextResponse.json({ error: 'radar-roso gagal dan belum punya snapshot' }, { status: 503 });
  }
}
