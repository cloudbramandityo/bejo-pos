/**
 * Aturan tunggal pencatatan aset tetap (tab Stok -> Penambahan Aset).
 *
 * Modul murni: dipakai layar, klien, DAN server (`server/fixedAssetsApi.ts`),
 * jadi tidak boleh menyentuh `localStorage`, `window`, atau modul koneksi server.
 *
 * Mencatat aset hanya mendaftarkannya. Total Aset Toko dan jurnal tidak ikut
 * berubah (keputusan pemilik 2026-12-02).
 */

export const FIXED_ASSET_CATEGORIES = [
  'Mesin Cetak Besar',
  'Mesin Finishing',
  'Komputer & IT',
  'Peralatan Produksi',
  'Furnitur Toko',
] as const;

export const FIXED_ASSET_CONDITIONS = ['Baru', 'Bekas / Second', 'Perlu Perbaikan'] as const;

export type FixedAssetCategory = (typeof FIXED_ASSET_CATEGORIES)[number];
export type FixedAssetCondition = (typeof FIXED_ASSET_CONDITIONS)[number];

/** Batas ukuran foto asli (byte), sama untuk layar dan server. */
export const FIXED_ASSET_PHOTO_MAX_BYTES = 2 * 1024 * 1024;
export const FIXED_ASSET_PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type FixedAssetPhotoType = (typeof FIXED_ASSET_PHOTO_TYPES)[number];

export const FIXED_ASSET_TEXT_MAX = 200;
export const FIXED_ASSET_NOTES_MAX = 2000;
export const FIXED_ASSET_QUANTITY_MAX = 1_000_000;
export const FIXED_ASSET_UNIT_PRICE_MAX = 1_000_000_000_000;

/** Batas badan permintaan JSON berisi foto: base64 foto terbesar + ruang kolom isian. */
export const FIXED_ASSET_REQUEST_MAX_BYTES = 4 * Math.ceil(FIXED_ASSET_PHOTO_MAX_BYTES / 3) + 64 * 1024;

export interface FixedAssetInput {
  code: string;
  name: string;
  category: string;
  brand: string;
  quantity: number;
  unitPrice: number;
  /** YYYY-MM-DD */
  purchaseDate: string;
  condition: string;
  location: string;
  /**
   * Saat mengirim: data URL foto asli (JPEG/PNG/WEBP) atau '' bila tanpa foto.
   * Pada daftar dari server: alamat foto asli di server (bisa langsung dipakai
   * sebagai `src` gambar) atau '' bila tanpa foto.
   */
  photoDataUrl: string;
  notes: string;
}

export interface FixedAsset extends FixedAssetInput {
  id: string;
  /** Sidik SHA-256 byte foto asli; '' bila tanpa foto. */
  photoSha256?: string;
  photoType?: string;
  photoSize?: number;
  createdAt?: number;
  createdBy?: string;
}

export interface FixedAssetValidation {
  ok: boolean;
  value?: FixedAssetInput;
  photo?: DecodedFixedAssetPhoto | null;
  /** Kunci kolom -> alasan penolakan (bahasa operator). */
  errors: Record<string, string>;
}

export interface DecodedFixedAssetPhoto {
  type: FixedAssetPhotoType;
  bytes: Uint8Array;
}

