// ============================================================
// MICAPROFITA-ELSA · API PRADUGA (praduga-v1, hukum 25)
// GET /api/elsa/praduga            → koin fokus ELSAUSDT (hukum 15 — satu koin, tidak ganda)
// GET /api/elsa/praduga?symbol=…   → hanya bila kamu ketik sendiri; koin asal-usul luka tidak lagi dibawa peta
// — peta parabolik koin apa pun: leg ≥2x + tangga tanpa plafon/lantai
// + kalibrasi riwayat aset + bedah kejadian + vonis. Tab "Peta Parabolik"
// memakai endpoint ini utk koin selain koin fokus arena.
// ============================================================
import { NextResponse } from 'next/server';
import { getPraduga } from '@/lib/elsa/praduga';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const symbol = (url.searchParams.get('symbol') ?? 'ELSAUSDT').toUpperCase();
    // sanity: hanya huruf/angka, maks 15 karakter (simbol spot venue)
    if (!/^[A-Z0-9]{2,15}$/.test(symbol)) {
      return NextResponse.json({ error: 'simbol tak sah (hanya huruf/angka, 2-15)' }, { status: 400 });
    }
    const data = await getPraduga(symbol);
    return NextResponse.json(data);
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'praduga gagal' }, { status: 500 });
  }
}
