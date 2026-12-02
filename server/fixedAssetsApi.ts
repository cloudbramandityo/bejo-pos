/**
 * Rute pencatatan aset tetap (tab Stok -> Penambahan Aset).
 *
 * - `POST /api/fixed-assets`              catat aset baru (JSON = FixedAssetInput)
 * - `POST /api/fixed-assets/restore`      pulihkan satu aset dari berkas cadangan (upsert per id)
 * - `GET  /api/fixed-assets/:id/photo`    byte foto asli, sama persis dengan yang diunggah
 *
 * Seluruh rute ada di bawah `PRIVATE_API_PREFIXES` (`server.ts`), jadi tanpa sesi
 * dashboard = 401. Peran dinilai lewat `canManageFixedAssets` (403 untuk peran lain).
 * Koleksi `fixed_assets` hanya bisa ditulis superuser, sehingga rute ini adalah
 * satu-satunya jalur tulis. Foto dikirim ke PocketBase sebagai berkas utuh dan tidak
 * pernah melewati `sanitizeForDb` di browser (yang memotong isi di atas 50.000 karakter).
 *
 * Mencatat aset tidak mengubah Total Aset Toko maupun jurnal.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import type PocketBase from 'pocketbase/cjs';
import {
  FIXED_ASSET_PHOTO_TYPES,
  describeFixedAssetErrors,
  fixedAssetFromRecord,
  validateFixedAssetInput,
  type DecodedFixedAssetPhoto,
  type FixedAsset,
  type FixedAssetInput,
} from '../src/utils/fixedAssets';
import { canManageFixedAssets } from '../src/utils/recordAccess';

export const FIXED_ASSET_COLLECTION = 'fixed_assets';
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SHA_PATTERN = /^[a-f0-9]{64}$/;

export interface FixedAssetActor {
  role: string;
  name: string;
}

/** Kolom yang disimpan di server (tanpa byte foto). */
export interface FixedAssetRecordFields extends Omit<FixedAssetInput, 'photoDataUrl'> {
  id: string;
  photoSha256: string;
  photoType: string;
  photoSize: number;
  createdAt: number;
  createdBy: string;
  createdByRole: string;
}

export interface StoredPhoto {
  type: string;
  bytes: Uint8Array;
}

export interface FixedAssetStore {
  findById(id: string): Promise<FixedAssetRecordFields | null>;
  /** `photo` null = tanpa foto; `keepPhoto` = pertahankan foto yang sudah tersimpan. */
  save(
    fields: FixedAssetRecordFields,
    photo: DecodedFixedAssetPhoto | null,
    options: { mode: 'create' | 'update'; keepPhoto: boolean }
  ): Promise<void>;
  readPhoto(id: string): Promise<StoredPhoto | null>;
}