const PHOTO_DATA_URL = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]*={0,2})$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const NOTES_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** Tanggal paling akhir yang boleh dipakai: hari ini di zona waktu mana pun. */
export function latestAllowedPurchaseDate(now: Date = new Date()): string {
  return new Date(now.getTime() + 14 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (y < 1) return false;
  const date = new Date(0);
  date.setUTCFullYear(y, m - 1, d);
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function decodeBase64(text: string): Uint8Array {
  const NodeBuffer = (globalThis as { Buffer?: { from(s: string, e: string): Uint8Array } }).Buffer;
  if (NodeBuffer) return new Uint8Array(NodeBuffer.from(text, 'base64'));
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function encodeBase64(bytes: Uint8Array): string {
  const NodeBuffer = (globalThis as {
    Buffer?: { from(b: Uint8Array): { toString(e: string): string } };
  }).Buffer;
  if (NodeBuffer) return NodeBuffer.from(bytes).toString('base64');
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** Jenis gambar dibaca dari isi berkasnya, bukan dari nama atau label yang dikirim. */
export function sniffFixedAssetPhotoType(bytes: Uint8Array): FixedAssetPhotoType | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return 'image/png';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp';
  return null;
}

/**
 * Baca data URL foto menjadi byte aslinya. Gagal bila bukan JPEG/PNG/WEBP,
 * isi berkas tidak cocok dengan jenis yang disebut, kosong, atau di atas 2 MB.
 */
export function decodeFixedAssetPhoto(dataUrl: string): { photo?: DecodedFixedAssetPhoto; error?: string } {
  const match = PHOTO_DATA_URL.exec(dataUrl);
  if (!match || match[2].length % 4 !== 0) {
    return { error: 'Foto harus berupa berkas JPG, PNG, atau WEBP.' };
  }
  if (match[2].length > 4 * Math.ceil(FIXED_ASSET_PHOTO_MAX_BYTES / 3)) {
    return { error: 'Ukuran foto maksimal 2 MB.' };
  }
  const bytes = decodeBase64(match[2]);
  if (bytes.length === 0) return { error: 'Berkas foto kosong.' };
  if (bytes.length > FIXED_ASSET_PHOTO_MAX_BYTES) return { error: 'Ukuran foto maksimal 2 MB.' };
  const sniffed = sniffFixedAssetPhotoType(bytes);
  if (!sniffed || sniffed !== match[1]) {
    return { error: 'Isi berkas foto tidak sesuai jenisnya (JPG, PNG, atau WEBP).' };
  }
  return { photo: { type: sniffed, bytes } };
}

function readText(
  raw: Record<string, unknown>,
  key: string,
  label: string,
  errors: Record<string, string>,
  options: { required: boolean; max: number; multiline?: boolean }
): string {
  const value = raw[key];
  if (value !== undefined && value !== null && typeof value !== 'string') {
    errors[key] = `${label} harus berupa teks.`;
    return '';
  }
  const text = String(value ?? '').trim();
  if (options.required && !text) errors[key] = `${label} wajib diisi.`;
  else if (text.length > options.max) errors[key] = `${label} maksimal ${options.max} karakter.`;
  else if ((options.multiline ? NOTES_CONTROL_CHARS : CONTROL_CHARS).test(text)) {
    errors[key] = `${label} memuat karakter yang tidak sah.`;
  }
  return text;
}

/**
 * Validasi isian aset. Dipakai server sebagai penentu akhir; layar boleh memakai
 * aturan yang sama untuk umpan balik cepat.
 */
export function validateFixedAssetInput(raw: unknown, now: Date = new Date()): FixedAssetValidation {
  const errors: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: { form: 'Data aset tidak terbaca.' } };
  }
  const source = raw as Record<string, unknown>;

  const code = readText(source, 'code', 'Kode / nomor seri aset', errors, { required: true, max: FIXED_ASSET_TEXT_MAX });
  const name = readText(source, 'name', 'Nama aset', errors, { required: true, max: FIXED_ASSET_TEXT_MAX });
  const brand = readText(source, 'brand', 'Merek / tipe', errors, { required: true, max: FIXED_ASSET_TEXT_MAX });
  const location = readText(source, 'location', 'Lokasi penempatan', errors, { required: true, max: FIXED_ASSET_TEXT_MAX });
  const notes = readText(source, 'notes', 'Catatan', errors, { required: false, max: FIXED_ASSET_NOTES_MAX, multiline: true });

  const category = typeof source.category === 'string' ? source.category : '';
  if (!(FIXED_ASSET_CATEGORIES as readonly string[]).includes(category)) {
    errors.category = 'Pilih kategori aset dari daftar.';
  }
  const condition = typeof source.condition === 'string' ? source.condition : '';
  if (!(FIXED_ASSET_CONDITIONS as readonly string[]).includes(condition)) {
    errors.condition = 'Pilih kondisi aset dari daftar.';
  }

  const quantity = source.quantity;
  if (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > FIXED_ASSET_QUANTITY_MAX) {
    errors.quantity = `Jumlah harus bilangan bulat 1 sampai ${FIXED_ASSET_QUANTITY_MAX.toLocaleString('id-ID')}.`;
  }

  const unitPrice = source.unitPrice;
  if (
    typeof unitPrice !== 'number' || !Number.isFinite(unitPrice) || unitPrice < 0 ||
    unitPrice > FIXED_ASSET_UNIT_PRICE_MAX ||
    Math.abs(Math.round(unitPrice * 100) - unitPrice * 100) > 1e-6
  ) {
    errors.unitPrice = 'Harga beli satuan harus angka 0 atau lebih, paling banyak dua angka di belakang koma.';
  }

  const purchaseDate = typeof source.purchaseDate === 'string' ? source.purchaseDate.trim() : '';
  if (!isCalendarDate(purchaseDate)) {
    errors.purchaseDate = 'Tanggal pembelian tidak sah.';
  } else if (purchaseDate > latestAllowedPurchaseDate(now)) {
    errors.purchaseDate = 'Tanggal pembelian tidak boleh setelah hari ini.';
  }

  let photo: DecodedFixedAssetPhoto | null = null;
  const photoDataUrl: unknown = source.photoDataUrl;
  if (photoDataUrl !== undefined && photoDataUrl !== null && typeof photoDataUrl !== 'string') {
    errors.photoDataUrl = 'Foto harus berupa berkas JPG, PNG, atau WEBP.';
  } else if (typeof photoDataUrl === 'string' && photoDataUrl) {
    const decoded = decodeFixedAssetPhoto(photoDataUrl);
    if (decoded.error) errors.photoDataUrl = decoded.error;
    else photo = decoded.photo ?? null;
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    errors,
    photo,
    value: {
      code,
      name,
      category,
      brand,
      quantity: quantity as number,
      unitPrice: unitPrice as number,
      purchaseDate,
      condition,
      location,
      photoDataUrl: typeof photoDataUrl === 'string' ? photoDataUrl : '',
      notes,
    },
  };
}

/** Ringkas alasan penolakan menjadi satu kalimat untuk notifikasi. */
export function describeFixedAssetErrors(errors: Record<string, string>): string {
  const messages = Object.values(errors);
  return messages.length ? messages.join(' ') : 'Data aset belum sesuai.';
}

/** Alamat foto asli di server; `v` berganti bila isi foto berganti. */
export function fixedAssetPhotoUrl(id: string, sha256: string): string {
  return `/api/fixed-assets/${encodeURIComponent(id)}/photo?v=${encodeURIComponent(sha256)}`;
}

const toText = (value: unknown): string => (typeof value === 'string' ? value : '');
const toNumber = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/**
 * Bentuk aplikasi dari record server (field kolom + cermin `data`). Foto tidak
 * pernah dibawa sebagai byte di sini; `photoDataUrl` menunjuk ke alamat foto asli.
 */
export function fixedAssetFromRecord(record: Record<string, unknown> | null | undefined): FixedAsset | null {
  if (!record || typeof record !== 'object') return null;
  const id = toText(record.id);
  if (!id) return null;
  const photoSha256 = toText(record.photoSha256);
  const hasPhoto = Boolean(photoSha256);
  return {
    id,
    code: toText(record.code),
    name: toText(record.name),
    category: toText(record.category),
    brand: toText(record.brand),
    quantity: toNumber(record.quantity),
    unitPrice: toNumber(record.unitPrice),
    purchaseDate: toText(record.purchaseDate),
    condition: toText(record.condition),
    location: toText(record.location),
    notes: toText(record.notes),
    photoDataUrl: hasPhoto ? fixedAssetPhotoUrl(id, photoSha256) : '',
    photoSha256: hasPhoto ? photoSha256 : '',
    photoType: hasPhoto ? toText(record.photoType) : '',
    photoSize: hasPhoto ? toNumber(record.photoSize) : 0,
    createdAt: toNumber(record.createdAt),
    createdBy: toText(record.createdBy),
  };
}

/** Urutan tampil: pembelian terbaru dulu, lalu yang terakhir dicatat. */
export function sortFixedAssets(list: FixedAsset[]): FixedAsset[] {
  return [...list].sort(
    (a, b) => b.purchaseDate.localeCompare(a.purchaseDate) || (b.createdAt || 0) - (a.createdAt || 0)
  );
}

export function fixedAssetPurchaseReport(assets: FixedAsset[], from: string, to: string) {
  const invalidDates = assets.filter((asset) => !isCalendarDate(asset.purchaseDate)).length;
  const items = sortFixedAssets(assets.filter((asset) =>
    isCalendarDate(asset.purchaseDate) &&
    (!from || asset.purchaseDate >= from) &&
    (!to || asset.purchaseDate <= to)
  ));
  const daily = new Map<string, number>();
  for (const asset of items) {
    const cents = Math.round(asset.unitPrice * 100) * asset.quantity;
    daily.set(asset.purchaseDate, (daily.get(asset.purchaseDate) ?? 0) + cents);
  }
  let totalCents = 0;
  const points = [...daily.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, cents]) => {
    totalCents += cents;
    return { date, value: totalCents / 100 };
  });
  if (points.length && from && from < points[0].date) points.unshift({ date: from, value: 0 });
  if (points.length && to && to > points[points.length - 1].date) {
    points.push({ date: to, value: totalCents / 100 });
  }
  return { items, points, total: totalCents / 100, invalidDates };
}
