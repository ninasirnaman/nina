// ============================================================
// MICAPROFITA-ELSA · API DOMPET HOLD TOKEN (dompet-hold-v1 + dompet-sikap-v1, hukum 27+28)
// GET /api/elsa/dompet-hold
// Daftar dompet penyimpan ELSA (Base 0x29cc…bdca) tertinggi → terendah,
// lengkap holding · %supply · VALUE · estimasi harga beli rata-rata.
// Sumber: penambang (scripts/dompet-hold-penambang.mjs) menambang
// Blockscout lewat sesi browser → db/elsa/dompet-hold.json; route ini
// menghitung ulang VALUE dengan harga ticker venue SEKARANG (fresh selalu).
// ============================================================
import { NextResponse } from 'next/server';
import fs from 'node:fs';
import { hitungSikap } from '@/lib/elsa/dompet-sikap';

export const dynamic = 'force-dynamic';

const DB = '/home/z/my-project/db/elsa/dompet-hold.json';

async function hargaVenue() {
  const sumber: { nama: string; harga: number }[] = [];
  const ambil = async (nama: string, url: string, pilih: (j: unknown) => number) => {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
      const j = await r.json();
      const p = pilih(j);
      if (p > 0) sumber.push({ nama, harga: p });
    } catch { /* venue gagal — berikutnya */ }
  };
  await ambil('bybit', 'https://api.bybit.com/v5/market/tickers?category=spot&symbol=ELSAUSDT', (j) => {
    const k = j as { result?: { list?: { lastPrice?: string }[] } };
    return parseFloat(k?.result?.list?.[0]?.lastPrice ?? '0');
  });
  await ambil('gate', 'https://api.gateio.ws/api/v4/spot/tickers?currency_pair=ELSA_USDT', (j) => {
    const k = j as { last?: string }[];
    return parseFloat(Array.isArray(k) ? k[0]?.last ?? '0' : '0');
  });
  await ambil('mexc', 'https://api.mexc.com/api/v3/ticker/price?symbol=ELSAUSDT', (j) => {
    const k = j as { price?: string };
    return parseFloat(k?.price ?? '0');
  });
  return sumber;
}

export async function GET() {
  try {
    const raw = fs.readFileSync(DB, 'utf8');
    const cache = JSON.parse(raw) as {
      at: string; kontrak: string; rantai: string; hargaKini?: number | null; hargaSumber: string;
      supplyToken: number; holdersTotal: number | null; volume24j: number | null;
      nDompetTertambah: number; tercakupPctSupply: number | null; nilaiTotalTerpantau: number;
      top10PctSupply: number; nAvgBuy: number; nUntung: number; nRugi: number;
      holderUmur: number; costUmur: number; kejujuran: string[];
      wallets: {
        peringkat: number; alamat: string; alamatPendek: string; label: string | null; jenis: string;
        holding: number; pctSupply: number | null; nilaiUsd: number | null;
        avgBuy: number | null; avgBuyN: number; avgBuySumber: string; uPnlPct: number | null; costAt?: number;
      }[];
    };
    const sumber = await hargaVenue();
    const hargaKini = sumber.length ? sumber[0].harga : cache.hargaKini ?? null;
    const hargaSumber = sumber.length
      ? sumber.map((s) => `${s.nama} $${s.harga}`).join(' · ')
      : (cache.hargaSumber ?? 'harga cache penambang');

    const wallets = cache.wallets.map((w) => {
      const nilai = hargaKini ? w.holding * hargaKini : w.nilaiUsd;
      const pnl = w.avgBuy && hargaKini ? ((hargaKini - w.avgBuy) / w.avgBuy) * 100 : w.uPnlPct;
      return { ...w, nilaiUsd: nilai, uPnlPct: pnl };
    });
    // OTAK SIKAP HOLDER (dompet-sikap-v1, hukum 28) — dihitung ulang tiap permintaan
    const sikap = hitungSikap(wallets, hargaKini, cache.volume24j ?? null, cache.supplyToken);
    const walletsSikap = wallets.map((w) => {
      const s = sikap.perDompet[w.alamat.toLowerCase()];
      return { ...w, sikap: s?.kunci ?? null, sikapNama: s?.nama ?? null };
    });
    const nilaiTotal = wallets.reduce((s, w) => s + (w.nilaiUsd ?? 0), 0);
    return NextResponse.json({
      at: cache.at, disegarkan: new Date().toISOString(),
      simbol: 'ELSAUSDT', kontrak: cache.kontrak, rantai: cache.rantai,
      hargaKini, hargaSumber,
      supplyToken: cache.supplyToken, holdersTotal: cache.holdersTotal, volume24j: cache.volume24j,
      nDompetTertambah: cache.nDompetTertambah, tercakupPctSupply: cache.tercakupPctSupply,
      top10PctSupply: cache.top10PctSupply, nilaiTotalTerpantau: nilaiTotal,
      nAvgBuy: wallets.filter((w) => w.avgBuy).length,
      nUntung: wallets.filter((w) => (w.uPnlPct ?? 0) >= 0 && w.avgBuy).length,
      nRugi: wallets.filter((w) => (w.uPnlPct ?? 0) < 0 && w.avgBuy).length,
      holderUmur: cache.holderUmur, costUmur: cache.costUmur,
      sikap,
      wallets: walletsSikap, kejujuran: cache.kejujuran,
    });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'dompet-hold gagal — penambang belum menulis cache' },
      { status: 503 },
    );
  }
}
