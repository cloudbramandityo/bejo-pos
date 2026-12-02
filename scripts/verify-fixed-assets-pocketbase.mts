/**
 * Verifikasi aset tetap terhadap PocketBase SUNGGUHAN yang terisolasi.
 *
 * Menyalakan pocketbase.exe baru di folder sementara (di dalam proyek, dihapus
 * di akhir) pada port acak 127.0.0.1, memasang skema dari
 * scripts/create-pocketbase-collections.mjs, lalu menguji rute
 * server/fixedAssetsApi.ts dengan penyimpanan PocketBase asli: multipart
 * create, foto protected, pemulihan, kode kembar, cadangan gagal saat berkas
 * foto hilang, kanal realtime, lalu bersih-bersih.
 *
 * Tidak menyentuh database pengembangan maupun produksi; kredensial superuser
 * dibuat acak per run dan tidak pernah dicetak.
 *
 *   npx tsx scripts/verify-fixed-assets-pocketbase.mts [--pb-exe <path>]
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, copyFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import PocketBase from 'pocketbase/cjs';
import { registerFixedAssetRoutes, pocketBaseFixedAssetStore } from '../server/fixedAssetsApi';
import { registerRequestBodyLimits } from '../server/requestBodyLimits';
import { fixedAssetFromRecord, encodeBase64, type FixedAsset } from '../src/utils/fixedAssets';

const root = process.cwd();
const argIdx = process.argv.indexOf('--pb-exe');
const sourceExe = argIdx > 0 ? process.argv[argIdx + 1] : path.join(root, '.development-pocketbase', 'pocketbase.exe');
const workDir = path.join(root, `.pb-verify-${randomBytes(4).toString('hex')}`);
const results: { name: string; ok: boolean; info?: string }[] = [];
const check = (name: string, ok: boolean, info?: string) => {
  results.push({ name, ok, info });
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${info ? ` — ${info}` : ''}`);
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

async function waitHealthy(url: string, ms = 20000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const r = await fetch(`${url}/api/health`);
      if (r.ok) return;
    } catch { /* belum siap */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('PocketBase terisolasi tidak siap dalam 20 detik.');
}

function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** PNG sah (RGB) berukuran w×h dengan isi acak -> ukuran berkas besar, byte unik. */
function makePng(w: number, h: number): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  const noise = randomBytes(raw.length);
  for (let y = 0; y < h; y += 1) {
    raw[y * (w * 3 + 1)] = 0;
    noise.copy(raw, y * (w * 3 + 1) + 1, y * (w * 3 + 1) + 1, (y + 1) * (w * 3 + 1));
  }
  const idat = zlib.deflateSync(raw, { level: 0 });
  return new Uint8Array(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0)),
  ]));
}
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const dataUrl = (b: Uint8Array) => `data:image/png;base64,${encodeBase64(b)}`;
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

/** Bentuk yang diterima browser: kolom + cermin `data`, id aplikasi dari cermin/legacyId. */
function asBrowserSees(record: Record<string, any>): FixedAsset | null {
  const { collectionId, collectionName, expand, ...rest } = record;
  const merged = { ...rest, ...(rest.data && typeof rest.data === 'object' ? rest.data : {}) };
  merged.id = rest.data?.id || rest.legacyId || rest.id;
  return fixedAssetFromRecord(merged);
}

let pbProc: ChildProcess | null = null;
let httpServer: import('node:http').Server | null = null;

