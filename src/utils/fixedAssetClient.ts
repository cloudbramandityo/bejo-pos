/**
 * Jalur browser untuk aset tetap: kirim ke server, cermin perangkat, dan
 * pengambilan foto asli untuk berkas cadangan.
 *
 * Tulis hanya lewat rute server `/api/fixed-assets` (koleksi `fixed_assets`
 * dikunci superuser), tidak lewat antrean kirim ulang: foto 2 MB tidak muat di
 * penyimpanan perangkat, jadi kegagalan dilaporkan apa adanya ke operator.
 */
import {
  encodeBase64,
  sniffFixedAssetPhotoType,
  type FixedAsset,
  type FixedAssetInput,
} from './fixedAssets';

export {
  FIXED_ASSET_PHOTO_MAX_BYTES,
  FIXED_ASSET_PHOTO_TYPES,
} from './fixedAssets';

export const FIXED_ASSETS_STORAGE_KEY = 'bejo_pos_fixed_assets_v1';
export const FIXED_ASSETS_UPDATED_EVENT = 'bejo_fixed_assets_updated';

interface ApiFailure {
  error?: string;
  code?: string;
  details?: unknown;
}

async function readFailure(response: Response): Promise<string> {
  let data: ApiFailure | null = null;
  try {
    data = (await response.json()) as ApiFailure;
  } catch {
    data = null;
  }
  if (data?.error) return data.error;
  if (response.status === 401) return 'Sesi login berakhir. Silakan masuk lagi.';
  if (response.status === 403) return 'Akun ini tidak berwenang mencatat aset.';
  if (response.status === 413) return 'Ukuran foto maksimal 2 MB.';
  return `Server menolak permintaan (kode ${response.status}).`;
}

async function postJson(path: string, body: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error('Server tidak bisa dihubungi. Periksa daftar aset sebelum mengulang.');
  }
  if (!response.ok) {
    const error = new Error(await readFailure(response)) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/** Catat aset baru. Menolak (reject) dengan alasan dari server bila gagal. */
export async function saveFixedAsset(input: FixedAssetInput): Promise<void> {
  const result = (await postJson('/api/fixed-assets', input)) as { success?: boolean; asset?: FixedAsset } | null;
  if (!result?.success || !result.asset) {
    throw new Error('Server tidak mengonfirmasi aset tersimpan. Periksa daftar aset sebelum mengulang.');
  }
  const current = readStoredFixedAssets();
  writeStoredFixedAssets([result.asset, ...current.filter((item) => item.id !== result.asset!.id)]);
}

/**
 * Pulihkan satu aset dari berkas cadangan. `photoDataUrl` berisi data URL foto
 * asli (dari berkas) atau '' bila tanpa foto; server mencocokkan sidik foto.
 */
export async function restoreFixedAssetToServer(asset: FixedAsset): Promise<void> {
  const result = (await postJson('/api/fixed-assets/restore', asset)) as { success?: boolean; asset?: FixedAsset } | null;
  if (!result?.success || result.asset?.id !== asset.id) {
    throw new Error('Server tidak mengonfirmasi aset dipulihkan. Periksa daftar aset sebelum mengulang.');
  }
}

function stripPhotoBytes(asset: FixedAsset): FixedAsset {
  return asset.photoDataUrl?.startsWith('data:') ? { ...asset, photoDataUrl: '' } : asset;
}

export function readStoredFixedAssets(): FixedAsset[] {
  try {
    const raw = localStorage.getItem(FIXED_ASSETS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as FixedAsset[]) : [];
  } catch {
    return [];
  }
}

/** Cermin perangkat hanya menyimpan data aset dan alamat fotonya, bukan isi foto. */
export function writeStoredFixedAssets(list: FixedAsset[]): boolean {
  try {
    localStorage.setItem(FIXED_ASSETS_STORAGE_KEY, JSON.stringify(list.map(stripPhotoBytes)));
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(FIXED_ASSETS_UPDATED_EVENT));
    return true;
  } catch (err) {
    console.warn('[FixedAssets] cermin perangkat gagal disimpan:', err);
    return false;
  }
}

async function sha256HexOf(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Ambil foto asli dari server menjadi data URL untuk berkas cadangan. Gagal bila
 * server tidak menjawab atau isi foto berbeda dari sidik yang tercatat — berkas
 * cadangan tidak boleh diam-diam kehilangan foto.
 */
export async function fetchFixedAssetPhotoDataUrl(asset: FixedAsset): Promise<string> {
  if (!asset.photoSha256) return '';
  const url = asset.photoDataUrl && !asset.photoDataUrl.startsWith('data:')
    ? asset.photoDataUrl
    : `/api/fixed-assets/${encodeURIComponent(asset.id)}/photo`;
  let response: Response;
  try {
    response = await fetch(url, { credentials: 'same-origin', cache: 'no-cache' });
  } catch {
    throw new Error(`Foto aset "${asset.code}" tidak bisa diambil: server tidak bisa dihubungi.`);
  }
  if (!response.ok) {
    throw new Error(`Foto aset "${asset.code}" tidak bisa diambil: ${await readFailure(response)}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if ((await sha256HexOf(bytes)) !== asset.photoSha256) {
    throw new Error(`Foto aset "${asset.code}" yang diterima tidak sama dengan foto asli.`);
  }
  const type = sniffFixedAssetPhotoType(bytes);
  if (!type) throw new Error(`Foto aset "${asset.code}" bukan berkas JPG, PNG, atau WEBP.`);
  return `data:${type};base64,${encodeBase64(bytes)}`;
}
