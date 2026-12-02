/**
 * Penjaga pencatatan aset tetap (tab Stok -> Penambahan Aset).
 * Jalankan: npm run check:fixed-assets
 *
 *   A  validasi isian (aturan tunggal `src/utils/fixedAssets.ts`)
 *   B  foto: jenis dibaca dari isi berkas, batas 2 MB, byte tidak berubah
 *   C  rute server: 401/403, 400, 201, 409, 413, restore, foto asli kembali utuh
 *   D  penyimpanan PocketBase: berkas dikirim utuh, id unik, foto dibaca + dicek sidiknya
 *   E  sisi browser: kirim, alasan galat, cermin tanpa isi foto, foto untuk cadangan dicek sidiknya
 *   F  pemasangan sumber: rute private, batas badan, koleksi, langganan App, cadangan
 */
import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import {
  FIXED_ASSET_PHOTO_MAX_BYTES,
  FIXED_ASSET_REQUEST_MAX_BYTES,
  decodeFixedAssetPhoto,
  fixedAssetFromRecord,
  fixedAssetPurchaseReport,
  validateFixedAssetInput,
  type FixedAsset,
  type FixedAssetInput,
} from '../src/utils/fixedAssets.ts';
import {
  pocketBaseFixedAssetStore,
  registerFixedAssetRoutes,
  sha256Hex,
  type FixedAssetRecordFields,
  type FixedAssetStore,
} from '../server/fixedAssetsApi.ts';
import { registerRequestBodyLimits, requestBodyLimit } from '../server/requestBodyLimits.ts';
import { canManageFixedAssets } from '../src/utils/recordAccess.ts';