async function main() {
  if (!existsSync(sourceExe)) throw new Error(`pocketbase.exe tidak ditemukan: ${sourceExe}`);
  mkdirSync(workDir, { recursive: true });
  const exe = path.join(workDir, 'pocketbase.exe');
  copyFileSync(sourceExe, exe);
  const dataDir = path.join(workDir, 'pb_data');
  const pbPort = await freePort();
  const pbUrl = `http://127.0.0.1:${pbPort}`;
  const adminEmail = `verify-${randomBytes(4).toString('hex')}@verify.local`;
  const adminPass = randomBytes(18).toString('base64url');

  const upsert = spawnSync(exe, ['superuser', 'upsert', adminEmail, adminPass, `--dir=${dataDir}`], { encoding: 'utf8' });
  if (upsert.status !== 0) throw new Error(`superuser upsert gagal: ${upsert.stderr || upsert.stdout}`);
  pbProc = spawn(exe, ['serve', `--http=127.0.0.1:${pbPort}`, `--dir=${dataDir}`], { stdio: 'ignore', windowsHide: true });
  await waitHealthy(pbUrl);
  check('PB0 PocketBase terisolasi hidup di port acak', true, `127.0.0.1:${pbPort}, folder ${path.basename(workDir)}`);

  const schema = spawnSync(process.execPath, [path.join(root, 'scripts', 'create-pocketbase-collections.mjs')], {
    encoding: 'utf8',
    env: { ...process.env, POCKETBASE_URL: pbUrl, PB_ADMIN_EMAIL: adminEmail, PB_ADMIN_PASSWORD: adminPass },
  });
  check('PB1 skema koleksi terpasang lewat create-pocketbase-collections.mjs', schema.status === 0,
    schema.status === 0 ? undefined : (schema.stderr || schema.stdout).slice(-600));
  if (schema.status !== 0) return;

  const admin = new PocketBase(pbUrl);
  admin.autoCancellation(false);
  await admin.collection('_superusers').authWithPassword(adminEmail, adminPass);
  const col = await admin.collections.getOne('fixed_assets');
  const photoField = (col.fields as any[]).find((f) => f.name === 'photo');
  check('PB2 kolom foto protected, 2 MiB, tiga jenis', Boolean(photoField?.protected) && photoField?.maxSize === 2097152
    && JSON.stringify(photoField?.mimeTypes) === JSON.stringify(['image/jpeg', 'image/png', 'image/webp']));
  const uniqueCode = (col.indexes || []).some((ix: string) => /UNIQUE/i.test(ix) && /\(\s*`?(code|codeKey)`?\s*\)/i.test(ix));
  check('PB3 tidak ada indeks unik pada kode aset', !uniqueCode, (col.indexes || []).join(' | '));
  check('PB4 browser tidak bisa tulis langsung (rule create/update/delete null)',
    col.createRule === null && col.updateRule === null && col.deleteRule === null);

  // Akun biasa (seperti akun sinkronisasi browser) untuk baca + realtime.
  const userEmail = `reader-${randomBytes(4).toString('hex')}@verify.local`;
  const userPass = randomBytes(18).toString('base64url');
  await admin.collection('users').create({ email: userEmail, password: userPass, passwordConfirm: userPass, name: 'verify' });
  const reader = new PocketBase(pbUrl);
  reader.autoCancellation(false);
  await reader.collection('users').authWithPassword(userEmail, userPass);

  const runAdmin = async <T,>(fn: (pb: PocketBase) => Promise<T>): Promise<T> => fn(admin);
  const app = express();
  registerRequestBodyLimits(app);
  registerFixedAssetRoutes(app, {
    getActor: (req) => {
      const role = String(req.headers['x-verify-role'] || '');
      return role ? { role, name: `Penguji ${role}` } : null;
    },
    store: pocketBaseFixedAssetStore(runAdmin),
  });
  const appPort = await freePort();
  httpServer = await new Promise((resolve) => { const s = app.listen(appPort, '127.0.0.1', () => resolve(s)); });
  const api = `http://127.0.0.1:${appPort}`;
  const post = (p: string, body: unknown, role = 'ADMIN') => fetch(`${api}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(role ? { 'x-verify-role': role } : {}) },
    body: JSON.stringify(body),
  });
  const getPhoto = (id: string, role = 'OWNER') => fetch(`${api}/api/fixed-assets/${encodeURIComponent(id)}/photo`, {
    headers: role ? { 'x-verify-role': role } : {},
  });

  // Realtime: berlangganan sebagai akun biasa sebelum menulis.
  const realtimeEvents: any[] = [];
  const sseAbort = new AbortController();
  let realtimeReady = false;
  try {
    const sse = await fetch(`${pbUrl}/api/realtime`, { signal: sseAbort.signal });
    const reader2 = sse.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let clientId = '';
    const pump = (async () => {
      for (;;) {
        const { value, done } = await reader2.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, idx); buffer = buffer.slice(idx + 2);
          const ev = /^event:(.*)$/m.exec(block)?.[1]?.trim();
          const data = /^data:(.*)$/m.exec(block)?.[1]?.trim();
          if (ev === 'PB_CONNECT' && data) clientId = JSON.parse(data).clientId;
          else if (ev === 'fixed_assets' && data) realtimeEvents.push(JSON.parse(data));
        }
      }
    })().catch(() => {});
    void pump;
    const until = Date.now() + 5000;
    while (!clientId && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    const sub = await fetch(`${pbUrl}/api/realtime`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: reader.authStore.token },
      body: JSON.stringify({ clientId, subscriptions: ['fixed_assets'] }),
    });
    realtimeReady = Boolean(clientId) && sub.status === 204;
  } catch (err) {
    realtimeReady = false;
  }
  check('RT0 kanal realtime fixed_assets terbuka untuk akun login', realtimeReady);

  const tag = randomBytes(3).toString('hex').toUpperCase();
  const code = `VERIFY-${tag}`;
  const bigPhoto = makePng(800, 600); // ~1,4 MB, di bawah 2 MiB
  const base = {
    code, name: `Mesin uji ${tag}`, category: 'Mesin Cetak Besar', brand: 'Uji', quantity: 1, unitPrice: 12500000.5,
    purchaseDate: '2026-11-30', condition: 'Baru', location: 'Gudang uji', notes: 'baris 1\nbaris 2',
  };

  // Gerbang peran.
  check('R1 tanpa sesi = 401', (await post('/api/fixed-assets', { ...base, photoDataUrl: '' }, '')).status === 401);
  check('R2 SPK = 403', (await post('/api/fixed-assets', { ...base, photoDataUrl: '' }, 'SPK')).status === 403);

  // Create multipart nyata dengan foto besar.
  const r1 = await post('/api/fixed-assets', { ...base, photoDataUrl: dataUrl(bigPhoto) });
  const j1 = await r1.json() as any;
  check('C1 create dengan foto 201', r1.status === 201 && j1.success === true, `${r1.status} ${j1.error || ''} ukuran ${bigPhoto.length} B`);
  const a1 = j1.asset as FixedAsset;
  const rec1 = await admin.collection('fixed_assets').getFirstListItem(`legacyId = "${a1.id}"`);
  check('C2 record tersimpan dengan berkas foto + kolom angka', Boolean(rec1.photo) && rec1.quantity === 1
    && rec1.unitPrice === 12500000.5 && rec1.photoSha256 === sha(bigPhoto) && rec1.photoSize === bigPhoto.length,
    `photo=${rec1.photo} qty=${rec1.quantity} price=${rec1.unitPrice}`);
  check('C3 cermin data tanpa byte foto', !JSON.stringify(rec1.data || {}).includes('base64'));
  check('C4 catatan multibaris utuh', rec1.notes === base.notes && rec1.data?.notes === base.notes, JSON.stringify({ kolom: rec1.notes, cermin: rec1.data?.notes, balasan: a1.notes }));

  // Foto protected: tanpa token ditolak; lewat rute = byte asli.
  const directNoToken = await fetch(admin.files.getURL(rec1, rec1.photo));
  check('P1 berkas foto tidak bisa dibaca tanpa token', directNoToken.status !== 200, `status ${directNoToken.status}`);
  const readerToken = await reader.files.getToken();
  const directReader = await fetch(reader.files.getURL(rec1, rec1.photo, { token: readerToken }));
  check('P2 akun login dengan token berkas bisa membaca foto (aturan view)', directReader.status === 200);
  const g1 = await getPhoto(a1.id);
  const g1bytes = new Uint8Array(await g1.arrayBuffer());
  check('P3 GET rute foto = byte asli persis', g1.status === 200 && same(g1bytes, bigPhoto) && g1.headers.get('content-type') === 'image/png',
    `status ${g1.status}, ${g1bytes.length} B, sha ${sha(g1bytes) === sha(bigPhoto)}`);
  check('P4 rute foto tanpa sesi = 401', (await getPhoto(a1.id, '')).status === 401);
  const etag = g1.headers.get('etag') || '';
  const g304 = await fetch(`${api}/api/fixed-assets/${a1.id}/photo`, { headers: { 'x-verify-role': 'OWNER', 'If-None-Match': etag } });
  check('P5 ETag = sha, 304 saat sama', etag === `"${sha(bigPhoto)}"` && g304.status === 304);

  // Kode kembar diizinkan.
  const r2 = await post('/api/fixed-assets', { ...base, name: `Mesin uji kembar ${tag}`, photoDataUrl: '' });
  const j2 = await r2.json() as any;
  check('D1 kode sama boleh dicatat lagi', r2.status === 201 && j2.asset?.code === code && j2.asset?.id !== a1.id, `${r2.status} ${j2.error || ''}`);
  const sameCode = await reader.collection('fixed_assets').getFullList({ filter: `code = "${code}"` });
  check('D2 dua record dengan kode sama terbaca browser', sameCode.length === 2);

  // Pandangan browser (fetchFixedAssetsFromServer memakai bentuk yang sama).
  const listed = (await reader.collection('fixed_assets').getFullList()).map((r) => asBrowserSees(r as any));
  const seen1 = listed.find((x) => x?.id === a1.id);
  check('B1 daftar browser memuat sidik foto + alamat rute', Boolean(seen1) && seen1!.photoSha256 === sha(bigPhoto)
    && seen1!.photoDataUrl.startsWith(`/api/fixed-assets/${a1.id}/photo`));

  // Pemulihan: aset baru dari berkas (id lama) dengan foto tersemat.
  const smallPhoto = makePng(40, 30);
  const restoreId = `fa_restore_${tag.toLowerCase()}`;
  const rr1 = await post('/api/fixed-assets/restore', {
    ...base, id: restoreId, name: `Pulih ${tag}`, photoDataUrl: dataUrl(smallPhoto), photoSha256: sha(smallPhoto),
    createdAt: 1700000000000, createdBy: 'Pencatat Lama', createdByRole: 'OWNER',
  });
  const jr1 = await rr1.json() as any;
  check('S1 pulihkan aset baru dengan foto', rr1.status === 200 && jr1.created === true, `${rr1.status} ${jr1.error || ''}`);
  const gr1 = new Uint8Array(await (await getPhoto(restoreId)).arrayBuffer());
  check('S2 foto hasil pulih = byte asli', same(gr1, smallPhoto));
  const recR = await admin.collection('fixed_assets').getFirstListItem(`legacyId = "${restoreId}"`);
  check('S3 pencatat asli dipertahankan', recR.createdBy === 'Pencatat Lama' && recR.createdAt === 1700000000000);

  // Pulihkan ulang tanpa isi foto tetapi sidik sama -> foto server dipakai (setelah diverifikasi).
  const rr2 = await post('/api/fixed-assets/restore', { ...base, id: restoreId, name: `Pulih ubah ${tag}`, photoDataUrl: '', photoSha256: sha(smallPhoto) });
  check('S4 tanpa isi foto + sidik sama -> foto server dipertahankan', rr2.status === 200
    && same(new Uint8Array(await (await getPhoto(restoreId)).arrayBuffer()), smallPhoto), `status ${rr2.status}`);
  // Sidik berbeda dari isi -> 422.
  const rr3 = await post('/api/fixed-assets/restore', { ...base, id: restoreId, photoDataUrl: dataUrl(smallPhoto), photoSha256: 'a'.repeat(64) });
  check('S5 sidik tidak cocok dengan isi -> 422', rr3.status === 422);
  // Pulihkan kode kembar lewat jalur pulih.
  const rr4 = await post('/api/fixed-assets/restore', { ...base, id: `fa_dup_${tag.toLowerCase()}`, photoDataUrl: '' });
  check('S6 pulihkan aset lain berkode sama diterima', rr4.status === 200, `status ${rr4.status}`);

  // Berkas foto hilang di server: sidik tetap tercatat, rute menolak, pulih tanpa foto ditolak.
  await admin.collection('fixed_assets').update(recR.id, { photo: null });
  const afterLoss = await admin.collection('fixed_assets').getOne(recR.id);
  const seenLoss = asBrowserSees(afterLoss as any);
  check('L1 berkas foto hilang -> daftar tetap membawa sidik (cadangan tidak diam-diam tanpa foto)',
    !afterLoss.photo && seenLoss?.photoSha256 === sha(smallPhoto), `photo="${afterLoss.photo}" sha=${seenLoss?.photoSha256 ? 'ada' : 'kosong'}`);
  const gLoss = await getPhoto(restoreId);
  check('L2 rute foto menolak terang (bukan 200)', gLoss.status === 404, `status ${gLoss.status}`);
  const rr5 = await post('/api/fixed-assets/restore', { ...base, id: restoreId, photoDataUrl: '', photoSha256: sha(smallPhoto) });
  check('L3 pulih tanpa isi foto saat foto server hilang -> 422 PHOTO_MISSING', rr5.status === 422);

  // Batas ukuran foto.
  const tooBig = makePng(1000, 800); // > 2 MiB
  const rBig = await post('/api/fixed-assets', { ...base, photoDataUrl: dataUrl(tooBig) });
  check('Z1 foto > 2 MiB ditolak', rBig.status === 400 || rBig.status === 413, `status ${rBig.status}, ${tooBig.length} B`);

  // Realtime menerima event create.
  await new Promise((r) => setTimeout(r, 500));
  const createdIds = new Set(realtimeEvents.filter((e) => e.action === 'create').map((e) => e.record?.legacyId));
  check('RT1 event create sampai ke pelanggan realtime', createdIds.has(a1.id) && createdIds.has(restoreId),
    `${realtimeEvents.length} event`);
  sseAbort.abort();
}

async function cleanup() {
  if (httpServer) await new Promise((r) => httpServer!.close(() => r(null)));
  if (pbProc && pbProc.exitCode === null) {
    pbProc.kill();
    await new Promise((r) => { pbProc!.once('exit', r); setTimeout(r, 5000); });
  }
  for (let i = 0; i < 10 && existsSync(workDir); i += 1) {
    try { rmSync(workDir, { recursive: true, force: true }); } catch { await new Promise((r) => setTimeout(r, 300)); }
  }
  check('X1 proses PocketBase uji berhenti', !pbProc || pbProc.exitCode !== null || pbProc.signalCode !== null);
  check('X2 folder data uji terhapus', !existsSync(workDir));
}

let fatal: unknown = null;
try {
  await main();
} catch (err) {
  fatal = err;
  check('FATAL', false, err instanceof Error ? err.message : String(err));
} finally {
  await cleanup();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} pemeriksaan lulus.`);
process.exit(failed.length || fatal ? 1 : 0);