export class FixedAssetStoreError extends Error {
  constructor(message: string, readonly status: number, readonly code: string, readonly details?: unknown) {
    super(message);
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function newFixedAssetId(now = Date.now()): string {
  return `fa_${now.toString(36)}_${randomBytes(6).toString('hex')}`;
}

function fail(res: Response, status: number, code: string, error: string, details?: unknown): void {
  res.status(status).json({ success: false, code, error, ...(details ? { details } : {}) });
}

function toAsset(fields: FixedAssetRecordFields): FixedAsset {
  return fixedAssetFromRecord({ ...fields, photo: fields.photoSha256 ? 'photo' : '' }) as FixedAsset;
}

function buildFields(
  id: string,
  value: FixedAssetInput,
  photo: DecodedFixedAssetPhoto | null,
  meta: { createdAt: number; createdBy: string; createdByRole: string; keep?: FixedAssetRecordFields | null }
): FixedAssetRecordFields {
  const { photoDataUrl: _ignored, ...rest } = value;
  const kept = meta.keep;
  return {
    ...rest,
    id,
    photoSha256: photo ? sha256Hex(photo.bytes) : kept?.photoSha256 || '',
    photoType: photo ? photo.type : kept?.photoType || '',
    photoSize: photo ? photo.bytes.length : kept?.photoSize || 0,
    createdAt: meta.createdAt,
    createdBy: meta.createdBy,
    createdByRole: meta.createdByRole,
  };
}

function describeStoreError(err: unknown): { status: number; code: string; error: string; details?: unknown } {
  if (err instanceof FixedAssetStoreError) {
    return { status: err.status, code: err.code, error: err.message, details: err.details };
  }
  const anyErr = err as { status?: number; message?: string; response?: { data?: unknown } };
  const reason = anyErr?.message ? String(anyErr.message).slice(0, 200) : 'tanpa keterangan';
  return {
    status: 503,
    code: 'STORE_FAILED',
    error: `Aset belum tersimpan di server. Alasan: ${reason}`,
    details: anyErr?.response?.data,
  };
}

export interface FixedAssetRouteDeps {
  getActor: (req: Request) => FixedAssetActor | null;
  store?: FixedAssetStore;
  now?: () => Date;
}

export function registerFixedAssetRoutes(app: Express, deps: FixedAssetRouteDeps): void {
  const store = () => deps.store ?? pocketBaseFixedAssetStore();
  const now = () => (deps.now ? deps.now() : new Date());

  const authorize = (req: Request, res: Response): FixedAssetActor | null => {
    const actor = deps.getActor(req);
    if (!actor) {
      fail(res, 401, 'AUTH_REQUIRED', 'Sesi login berakhir. Silakan masuk lagi.');
      return null;
    }
    if (!canManageFixedAssets(actor.role)) {
      fail(res, 403, 'FORBIDDEN', 'Akun ini tidak berwenang mencatat aset.');
      return null;
    }
    return actor;
  };

  app.post('/api/fixed-assets', async (req, res) => {
    const actor = authorize(req, res);
    if (!actor) return;
    const checked = validateFixedAssetInput(req.body, now());
    if (!checked.ok || !checked.value) {
      fail(res, 400, 'INVALID_INPUT', describeFixedAssetErrors(checked.errors), checked.errors);
      return;
    }
    try {
      const target = store();
      const fields = buildFields(newFixedAssetId(now().getTime()), checked.value, checked.photo ?? null, {
        createdAt: now().getTime(),
        createdBy: actor.name,
        createdByRole: actor.role,
      });
      await target.save(fields, checked.photo ?? null, { mode: 'create', keepPhoto: false });
      res.status(201).json({ success: true, asset: toAsset(fields) });
    } catch (err) {
      const failure = describeStoreError(err);
      console.error('[FixedAssets] gagal mencatat aset:', failure.code, failure.error);
      fail(res, failure.status, failure.code, failure.error, failure.details);
    }
  });

  app.post('/api/fixed-assets/restore', async (req, res) => {
    const actor = authorize(req, res);
    if (!actor) return;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!ID_PATTERN.test(id)) {
      fail(res, 400, 'INVALID_ID', 'Nomor aset di berkas cadangan tidak sah.');
      return;
    }
    const photoUrl = typeof body.photoDataUrl === 'string' ? body.photoDataUrl : '';
    const embedsPhoto = photoUrl.startsWith('data:');
    const checked = validateFixedAssetInput({ ...body, photoDataUrl: embedsPhoto ? photoUrl : '' }, now());
    if (!checked.ok || !checked.value) {
      fail(res, 400, 'INVALID_INPUT', describeFixedAssetErrors(checked.errors), checked.errors);
      return;
    }
    const expectedSha = typeof body.photoSha256 === 'string' ? body.photoSha256.trim().toLowerCase() : '';
    if (expectedSha && !SHA_PATTERN.test(expectedSha)) {
      fail(res, 400, 'INVALID_PHOTO_HASH', 'Sidik foto di berkas cadangan tidak sah.');
      return;
    }
    const photo = checked.photo ?? null;
    if (photo && expectedSha && sha256Hex(photo.bytes) !== expectedSha) {
      fail(res, 422, 'PHOTO_HASH_MISMATCH', 'Foto di berkas cadangan rusak: isinya tidak sama dengan foto asli.');
      return;
    }
    try {
      const target = store();
      const existing = await target.findById(id);
      let keepPhoto = false;
      if (!photo && expectedSha) {
        const existingPhoto = existing?.photoSha256 === expectedSha ? await target.readPhoto(id) : null;
        if (existingPhoto && sha256Hex(existingPhoto.bytes) === expectedSha) keepPhoto = true;
        else {
          fail(res, 422, 'PHOTO_MISSING', 'Foto aset tidak ada di berkas cadangan, jadi aset ini belum dipulihkan.');
          return;
        }
      }
      const createdAt = typeof body.createdAt === 'number' && Number.isFinite(body.createdAt) && body.createdAt > 0
        ? body.createdAt
        : existing?.createdAt || now().getTime();
      const createdBy = typeof body.createdBy === 'string' && body.createdBy.trim()
        ? body.createdBy.trim().slice(0, 200)
        : existing?.createdBy || actor.name;
      const createdByRole = typeof body.createdByRole === 'string' && body.createdByRole.trim()
        ? body.createdByRole.trim().slice(0, 40)
        : existing?.createdByRole || actor.role;
      const fields = buildFields(id, checked.value, photo, {
        createdAt,
        createdBy,
        createdByRole,
        keep: keepPhoto ? existing : null,
      });
      await target.save(fields, photo, { mode: existing ? 'update' : 'create', keepPhoto });
      res.json({ success: true, asset: toAsset(fields), created: !existing });
    } catch (err) {
      const failure = describeStoreError(err);
      console.error('[FixedAssets] gagal memulihkan aset:', failure.code, failure.error);
      fail(res, failure.status, failure.code, failure.error, failure.details);
    }
  });

  app.get('/api/fixed-assets/:id/photo', async (req, res) => {
    const actor = authorize(req, res);
    if (!actor) return;
    const id = String(req.params.id || '');
    if (!ID_PATTERN.test(id)) {
      fail(res, 400, 'INVALID_ID', 'Nomor aset tidak sah.');
      return;
    }
    try {
      const target = store();
      const fields = await target.findById(id);
      if (!fields || !fields.photoSha256) {
        fail(res, 404, 'PHOTO_NOT_FOUND', 'Aset ini tidak punya foto.');
        return;
      }
      const etag = `"${fields.photoSha256}"`;
      res.setHeader('Cache-Control', 'private, no-cache');
      res.setHeader('ETag', etag);
      if (req.headers['if-none-match'] === etag) {
        res.status(304).end();
        return;
      }
      const photo = await target.readPhoto(id);
      if (!photo) {
        fail(res, 404, 'PHOTO_NOT_FOUND', 'Berkas foto aset tidak ditemukan di server.');
        return;
      }
      if (sha256Hex(photo.bytes) !== fields.photoSha256) {
        fail(res, 500, 'PHOTO_CORRUPTED', 'Berkas foto di server tidak sama dengan foto asli yang diunggah.');
        return;
      }
      const type = (FIXED_ASSET_PHOTO_TYPES as readonly string[]).includes(fields.photoType)
        ? fields.photoType
        : 'application/octet-stream';
      res.setHeader('Content-Type', type);
      res.setHeader('Content-Length', String(photo.bytes.length));
      res.setHeader('Content-Disposition', 'inline');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'");
      res.setHeader('X-Photo-Sha256', fields.photoSha256);
      res.end(Buffer.from(photo.bytes));
    } catch (err) {
      const failure = describeStoreError(err);
      console.error('[FixedAssets] gagal membaca foto:', failure.code, failure.error);
      fail(res, failure.status === 503 ? 503 : failure.status, failure.code, 'Foto aset belum bisa diambil dari server.');
    }
  });
}

/* ---------------------------------------------------------------------- */
/*  Penyimpanan PocketBase                                                 */
/* ---------------------------------------------------------------------- */

type AdminRunner = <T>(fn: (pb: PocketBase) => Promise<T>) => Promise<T>;

const PHOTO_EXTENSION: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

function fieldsFromPbRecord(record: Record<string, unknown>): FixedAssetRecordFields | null {
  const data = (record.data && typeof record.data === 'object' ? record.data : {}) as Record<string, unknown>;
  const id = typeof record.legacyId === 'string' && record.legacyId ? record.legacyId : '';
  if (!id) return null;
  const text = (key: string) => (typeof record[key] === 'string' ? (record[key] as string) : typeof data[key] === 'string' ? (data[key] as string) : '');
  const num = (key: string) => (typeof record[key] === 'number' ? (record[key] as number) : typeof data[key] === 'number' ? (data[key] as number) : 0);
  return {
    id,
    code: text('code'),
    name: text('name'),
    category: text('category'),
    brand: text('brand'),
    quantity: num('quantity'),
    unitPrice: num('unitPrice'),
    purchaseDate: text('purchaseDate'),
    condition: text('condition'),
    location: text('location'),
    notes: text('notes'),
    photoSha256: text('photoSha256'),
    photoType: text('photoType'),
    photoSize: num('photoSize'),
    createdAt: num('createdAt'),
    createdBy: text('createdBy'),
    createdByRole: text('createdByRole'),
  };
}

function quote(value: string): string {
  return value.replace(/[\\"]/g, '');
}

function isUniqueViolation(err: unknown): boolean {
  const data = (err as { response?: { data?: Record<string, { code?: string }> } })?.response?.data;
  return Boolean(data && Object.values(data).some((entry) => entry?.code === 'validation_not_unique'));
}

/**
 * Penyimpanan nyata. `runAdmin` disuntik supaya penjaga bisa memakai klien palsu;
 * bawaannya `runAsAdmin` dari `server/staffStore.ts` (dimuat saat dipakai).
 */
export function pocketBaseFixedAssetStore(runAdmin?: AdminRunner): FixedAssetStore {
  const run: AdminRunner = runAdmin ?? (async (fn) => {
    const { runAsAdmin } = await import('./staffStore');
    return runAsAdmin(fn);
  });

  const findRecord = (pb: PocketBase, filter: string) =>
    pb
      .collection(FIXED_ASSET_COLLECTION)
      .getFirstListItem(filter, { requestKey: null })
      .catch((err: { status?: number }) => {
        if (err?.status === 404) return null;
        throw err;
      });

  return {
    async findById(id) {
      return run(async (pb) => {
        const record = await findRecord(pb, `legacyId = "${quote(id)}"`);
        return record ? fieldsFromPbRecord(record as unknown as Record<string, unknown>) : null;
      });
    },
    async save(fields, photo, options) {
      return run(async (pb) => {
        const form = new FormData();
        const { id, ...columns } = fields;
        form.append('legacyId', id);
        for (const [key, value] of Object.entries(columns)) form.append(key, String(value));
        form.append('data', JSON.stringify({ ...fields }));
        if (photo) {
          const name = `foto-aset.${PHOTO_EXTENSION[photo.type] || 'bin'}`;
          form.append('photo', new Blob([photo.bytes], { type: photo.type }), name);
        } else if (!options.keepPhoto) {
          form.append('photo', '');
        }
        try {
          if (options.mode === 'create') {
            await pb.collection(FIXED_ASSET_COLLECTION).create(form, { requestKey: null });
          } else {
            const record = await findRecord(pb, `legacyId = "${quote(id)}"`);
            if (!record) throw new FixedAssetStoreError('Aset yang akan diperbarui tidak ditemukan.', 404, 'NOT_FOUND');
            await pb.collection(FIXED_ASSET_COLLECTION).update(record.id, form, { requestKey: null });
          }
        } catch (err) {
          if (isUniqueViolation(err)) {
            throw new FixedAssetStoreError('Aset ini sudah tercatat. Periksa daftar aset sebelum mengulang.', 409, 'DUPLICATE_ID');
          }
          throw err;
        }
      });
    },
    async readPhoto(id) {
      return run(async (pb) => {
        const record = await findRecord(pb, `legacyId = "${quote(id)}"`);
        const fileName = record && typeof (record as { photo?: unknown }).photo === 'string'
          ? ((record as { photo?: string }).photo as string)
          : '';
        if (!record || !fileName) return null;
        const token = await pb.files.getToken({ requestKey: null });
        const url = pb.files.getURL(record, fileName, { token });
        const response = await fetch(url);
        if (response.status === 404) return null;
        if (!response.ok) {
          throw new FixedAssetStoreError(`Server berkas menjawab ${response.status}.`, 503, 'PHOTO_READ_FAILED');
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        const data = (record as { data?: { photoType?: string } }).data;
        const type = (record as { photoType?: string }).photoType || data?.photoType || '';
        return { type, bytes };
      });
    },
  };
}