let failures = 0;
function check(label: string, condition: boolean, extra = '') {
  console.log(`${condition ? 'OK  ' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!condition) failures += 1;
}

const NOW = new Date('2026-12-02T03:00:00Z');

function photoBytes(type: 'jpeg' | 'png' | 'webp', size = 4096): Uint8Array {
  const body = new Uint8Array(randomBytes(size));
  if (type === 'jpeg') body.set([0xff, 0xd8, 0xff, 0xe0]);
  if (type === 'png') body.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (type === 'webp') body.set([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]);
  return body;
}
const dataUrl = (mime: string, bytes: Uint8Array) => `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;

function input(overrides: Partial<FixedAssetInput> = {}): FixedAssetInput {
  return {
    code: 'AST-001',
    name: 'Mesin Roland VG3-640',
    category: 'Mesin Cetak Besar',
    brand: 'Roland VG3',
    quantity: 1,
    unitPrice: 350000000,
    purchaseDate: '2026-11-30',
    condition: 'Baru',
    location: 'Ruang Produksi 1',
    photoDataUrl: '',
    notes: 'Garansi 1 tahun\nServis tiap 3 bulan',
    ...overrides,
  };
}

/* A. validasi --------------------------------------------------------- */
check('A1 isian lengkap diterima', validateFixedAssetInput(input(), NOW).ok);
for (const key of ['code', 'name', 'brand', 'location'] as const) {
  check(`A2 ${key} kosong ditolak`, !validateFixedAssetInput(input({ [key]: '   ' }), NOW).ok);
}
check('A3 kategori di luar daftar ditolak', !validateFixedAssetInput(input({ category: 'Kendaraan' }), NOW).ok);
check('A4 kondisi di luar daftar ditolak', !validateFixedAssetInput(input({ condition: 'Rusak' }), NOW).ok);
for (const quantity of [0, -1, 1.5, Number.NaN, 1_000_001]) {
  check(`A5 jumlah ${quantity} ditolak`, !validateFixedAssetInput(input({ quantity }), NOW).ok);
}
check('A5 jumlah berupa teks ditolak', !validateFixedAssetInput({ ...input(), quantity: '2' }, NOW).ok);
check('A6 harga 0 diterima', validateFixedAssetInput(input({ unitPrice: 0 }), NOW).ok);
for (const unitPrice of [-1, 10.123, Number.POSITIVE_INFINITY, 2e12]) {
  check(`A6 harga ${unitPrice} ditolak`, !validateFixedAssetInput(input({ unitPrice }), NOW).ok);
}
check('A7 tanggal tidak nyata ditolak', !validateFixedAssetInput(input({ purchaseDate: '2026-02-30' }), NOW).ok);
check('A7 tanggal masa depan ditolak', !validateFixedAssetInput(input({ purchaseDate: '2026-12-25' }), NOW).ok);
check('A7 tanggal lampau diterima', validateFixedAssetInput(input({ purchaseDate: '2022-01-03' }), NOW).ok);
check('A7 tanggal lampau sebelum 1970 diterima', validateFixedAssetInput(input({ purchaseDate: '1950-01-03' }), NOW).ok);
check('A8 teks di atas 200 karakter ditolak', !validateFixedAssetInput(input({ name: 'x'.repeat(201) }), NOW).ok);
check('A8 karakter kendali ditolak', !validateFixedAssetInput(input({ code: 'AST\u0000' }), NOW).ok);
check('A8 catatan boleh baris baru', validateFixedAssetInput(input({ notes: 'a\nb\tc' }), NOW).ok);
check('A9 spasi dipangkas', validateFixedAssetInput(input({ code: '  AST-9  ' }), NOW).value?.code === 'AST-9');
check('A11 bukan objek ditolak', !validateFixedAssetInput(null, NOW).ok && !validateFixedAssetInput([], NOW).ok);
check('A12 aturan peran', ['DEVELOPER', 'OWNER', 'ADMIN'].every(canManageFixedAssets) &&
  !['AGEN', 'KASIR', 'SPK', '', null].some((r) => canManageFixedAssets(r as string)));
const reportAssets: FixedAsset[] = [
  { ...input({ purchaseDate: '2022-01-01', quantity: 1, unitPrice: 100 }), id: 'before' },
  { ...input({ purchaseDate: '2022-02-01', quantity: 2, unitPrice: 25.5 }), id: 'start' },
  { ...input({ purchaseDate: '2022-02-01', quantity: 1, unitPrice: 10 }), id: 'same-day' },
  { ...input({ purchaseDate: '2022-02-28', quantity: 3, unitPrice: 20 }), id: 'end' },
  { ...input({ purchaseDate: '2022-03-01', quantity: 1, unitPrice: 100 }), id: 'after' },
  { ...input({ purchaseDate: 'invalid' }), id: 'invalid' },
];
const report = fixedAssetPurchaseReport(reportAssets, '2022-02-01', '2022-02-28');
check('A13 laporan memakai batas inklusif, tanpa aset di luar rentang', report.items.length === 3 && report.total === 121 && report.invalidDates === 1);
check('A14 grafik menjumlah per hari selama rentang', report.points.length === 2 && report.points[0].value === 61 && report.points[1].value === 121);
const extended = fixedAssetPurchaseReport(reportAssets, '2022-01-15', '2022-03-15');
check('A15 grafik dimulai nol dan bertahan sampai akhir rentang', extended.points[0].value === 0 && extended.points.at(-1)?.value === 221 && extended.points.at(-1)?.date === '2022-03-15');
check('A16 rentang tanpa aset menghasilkan grafik kosong', fixedAssetPurchaseReport(reportAssets, '2020-01-01', '2020-12-31').points.length === 0);

/* B. foto ------------------------------------------------------------- */
for (const [kind, mime] of [['jpeg', 'image/jpeg'], ['png', 'image/png'], ['webp', 'image/webp']] as const) {
  const bytes = photoBytes(kind);
  const decoded = decodeFixedAssetPhoto(dataUrl(mime, bytes));
  check(`B1 ${mime} terbaca utuh`, decoded.photo?.type === mime && Buffer.compare(Buffer.from(decoded.photo.bytes), Buffer.from(bytes)) === 0);
}
check('B2 jenis tidak cocok isi ditolak', Boolean(decodeFixedAssetPhoto(dataUrl('image/png', photoBytes('jpeg'))).error));
check('B3 GIF/SVG ditolak', Boolean(decodeFixedAssetPhoto('data:image/svg+xml;base64,PHN2Zz4=').error) &&
  Boolean(decodeFixedAssetPhoto(dataUrl('image/gif', photoBytes('jpeg'))).error));
const maxPhoto = photoBytes('jpeg', FIXED_ASSET_PHOTO_MAX_BYTES);
check('B4 tepat 2 MB diterima', Boolean(decodeFixedAssetPhoto(dataUrl('image/jpeg', maxPhoto)).photo));
check('B4 2 MB + 1 byte ditolak', Boolean(decodeFixedAssetPhoto(dataUrl('image/jpeg', photoBytes('jpeg', FIXED_ASSET_PHOTO_MAX_BYTES + 1))).error));
check('B5 base64 rusak ditolak', Boolean(decodeFixedAssetPhoto('data:image/jpeg;base64,@@@').error));
check('B6 batas badan permintaan muat foto terbesar', FIXED_ASSET_REQUEST_MAX_BYTES > JSON.stringify(input({ photoDataUrl: dataUrl('image/jpeg', maxPhoto) })).length);

/* C. rute server ------------------------------------------------------ */
function memoryStore(): FixedAssetStore & { rows: Map<string, FixedAssetRecordFields>; photos: Map<string, { type: string; bytes: Uint8Array }> } {
  const rows = new Map<string, FixedAssetRecordFields>();
  const photos = new Map<string, { type: string; bytes: Uint8Array }>();
  return {
    rows,
    photos,
    async findById(id) { return rows.get(id) ?? null; },
    async save(fields, photo, options) {
      rows.set(fields.id, { ...fields });
      if (photo) photos.set(fields.id, { type: photo.type, bytes: new Uint8Array(photo.bytes) });
      else if (!options.keepPhoto) photos.delete(fields.id);
    },
    async readPhoto(id) { return photos.get(id) ?? null; },
  };
}

const store = memoryStore();
const app = express();
registerRequestBodyLimits(app);
registerFixedAssetRoutes(app, {
  store,
  now: () => NOW,
  getActor: (req) => {
    const role = req.header('x-test-role');
    return role ? { role, name: `Uji ${role}` } : null;
  },
});
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function call(path: string, role: string | null, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(role ? { 'x-test-role': role } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return response;
}

try {
  check('C1 tanpa sesi = 401', (await call('/api/fixed-assets', null, input())).status === 401);
  for (const role of ['KASIR', 'AGEN', 'SPK']) {
    check(`C2 ${role} = 403`, (await call('/api/fixed-assets', role, input())).status === 403);
  }
  const invalid = await call('/api/fixed-assets', 'ADMIN', input({ quantity: 0 }));
  const invalidBody = await invalid.json();
  check('C3 isian salah = 400 + {error} + rincian', invalid.status === 400 && typeof invalidBody.error === 'string' && Boolean(invalidBody.details?.quantity));
  check('C3 tidak ada yang tersimpan setelah 400/401/403', store.rows.size === 0);

  const jpeg = photoBytes('jpeg', 1_500_000);
  const created = await call('/api/fixed-assets', 'OWNER', input({ photoDataUrl: dataUrl('image/jpeg', jpeg) }));
  const createdBody = await created.json();
  const asset = createdBody.asset as FixedAsset;
  check('C4 OWNER mencatat aset = 201', created.status === 201 && createdBody.success === true);
  check('C4 id aplikasi berpola aman', /^fa_[a-z0-9]+_[a-f0-9]{12}$/.test(asset.id));
  check('C4 byte foto tersimpan sama persis', Buffer.compare(Buffer.from(store.photos.get(asset.id)!.bytes), Buffer.from(jpeg)) === 0);
  check('C4 sidik foto dicatat', asset.photoSha256 === sha256Hex(jpeg) && asset.photoSize === jpeg.length);
  check('C4 jawaban tidak membawa isi foto', !JSON.stringify(createdBody).includes('base64') && asset.photoDataUrl.startsWith(`/api/fixed-assets/${asset.id}/photo`));
  check('C4 pencatat dari sesi', store.rows.get(asset.id)?.createdBy === 'Uji OWNER' && store.rows.get(asset.id)?.createdByRole === 'OWNER');

  const dup = await call('/api/fixed-assets', 'ADMIN', input({ code: ' ast-001 ' }));
  check('C5 kode yang sama boleh dicatat lagi', dup.status === 201 && (await dup.json()).asset.id !== asset.id);

  const tooBig = await call('/api/fixed-assets', 'ADMIN', input({ code: 'AST-BIG', photoDataUrl: dataUrl('image/jpeg', photoBytes('jpeg', FIXED_ASSET_PHOTO_MAX_BYTES + 1)) }));
  check('C6 foto di atas 2 MB ditolak', tooBig.status === 400 || tooBig.status === 413);
  const huge = await call('/api/fixed-assets', 'ADMIN', JSON.stringify({ ...input({ code: 'AST-HUGE' }), notes: 'x'.repeat(FIXED_ASSET_REQUEST_MAX_BYTES) }));
  check('C6 badan permintaan terlalu besar = 413 + {error}', huge.status === 413 && typeof (await huge.json()).error === 'string');
  const mismatch = await call('/api/fixed-assets', 'ADMIN', input({ code: 'AST-MM', photoDataUrl: dataUrl('image/webp', photoBytes('png')) }));
  check('C7 isi foto tidak cocok jenis = 400', mismatch.status === 400);

  const photo = await call(`/api/fixed-assets/${asset.id}/photo`, 'ADMIN');
  const photoBuf = Buffer.from(await photo.arrayBuffer());
  check('C8 foto kembali byte demi byte', photo.status === 200 && Buffer.compare(photoBuf, Buffer.from(jpeg)) === 0);
  check('C8 jenis + ETag + no-cache', photo.headers.get('content-type') === 'image/jpeg' && photo.headers.get('etag') === `"${asset.photoSha256}"` && /no-cache/.test(photo.headers.get('cache-control') || ''));
  check('C8 304 saat ETag sama', (await call(`/api/fixed-assets/${asset.id}/photo`, 'ADMIN', undefined, { 'If-None-Match': `"${asset.photoSha256}"` })).status === 304);
  check('C9 foto tanpa sesi = 401', (await call(`/api/fixed-assets/${asset.id}/photo`, null)).status === 401);
  check('C9 foto untuk KASIR = 403', (await call(`/api/fixed-assets/${asset.id}/photo`, 'KASIR')).status === 403);
  check('C9 id tidak sah = 400', (await call('/api/fixed-assets/..%2Fx/photo', 'ADMIN')).status === 400);
  store.photos.set(asset.id, { type: 'image/jpeg', bytes: photoBytes('jpeg') });
  check('C10 foto berubah di server = galat, bukan dikirim', (await call(`/api/fixed-assets/${asset.id}/photo`, 'ADMIN')).status === 500);
  store.photos.set(asset.id, { type: 'image/jpeg', bytes: jpeg });

  // Pulihkan dari berkas cadangan.
  const backupRow = { ...asset, photoDataUrl: dataUrl('image/jpeg', jpeg) };
  store.rows.clear();
  store.photos.clear();
  const restored = await call('/api/fixed-assets/restore', 'ADMIN', backupRow);
  check('C11 pulihkan membuat ulang dengan id sama', restored.status === 200 && store.rows.has(asset.id));
  check('C11 foto pulih byte demi byte', Buffer.compare(Buffer.from(store.photos.get(asset.id)!.bytes), Buffer.from(jpeg)) === 0);
  check('C11 pencatat asli dipertahankan', store.rows.get(asset.id)?.createdBy === 'Uji OWNER' && store.rows.get(asset.id)?.createdAt === asset.createdAt);
  check('C12 pulihkan ulang tidak menggandakan', (await call('/api/fixed-assets/restore', 'ADMIN', backupRow)).status === 200 && store.rows.size === 1);
  check('C13 sidik tidak cocok = 422', (await call('/api/fixed-assets/restore', 'ADMIN', { ...backupRow, photoSha256: 'a'.repeat(64) })).status === 422);
  check('C14 foto hilang dari berkas, server sudah punya = dipertahankan', (await call('/api/fixed-assets/restore', 'ADMIN', { ...asset, photoDataUrl: asset.photoDataUrl })).status === 200 && store.photos.has(asset.id));
  check('C15 foto hilang dari berkas, server belum punya = 422', (await call('/api/fixed-assets/restore', 'ADMIN', { ...asset, id: 'fa_lain_1', code: 'AST-LAIN', photoDataUrl: '' })).status === 422);
  check('C16 pulihkan kode yang sama dengan id berbeda', (await call('/api/fixed-assets/restore', 'ADMIN', { ...input(), id: 'fa_lain_2' })).status === 200);
  store.photos.delete(asset.id);
  check('C16 foto server hilang tidak dianggap sudah dipulihkan', (await call('/api/fixed-assets/restore', 'ADMIN', {
    ...input(), id: asset.id, photoSha256: asset.photoSha256,
  })).status === 422);
  check('C17 pulihkan untuk KASIR = 403', (await call('/api/fixed-assets/restore', 'KASIR', backupRow)).status === 403);
  check('C18 batas badan rute', requestBodyLimit('/api/fixed-assets') === FIXED_ASSET_REQUEST_MAX_BYTES &&
    requestBodyLimit('/api/fixed-assets/restore') === FIXED_ASSET_REQUEST_MAX_BYTES && requestBodyLimit('/api/fixed-assets/x/photo') === 64 * 1024);

  const storeFailing = express();
  registerRequestBodyLimits(storeFailing);
  registerFixedAssetRoutes(storeFailing, {
    now: () => NOW,
    getActor: () => ({ role: 'ADMIN', name: 'x' }),
    store: { ...memoryStore(), save: async () => { throw new Error('Missing or invalid collection context.'); } },
  });
  const s2 = storeFailing.listen(0, '127.0.0.1');
  await new Promise((r) => s2.once('listening', r));
  const r2 = await fetch(`http://127.0.0.1:${(s2.address() as AddressInfo).port}/api/fixed-assets`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input()),
  });
  const b2 = await r2.json();
  check('C19 gagal simpan = 503 dengan alasan asli', r2.status === 503 && /collection context/.test(b2.error));
  s2.close();

  /* D. penyimpanan PocketBase (klien palsu) ---------------------------- */
  const records: Record<string, any>[] = [];
  const formsSent: FormData[] = [];
  let seq = 0;
  const toRecord = (form: FormData, prev: Record<string, any> = {}) => {
    const rec: Record<string, any> = { ...prev };
    for (const [key, value] of form.entries()) {
      if (key === 'photo') rec.photo = typeof value === 'string' ? '' : `foto_${++seq}.jpg`;
      else if (['quantity', 'unitPrice', 'photoSize', 'createdAt'].includes(key)) rec[key] = Number(value);
      else if (key === 'data') rec.data = JSON.parse(String(value));
      else rec[key] = value;
    }
    return rec;
  };
  const parseFilter = (filter: string) => /^(\w+) = "(.*)"$/.exec(filter)!;
  const storedFiles = new Map<string, Uint8Array>();
  const fileServer = express();
  fileServer.get('/files/:name', (req, res) => {
    if (req.query.token !== 'tkn') { res.status(403).end(); return; }
    const file = storedFiles.get(req.params.name);
    if (!file) { res.status(404).end(); return; }
    res.end(Buffer.from(file));
  });
  const s3 = fileServer.listen(0, '127.0.0.1');
  await new Promise((r) => s3.once('listening', r));
  const fileBase = `http://127.0.0.1:${(s3.address() as AddressInfo).port}`;
  const fakePb: any = {
    collection: (name: string) => {
      check('D0 koleksi yang dipakai fixed_assets', name === 'fixed_assets');
      return {
        getFirstListItem: async (filter: string) => {
          const [, key, value] = parseFilter(filter);
          const hit = records.find((r) => r[key] === value);
          if (!hit) throw Object.assign(new Error('not found'), { status: 404 });
          return hit;
        },
        create: async (form: FormData) => {
          formsSent.push(form);
          const rec = toRecord(form, { id: `pb${records.length + 1}` });
          if (records.some((r) => r.legacyId === rec.legacyId)) {
            throw Object.assign(new Error('Failed to create record.'), { status: 400, response: { data: { legacyId: { code: 'validation_not_unique' } } } });
          }
          const file = form.get('photo');
          if (file && typeof file !== 'string') storedFiles.set(rec.photo, new Uint8Array(await (file as Blob).arrayBuffer()));
          records.push(rec);
          return rec;
        },
        update: async (id: string, form: FormData) => {
          formsSent.push(form);
          const index = records.findIndex((r) => r.id === id);
          const rec = toRecord(form, records[index]);
          const file = form.get('photo');
          if (file && typeof file !== 'string') storedFiles.set(rec.photo, new Uint8Array(await (file as Blob).arrayBuffer()));
          records[index] = rec;
          return rec;
        },
      };
    },
    files: {
      getToken: async () => 'tkn',
      getURL: (_record: any, name: string, options: { token: string }) => `${fileBase}/files/${name}?token=${options.token}`,
    },
  };
  const pbStore = pocketBaseFixedAssetStore(async (fn) => fn(fakePb));
  const png = photoBytes('png', 300_000);
  const pbFields: FixedAssetRecordFields = {
    ...input({ code: 'PB-1' }), id: 'fa_pb_1', photoSha256: sha256Hex(png), photoType: 'image/png',
    photoSize: png.length, createdAt: 1, createdBy: 'x', createdByRole: 'ADMIN',
  } as FixedAssetRecordFields;
  delete (pbFields as any).photoDataUrl;
  await pbStore.save(pbFields, { type: 'image/png', bytes: png }, { mode: 'create', keepPhoto: false });
  const sentPhoto = formsSent[0].get('photo') as Blob;
  check('D1 foto dikirim sebagai berkas, bukan teks', typeof sentPhoto !== 'string' && sentPhoto.type === 'image/png');
  check('D1 byte berkas yang dikirim sama persis', Buffer.compare(Buffer.from(await sentPhoto.arrayBuffer()), Buffer.from(png)) === 0);
  check('D2 legacyId + cermin data tanpa isi foto', formsSent[0].get('legacyId') === 'fa_pb_1' && !String(formsSent[0].get('data')).includes('base64'));
  check('D3 baca ulang dari id', (await pbStore.findById('fa_pb_1'))?.photoSha256 === sha256Hex(png));
  const readBack = await pbStore.readPhoto('fa_pb_1');
  check('D4 foto dibaca kembali utuh lewat token berkas', Boolean(readBack) && Buffer.compare(Buffer.from(readBack!.bytes), Buffer.from(png)) === 0 && readBack!.type === 'image/png');
  await pbStore.save({ ...pbFields, id: 'fa_pb_2' }, null, { mode: 'create', keepPhoto: false });
  check('D5 kode sama dengan id berbeda diterima', records.length === 2);
  let duplicateId = '';
  try {
    await pbStore.save(pbFields, null, { mode: 'create', keepPhoto: false });
  } catch (err) { duplicateId = (err as { code?: string }).code || ''; }
  check('D5 id kembar ditolak', duplicateId === 'DUPLICATE_ID');
  await pbStore.save({ ...pbFields, name: 'Ganti nama' }, null, { mode: 'update', keepPhoto: true });
  check('D6 perbarui tanpa foto + keepPhoto tidak menghapus foto', formsSent.at(-1)!.get('photo') === null && Boolean(records[0].photo));
  const asApp = fixedAssetFromRecord({ ...records[0], ...records[0].data, id: 'fa_pb_1' });
  check('D7 record -> aset dengan alamat foto server', asApp?.photoDataUrl === `/api/fixed-assets/fa_pb_1/photo?v=${sha256Hex(png)}`);
  check('D7 sidik tetap terbaca walau berkas hilang', Boolean(fixedAssetFromRecord({ ...records[0].data, id: 'z', photo: '' })?.photoDataUrl));
  check('D7 record tanpa sidik -> tanpa foto', fixedAssetFromRecord({ ...records[0].data, id: 'z', photoSha256: '' })?.photoDataUrl === '');
  s3.close();

  /* E. sisi browser ---------------------------------------------------- */
  const memory = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => { memory.set(k, v); },
    removeItem: (k: string) => { memory.delete(k); },
  };
  const client = await import('../src/utils/fixedAssetClient.ts');
  const realFetch = globalThis.fetch;
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return realFetch(base + url, { ...init, headers: { ...(init?.headers as Record<string, string>), 'x-test-role': 'DEVELOPER' } });
  }) as typeof fetch;
  store.rows.clear();
  store.photos.clear();
  const webp = photoBytes('webp', 200_000);
  await client.saveFixedAsset(input({ code: 'CL-1', photoDataUrl: dataUrl('image/webp', webp) }));
  check('E1 saveFixedAsset memakai POST /api/fixed-assets', calls[0].url === '/api/fixed-assets' && calls[0].init?.method === 'POST' && calls[0].init?.credentials === 'same-origin');
  check('E1 badan = isian apa adanya', JSON.parse(String(calls[0].init?.body)).code === 'CL-1');
  const mirror = client.readStoredFixedAssets();
  check('E2 cermin perangkat berisi aset tanpa isi foto', mirror.length === 1 && !memory.get(client.FIXED_ASSETS_STORAGE_KEY)!.includes('base64'));
  let rejected = '';
  try { await client.saveFixedAsset(input({ code: 'CL-1', quantity: 0 })); } catch (err) { rejected = (err as Error).message; }
  check('E3 penolakan server diteruskan sebagai alasan', /Jumlah/.test(rejected));
  const embedded = await client.fetchFixedAssetPhotoDataUrl(mirror[0]);
  check('E4 foto untuk cadangan = data URL dengan byte asli', embedded === dataUrl('image/webp', webp));
  store.photos.set(mirror[0].id, { type: 'image/webp', bytes: photoBytes('webp', 64) });
  let tamper = '';
  try { await client.fetchFixedAssetPhotoDataUrl(mirror[0]); } catch (err) { tamper = (err as Error).message; }
  check('E5 foto server tidak sama -> cadangan gagal, bukan diam', tamper.length > 0);
  client.writeStoredFixedAssets([{ ...mirror[0], photoDataUrl: dataUrl('image/webp', webp) }]);
  check('E6 pulihkan ke perangkat tidak menyimpan isi foto', !memory.get(client.FIXED_ASSETS_STORAGE_KEY)!.includes('base64'));
  globalThis.fetch = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
  let offline = '';
  try { await client.saveFixedAsset(input({ code: 'CL-2' })); } catch (err) { offline = (err as Error).message; }
  check('E7 server tidak terjangkau -> minta periksa daftar sebelum mengulang', /tidak bisa dihubungi/.test(offline) && /Periksa daftar aset/.test(offline));
  globalThis.fetch = (async () => new Response(JSON.stringify({ success: false }), { status: 200 })) as typeof fetch;
  let unconfirmed = '';
  try { await client.restoreFixedAssetToServer(mirror[0]); } catch (err) { unconfirmed = (err as Error).message; }
  check('E8 respons pemulihan tanpa konfirmasi ditolak', /tidak mengonfirmasi/.test(unconfirmed));
  globalThis.fetch = realFetch;
} finally {
  server.close();
}

/* F. pemasangan sumber ------------------------------------------------ */
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const serverSrc = read('server.ts');
check('F1 /api/fixed-assets di PRIVATE_API_PREFIXES', /PRIVATE_API_PREFIXES = \[[^\]]*'\/api\/fixed-assets'/s.test(serverSrc));
check('F2 rute dipasang dengan sesi dashboard', /registerFixedAssetRoutes\(app,[\s\S]{0,200}getPosSession\(req\)/.test(serverSrc));
const collections = read('scripts/create-pocketbase-collections.mjs');
const faDef = collections.slice(collections.indexOf("name: 'fixed_assets'"), collections.indexOf("name: 'reconciliation_runs'"));
check('F3 koleksi fixed_assets: tulis hanya server', /createRule: null[\s\S]*updateRule: null[\s\S]*deleteRule: null/.test(faDef));
check('F3 berkas foto protected 2 MB', /FILE\('photo', 2097152, \['image\/jpeg', 'image\/png', 'image\/webp'\]\)/.test(faDef) && /type: 'file'[\s\S]{0,80}maxSelect: 1[\s\S]{0,80}protected: true/.test(collections));
check('F3 hanya id unik, kode boleh berulang', !/UNIQUE INDEX[^']*\(codeKey\)/.test(faDef) &&
  /UNIQUE INDEX[^']*\(legacyId\)/.test(faDef) && /indexes: def\.indexes \|\| \[\]/.test(collections));
check('F4 diagnosa VPS mengenal koleksi', read('scripts/diagnose-live.ps1').includes("'fixed_assets'"));
const appSrc = read('src/App.tsx');
check('F5 langganan di App + dibersihkan', /subscribeFixedAssets\(/.test(appSrc) && /unsubFixedAssets\(\)/.test(appSrc));
check('F5 tanda siap hanya dari snapshot server', /useState\(false\)/.test(appSrc.slice(appSrc.indexOf('fixedAssetsReady'))) &&
  /subscribeFixedAssets\(\(cloudFixedAssets\) => \{[\s\S]{0,120}setFixedAssetsReady\(true\)/.test(appSrc));
check('F5 StockScreen menerima daftar + tanda siap', /fixedAssets=\{fixedAssets\}/.test(appSrc) && /fixedAssetsReady=\{fixedAssetsReady\}/.test(appSrc));
const backupSrc = read('src/utils/backupUtils.ts');
check('F6 cadangan melampirkan foto asli lewat daftar domain', /attach: async/.test(backupSrc) && /for \(const domain of BACKUP_DOMAINS\)[\s\S]*?await access\.attach/.test(backupSrc));
check('F6 unduh cadangan menunggu foto', /await prepareBackupPayload\(\)/.test(backupSrc) && /await downloadBackupJSON\(/.test(read('src/components/CustomerScreen.tsx')));
const browserSrc = read('src/utils/fixedAssets.ts') + read('src/utils/fixedAssetClient.ts');
check('F7 modul aturan murni', !/from '\.\.\/backend\//.test(read('src/utils/fixedAssets.ts')) && !/localStorage|window\./.test(read('src/utils/fixedAssets.ts').replace(/\/\*[\s\S]*?\*\//g, '')));
check('F8 browser tidak menulis koleksi langsung', !/collection\('fixed_assets'\)|upsertRecord\('fixed_assets'/.test(browserSrc + read('src/backend/pocketbaseBackend.ts')));
check('F9 tidak menyentuh Total Aset Toko / jurnal', !/assetAdjustment|ledger|recordAssetAdjustments/i.test(read('server/fixedAssetsApi.ts') + browserSrc));
check('F10 sidik foto dihitung server', createHash('sha256').update('x').digest('hex') === sha256Hex(new TextEncoder().encode('x')));

if (failures > 0) {
  console.error(`\n${failures} pemeriksaan aset tetap gagal.`);
  process.exit(1);
}
console.log('\nSemua pemeriksaan aset tetap lulus.');
