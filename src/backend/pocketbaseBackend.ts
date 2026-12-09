/**
 * BEJO Digital Print
 * Backend PocketBase (menggantikan Firebase/Firestore sepenuhnya).
 *
 * API modul ini SAMA PERSA dengan modul `firebase` sebelumnya, sehingga
 * seluruh komponen aplikasi tidak perlu diubah call-site-nya.
 *
 * - Data disimpan di PocketBase (SQLite) yang di-host di VPS sendiri
 * - Real-time sync memakai PocketBase Realtime (WebSocket)
 * - Autentikasi memakai collections `users` (email + password)
 * - Fallback: bila PocketBase tidak terjangkau, aplikasi otomatis
 *   operates dalam "Mode Lokal" (localStorage) seperti sebelumnya.
 *
 * Coded by Langgo Bramandityo.
 */
import { getPB, subscribeRealtime } from '../lib/pocketbase';
import type { RecordModel, RecordService } from 'pocketbase';
import { ClientResponseError } from 'pocketbase';
import {
  Product,
  Customer,
  CustomerCategory,
  Shift,
  Transaction,
  ProductCategoryItem,
  CashierUser,
  AppUser,
  StockTransaction,
  AssetAdjustment,
  Supplier,
  Agent,
  UserActivityLog,
  StoreProfile,
  CustomRole,
  AgentNotification,
  SpkOrder,
  MachineItem,
  SharedLanFolderConfig,
  AiInternalChatMessage,
  UserMentionNotification,
  PrivateChatMessage,
  PrintingRejectRecord,
  Invoice,
  InvoiceStoreIdentity,
  LandingPageConfig
} from '../types';
import {
  TaxAnnualReturn1770,
  TaxpayerProfile,
  MonthlyBillingsByYear,
  TaxYearsConfig
} from '../types/tax';
import type { ReconciliationRun } from '../types/reconciliation';
import type { EntityRegistry } from '../utils/entityRegistry';
import type { AccountChart } from '../utils/accountChart';
import type { FinancialSettings } from '../utils/financialStorage';
import type { OpenAccountCustomerConfig } from '../utils/openAccountStorage';
import type { BejoAiSettings } from '../utils/storage';
import { normalizeJournalEntries, type JournalEntry } from '../utils/ledgerMath';
import {
  StoreInfo,
  DEFAULT_STORE_INFO,
  DEFAULT_PRODUCT_CATEGORIES,
  DEFAULT_MASTER_STORE_PROFILE,
  DEFAULT_STORE_PROFILES,
  DEFAULT_MACHINES,
  DEFAULT_SPK_ORDERS
} from '../utils/storage';
import { sanitizeForDb } from '../utils/dbSanitize';
import { isDummyInvoice, filterOutDummyInvoices } from '../utils/invoiceStorage';
import { fixedAssetFromRecord, sortFixedAssets, type FixedAsset } from '../utils/fixedAssets';
import { restoreFixedAssetToServer } from '../utils/fixedAssetClient';
import {
  DATA_MIRROR_FIELD,
  LEGACY_ID_FIELD,
  PB_ID_PATTERN,
  resolveAppId,
  toStoredDocId
} from '../utils/appRecordId';
import { parseReceiptId } from '../utils/formatters';
import { readPendingWrites, persistPendingWrites, planPendingWrite, projectPendingCollection, projectPendingRecord, type PendingWrite } from '../utils/pendingWrites';
import { createRealtimeRefresh } from '../utils/realtimeRefresh';
import { CloudWriteFailure, observeCloudWrite } from '../utils/writeOutcome';
import { saleSignature, receiptKeyOf } from '../utils/salesReceiptReconciliation';
import {
  INITIAL_CATEGORIES,
  INITIAL_CUSTOMERS,
  INITIAL_PRODUCTS,
  INITIAL_SHIFT,
  INITIAL_TRANSACTIONS,
  INITIAL_CASHIERS,
  INITIAL_SUPPLIERS,
  INITIAL_AGENTS
} from '../data/initialData';

/* -------------------------------------------------------------------------- */
/*  Koleksi PocketBase                                                        */
/* -------------------------------------------------------------------------- */
export const PB_COLLECTIONS = {
  products: 'products',
  product_categories: 'product_categories',
  customers: 'customers',
  customer_categories: 'customer_categories',
  transactions: 'transactions',
  stock_transactions: 'stock_transactions',
  asset_adjustments: 'asset_adjustments',
  reconciliation_runs: 'reconciliation_runs',
  ledger_entries: 'ledger_entries',
  shifts: 'shifts',
  cashiers: 'cashiers',
  users: 'users',
  agents: 'agents',
  suppliers: 'suppliers',
  settings: 'settings',
  store_profiles: 'store_profiles',
  custom_roles: 'custom_roles',
  agent_notifications: 'agent_notifications',
  activity_logs: 'activity_logs',
  spk_orders: 'spk_orders',
  machines: 'machines',
  ai_chat_messages: 'ai_chat_messages',
  user_mentions: 'user_mentions',
  private_chat_messages: 'private_chat_messages',
  printing_rejects: 'printing_rejects',
  invoices: 'invoices',
  invoice_settings: 'invoice_settings',
  taxpayer_profile: 'taxpayer_profile',
  tax_annual_returns: 'tax_annual_returns',
  tax_monthly_billings: 'tax_monthly_billings',
} as const;

/* -------------------------------------------------------------------------- */
/*  Status global                                                             */
/* -------------------------------------------------------------------------- */
let isCloudUnavailable = false;
let hasReportedUnavailable = false;

export function isPocketBaseUnavailable(): boolean {
  return isCloudUnavailable;
}

/** Alias lama (kompatibilitas) */
export const isFirestoreQuotaExceeded = isPocketBaseUnavailable;

/* -------------------------------------------------------------------------- */
/*  Autentikasi PocketBase                                                    */
/* -------------------------------------------------------------------------- */
/**
 * Kredensial akun sinkronisasi TIDAK lagi ditanam di bundle browser.
 * Browser meminta token lewat POST /api/pocketbase/session; server yang menyimpan
 * PB_SYNC_EMAIL / PB_SYNC_PASSWORD. Bila server/PocketBase tidak terjangkau,
 * aplikasi otomatis masuk ke Mode Lokal.
 */
export let authReady: Promise<void> = Promise.resolve();

/**
 * true hanya setelah server mengonfirmasi cookie sesi dashboard. Pengunjung
 * landing publik tidak boleh memakai token akun sinkronisasi sama sekali.
 */
export let hasDashboardSession = false;

async function fetchDashboardSession(): Promise<boolean> {
  const response = await fetch('/api/auth/me', {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.success) {
    throw new Error(
      data?.error || `Gagal memeriksa sesi dashboard (HTTP ${response.status}).`
    );
  }
  return Boolean(data.authenticated);
}

async function performAuth(): Promise<void> {
  const pb = getPB();
  try {
    const authenticated = await fetchDashboardSession();
    if (!authenticated) {
      hasDashboardSession = false;
      isCloudUnavailable = false;
      authAttemptSettled = true;
      // Token lama (mis. dari sesi sebelumnya) tidak boleh dipakai lagi.
      pb.authStore.clear();
      console.log('[PocketBase] Belum login dashboard: sinkronisasi cloud ditunda.');
      emitSyncStatus();
      return;
    }

    hasDashboardSession = true;

    if (pb.authStore.isValid) {
      try {
        await pb.collection('users').authRefresh();
      } catch {
        pb.authStore.clear();
      }
    }
    if (!pb.authStore.isValid) {
      const response = await fetch('/api/pocketbase/session', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.token || !data?.record) {
        throw new Error(data?.error || `Sesi PocketBase gagal dibuat (HTTP ${response.status}).`);
      }
      pb.authStore.save(data.token, data.record);
    }
    isCloudUnavailable = false;
    hasReportedUnavailable = false;
    authAttemptSettled = true;
    console.log('[PocketBase] Terhubung & terautentikasi.');
    // Kanal realtime dibuat setelah sesi ada; bangunkan yang masih tertidur.
    reviveAllChannels();
    void flushOutbox();
    void seedDatabaseIfEmpty().catch((error: unknown) =>
      console.error('[PocketBase] Data awal belum disiapkan:', error));
    emitSyncStatus();
  } catch (err) {
    isCloudUnavailable = true;
    hasDashboardSession = false;
    authAttemptSettled = true;
    console.warn(
      '[PocketBase] Gagal terhubung. Aplikasi berjalan dalam MODE LOKAL. Detail:',
      err
    );
    emitSyncStatus();
    // Coba ulang otomatis setelah 15 detik agar pemulihan jaringan tidak perlu refresh halaman.
    setTimeout(() => {
      authReady = performAuth().catch(() => {});
    }, 15000);
    throw err;
  }
}

/** Dipanggil setelah login agar token PocketBase dibuat untuk sesi baru. */
export async function refreshPocketBaseAuth(): Promise<boolean> {
  const pb = getPB();
  pb.authStore.clear();
  realtimeConnected = false;
  try {
    await performAuth();
  } catch {
    return false;
  }
  return hasDashboardSession;
}

/* -------------------------------------------------------------------------- */
/*  Penyelamatan sesi: token PocketBase bisa kedaluwarsa di tengah sesi panjang */
/* -------------------------------------------------------------------------- */
const REAUTH_MIN_INTERVAL_MS = 30000;

let lastReauthAt = 0;
let reauthInFlight: Promise<boolean> | null = null;

/**
 * Penolakan karena sesi (bukan karena isian data). Bedanya penting: yang pertama
 * masih bisa diselamatkan dengan token baru, yang kedua tidak akan pernah diterima
 * server jadi tidak layak diantre.
 */
function isSessionRejected(err: any): boolean {
  const status = Number(err?.status || 0);
  if (status === 401 || status === 403) return true;
  const msg = String(err?.message || err || '').toLowerCase();
  return msg.includes('expired') || msg.includes('invalid token') || msg.includes('missing auth token');
}

/**
 * Minta token PocketBase baru tanpa menunggu halaman di-refresh. Sekali jalan per
 * 30 detik supaya puluhan kanal yang gagal bersamaan tidak membanjiri server.
 * Bila berhasil, performAuth sudah menghidupkan kembali seluruh kanal realtime dan
 * mengirim antrean tulis.
 */
function ensureCloudSession(): Promise<boolean> {
  if (reauthInFlight) return reauthInFlight;
  if (Date.now() - lastReauthAt < REAUTH_MIN_INTERVAL_MS) return Promise.resolve(false);
  lastReauthAt = Date.now();
  reauthInFlight = refreshPocketBaseAuth().finally(() => {
    reauthInFlight = null;
  });
  return reauthInFlight;
}

// Bootstrapping ditunda ke microtask berikutnya: performAuth menyentuh status
// dan outbox yang baru diisi setelah blok deklarasi di bawah.
authReady = Promise.resolve()
  .then(() => performAuth())
  .catch(() => {});

export function resetCloudAvailability(): void {
  isCloudUnavailable = false;
  emitSyncStatus();
}

/* -------------------------------------------------------------------------- */
/*  Error handling                                                            */
/* -------------------------------------------------------------------------- */
export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface BackendErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    isAnonymous?: boolean | null;
  };
}

function isNetworkError(err: any): boolean {
  if (err instanceof CloudWriteFailure) return isNetworkError(err.cause);
  if (err instanceof ClientResponseError && err.status === 0 && !err.isAbort) return true;
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network error') ||
    msg.includes('econnrefused') ||
    msg.includes('load failed') ||
    msg.includes('timeout') ||
    msg.includes('fetch failed')
  );
}

export function handleBackendError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): BackendErrorInfo {
  const errMessage = error instanceof Error ? error.message : String(error);
  const pb = getPB();

  if (isNetworkError(error)) {
    isCloudUnavailable = true;
    if (!hasReportedUnavailable) {
      hasReportedUnavailable = true;
      console.warn('[PocketBase] Server tidak terjangkau. Mode Lokal diaktifkan.');
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('app:backend-error', {
            detail: {
              source: 'POCKETBASE',
              title: 'Server Terputus (Mode Lokal Aktif)',
              message:
                'Server belum dapat dihubungi. Periksa pemberitahuan simpan untuk mengetahui apakah perubahan masuk antrean.',
              code: 'ERR_POCKETBASE_UNAVAILABLE',
            },
          })
        );
      }
    }
    return {
      error: 'Server tidak terjangkau. Operating in local storage mode.',
      authInfo: { userId: null },
      operationType,
      path,
    };
  }

  const errInfo: BackendErrorInfo = {
    error: errMessage,
    authInfo: {
      userId: pb.authStore.model?.id ?? null,
      email: pb.authStore.model?.email ?? null,
      isAnonymous: pb.authStore.model?.email?.includes('sync@') ?? false,
    },
    operationType,
    path,
  };
  console.error('PocketBase Error: ', JSON.stringify(errInfo));

  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('app:backend-error', {
        detail: {
          source: 'POCKETBASE',
          title: `Gagal memproses data di server (${path || 'data'})`,
          message: errMessage,
          code: `ERR_POCKETBASE_${operationType.toUpperCase()}`,
        },
      })
    );
  }

  return errInfo;
}

/** Alias lama (kompatibilitas) */
export const handleFirestoreError = handleBackendError;

/* -------------------------------------------------------------------------- */
/*  Outbox: tulis yang gagal karena jaringan tetap diantre dan diulang        */
/* -------------------------------------------------------------------------- */
/** Kunci yang sama dipakai Modal Database Lokal untuk menampilkan antrean. */
const OUTBOX_STORAGE_KEY = 'bejo_pos_outbox_queue_v1';
const MAX_OUTBOX_ENTRIES = 500;

type OutboxEntry = PendingWrite;

let outboxCount = 0;

function readOutbox(): OutboxEntry[] {
  const entries = readPendingWrites(localStorage, OUTBOX_STORAGE_KEY);
  outboxCount = entries.length;
  return entries;
}

async function updateOutbox(change: (entries: OutboxEntry[]) => OutboxEntry[]): Promise<boolean> {
  const update = () => writeOutbox(change(readOutbox()));
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request('bejo-pos-outbox', update);
  }
  return update();
}

/**
 * Antrean lama tidak pernah dipangkas untuk memberi tempat bagi perubahan baru.
 */
function writeOutbox(entries: OutboxEntry[]): boolean {
  try {
    persistPendingWrites(localStorage, OUTBOX_STORAGE_KEY, entries);
  } catch (error) {
    console.error('[PocketBase] Antrean tidak diubah; penyimpanan perangkat gagal:', error);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('app:quota-exceeded', { detail: { isQuotaExceeded: true } }));
    }
    return false;
  }
  outboxCount = entries.length;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('bejo_outbox_queue_updated'));
    emitSyncStatus();
  }
  return true;
}

/** Simpan tulis yang gagal; pembaruan terbaru untuk kunci yang sama menimpa yang lama. */
async function enqueueOutbox(entry: Omit<OutboxEntry, 'id' | 'timestamp'>): Promise<boolean> {
  const saved = await updateOutbox((entries) => planPendingWrite(entries, {
      ...entry,
      id: `mut_${Date.now()}_${crypto.randomUUID()}`,
      timestamp: Date.now(),
    }, MAX_OUTBOX_ENTRIES));
  if (!saved) {
    throw new Error('Penyimpanan perangkat ini penuh. Antrean lama tetap disimpan; perubahan baru belum masuk antrean.');
  }
  return true;
}

let outboxFlushInFlight: Promise<number> | null = null;

async function sendOutboxEntry(entry: OutboxEntry): Promise<void> {
  if (entry.action === 'DELETE') {
    await executeRemoveRecord(entry.collection, entry.docId);
  } else if (entry.collection === 'transactions' && entry.action === 'CREATE') {
    const data = entry.data;
    if (!data || typeof data.id !== 'string' || !Array.isArray(data.items) ||
        typeof data.total !== 'number' || typeof data.timestamp !== 'number') {
      throw new Error('Data penjualan dalam antrean tidak lengkap; periksa cadangan data.');
    }
    // upsertNewSale hanya membutuhkan nomor struk dan isi pembanding yang sudah diverifikasi.
    await upsertNewSale({ ...data, id: data.id, items: data.items, total: data.total, timestamp: data.timestamp });
  } else {
    await executeUpsert(entry.collection, entry.docId, entry.data || {});
  }
}

/** Kirim satu entri; sesi kedaluwarsa diselamatkan lebih dulu dengan token baru. */
async function attemptOutboxEntry(entry: OutboxEntry): Promise<{ ok: boolean; err?: any }> {
  for (let round = 0; round < 2; round += 1) {
    try {
      await sendOutboxEntry(entry);
      return { ok: true };
    } catch (err: any) {
      if (round === 0 && isSessionRejected(err) && (await ensureCloudSession())) continue;
      return { ok: false, err };
    }
  }
  return { ok: false };
}

/**
 * Kirim ulang seluruh antrean tulis secara berurutan.
 * Berhenti saat jaringan masih putus atau sesi belum bisa diperbarui.
 * Penolakan isian tetap disimpan beserta alasannya dan dilewati saat kirim ulang.
 */
async function flushOutbox(): Promise<number> {
  if (outboxFlushInFlight) return outboxFlushInFlight;

  outboxFlushInFlight = (async () => {
    let flushed = 0;
    const dropEntry = (entry: OutboxEntry) =>
      updateOutbox((entries) => entries.filter((e) => e.id !== entry.id));

    for (const entry of readOutbox()) {
      if (isCloudUnavailable || !hasDashboardSession) break;
      if (entry.rejectedReason) continue;
      const result = await attemptOutboxEntry(entry);
      if (result.ok) {
        if (!await dropEntry(entry)) break;
        if (typeof window !== 'undefined' && !readOutbox().some((pending) =>
          pending.collection === entry.collection && pending.docId === entry.docId
        )) window.dispatchEvent(new CustomEvent('app:write-result', {
          detail: { path: `${entry.collection}/${entry.docId}`, serverSaved: true, queuedForRetry: false },
        }));
        flushed += 1;
        continue;
      }
      if (isRetryableWriteError(result.err)) break;
      const reason = result.err instanceof Error ? result.err.message : String(result.err);
      console.error(`[PocketBase] Antrean ditolak; data dipertahankan:`, result.err);
      const saved = await updateOutbox((entries) => entries.map((item) =>
        item.id === entry.id ? { ...item, rejectedReason: reason } : item));
      publishWriteWarning(new CloudWriteFailure(result.err), `${entry.collection}/${entry.docId}`);
      if (!saved) break;
    }
    if (flushed > 0) console.log(`[PocketBase] ${flushed} tulis tertunda berhasil dikirim.`);
    return flushed;
  })().catch((error: unknown) => {
    console.error('[PocketBase] Pengiriman antrean berhenti; data dipertahankan:', error);
    publishWriteWarning(new CloudWriteFailure(error), 'antrean');
    return 0;
  }).finally(() => {
    outboxFlushInFlight = null;
  });

  return outboxFlushInFlight;
}

/** Kirim ulang antrean tulis manual (dipakai panel diagnostik). */
export async function flushPendingWrites(): Promise<number> {
  try {
    await testPocketBaseConnection();
  } catch {
    /* status sudah dipulihkan bila berhasil */
  }
  return flushOutbox();
}

/* -------------------------------------------------------------------------- */
/*  Pengawas koneksi realtime + status sinkronisasi                           */
/* -------------------------------------------------------------------------- */
export type SyncState = 'connecting' | 'connected' | 'reconnecting' | 'local-only';

export interface SyncStatus {
  state: SyncState;
  realtimeConnected: boolean;
  channels: number;
  lastSyncAt: number;
  pendingWrites: number;
}

interface RealtimeChannel {
  readonly confirmed: boolean;
  attempt: () => void;
  revive: () => void;
  refetch: () => void;
  dispose: () => void;
}

const REALTIME_WATCHDOG_MS = 15000;
const REALTIME_REVIVE_AFTER_MS = 30000;

const realtimeChannels = new Set<RealtimeChannel>();
const syncListeners = new Set<(status: SyncStatus) => void>();

let realtimeConnected = false;
let realtimeWatchdogCleanup: (() => void) | null = null;
let realtimeDownSince = 0;
let realtimeWatchdogTimer: ReturnType<typeof setInterval> | null = null;
let authAttemptSettled = false;
let lastSyncAt = 0;

function deriveSyncState(): SyncState {
  if (!authAttemptSettled) return 'connecting';
  if (!hasDashboardSession || isCloudUnavailable) return 'local-only';
  return realtimeConnected ? 'connected' : 'reconnecting';
}

export function getSyncStatus(): SyncStatus {
  return {
    state: deriveSyncState(),
    realtimeConnected,
    channels: realtimeChannels.size,
    lastSyncAt,
    pendingWrites: outboxCount,
  };
}

/** Pantau status sinkronisasi; balik fungsi untuk berhenti mendengar. */
export function onSyncStatusChange(listener: (status: SyncStatus) => void): () => void {
  syncListeners.add(listener);
  listener(getSyncStatus());
  return () => syncListeners.delete(listener);
}

function emitSyncStatus(): void {
  const status = getSyncStatus();
  syncListeners.forEach((listener) => {
    try {
      listener(status);
    } catch (err) {
      console.error('[PocketBase] Pendengar status sinkronisasi error:', err);
    }
  });
}

function markSyncActivity(): void {
  lastSyncAt = Date.now();
}

/** Bangun ulang kanal yang mati (SDK PocketBase berhenti mencoba setelah 10x). */
function reviveAllChannels(): void {
  realtimeChannels.forEach((channel) => channel.revive());
}

/** Ambil snapshot terbaru semua kanal (event yang terlewat saat putus). */
function refetchAllChannels(): void {
  realtimeChannels.forEach((channel) => channel.refetch());
}

function updateRealtimeConnection(): boolean {
  const connected = hasDashboardSession && !isCloudUnavailable && getPB().realtime.isConnected &&
    realtimeChannels.size > 0 && Array.from(realtimeChannels).every((channel) => channel.confirmed);
  if (connected !== realtimeConnected) {
    realtimeConnected = connected;
    if (connected) {
      markSyncActivity();
      refetchAllChannels();
      void flushOutbox();
    }
    emitSyncStatus();
  }
  return connected;
}

function tickRealtimeWatchdog(): void {
  if (typeof window === 'undefined') return;
  const nowConnected = updateRealtimeConnection();

  if (hasDashboardSession && realtimeChannels.size > 0 && !nowConnected) {
    if (!realtimeDownSince) {
      realtimeDownSince = Date.now();
    } else if (Date.now() - realtimeDownSince >= REALTIME_REVIVE_AFTER_MS) {
      realtimeDownSince = Date.now();
      reviveAllChannels();
    }

  } else {
    realtimeDownSince = 0;
  }

  if (isCloudUnavailable) {
    void testPocketBaseConnection().then((healthy) => {
      if (!healthy) return;
      isCloudUnavailable = false;
      hasReportedUnavailable = false;
      void flushOutbox();
      emitSyncStatus();
    });
  }

  // Token yang kedaluwarsa di tengah sesi panjang membuat kanal masih terpasang
  // tapi tidak pernah lagi menerima perubahan dari perangkat lain.
  if (hasDashboardSession && realtimeChannels.size > 0 && !getPB().authStore.isValid) {
    void ensureCloudSession();
  }

  emitSyncStatus();
}

function ensureRealtimeWatchdog(): void {
  if (realtimeWatchdogTimer || typeof window === 'undefined') return;
  realtimeWatchdogTimer = setInterval(tickRealtimeWatchdog, REALTIME_WATCHDOG_MS);

  const revive = () => {
    realtimeDownSince = 0;
    reviveAllChannels();
    void flushPendingWrites();
  };

  window.addEventListener('online', revive);
  const onVisible = () => {
    if (document.visibilityState !== 'visible') return;
    // Tab yang lama di background kehilangan SSE; bangun ulang lalu tarik snapshot.
    const pb = getPB();
    if (!pb.realtime.isConnected) {
      revive();
    } else {
      refetchAllChannels();
    }
  };
  document.addEventListener('visibilitychange', onVisible);
  realtimeWatchdogCleanup = () => {
    window.removeEventListener('online', revive);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

function stopRealtimeWatchdogIfIdle(): void {
  if (realtimeChannels.size === 0 && realtimeWatchdogTimer) {
    clearInterval(realtimeWatchdogTimer);
    realtimeWatchdogTimer = null;
    realtimeWatchdogCleanup?.();
    realtimeWatchdogCleanup = null;
  }
}

/* -------------------------------------------------------------------------- */
/*  Sanitizer                                                                 */
/* -------------------------------------------------------------------------- */
/**
 * Aturan ukuran ada di `src/utils/dbSanitize.ts` supaya bisa diuji tanpa koneksi
 * server: lampiran base64 biasa dibuang, tetapi `logoUrl` punya batas sendiri agar
 * logo toko sampai ke perangkat lain.
 */

/** Alias lama (kompatibilitas) */
export const sanitizeForFirestore = sanitizeForDb;

/* -------------------------------------------------------------------------- */
/*  Helper CRUD                                                               */
/* -------------------------------------------------------------------------- */
function pbService(collection: string): RecordService {
  return getPB().collection(collection);
}

/** Hapus field internal PocketBase sebelum disimpan/dibaca ulang. */
function stripPbFields(data: Record<string, any>): Record<string, any> {
  const {
    collectionId,
    collectionName,
    expand,
    tokenKey,
    ...rest
  } = data || {};
  return rest;
}

/**
 * PocketBase memakai primary key sendiri (pola [a-z0-9]{15}).
 * Aplikasi memakai id logis sendiri (mis. "A3-03", "admin", "store_info").
 * Supaya id aplikasi tetap utuh, id asli disimpan pada field `legacyId`
 * dan dikembalikan kembali ke aplikasi sebagai `id`.
 * Aturannya ada di src/utils/appRecordId.ts (satu tempat, ikut diuji penjaga).
 */

/**
 * Koleksi users merupakan auth collection PocketBase (email + password) dan
 * hanya boleh ditulis superuser, jadi browser tidak pernah menulisnya langsung:
 * permintaan akun dikirim ke server (server/userAdmin.ts) yang mengerjakan
 * dengan token admin dan memproyeksikan hasilnya ke `app_users`.
 */
const USERS_COLLECTION = 'users';

/** Direktori staf yang dibaca + dipantau realtime oleh browser. Tanpa rahasia. */
const USERS_READ_COLLECTION = 'app_users';

/**
 * Setiap record menyimpan salinan UTUH objek aplikasi pada field JSON `data`.
 * Tujuannya: field yang belum ada di skema PocketBase (atau field baru di
 * aplikasi) tetap tersimpan utuh — tidak ada data yang hilang.
 * Field kolom yang ada di skema tetap dipakai agar tabel/filter di Admin UI
 * tetap rapi.
 */

/** Gabungkan field datar + salinan `data` menjadi objek aplikasi. */
function withAppId<T>(record: any): T {
  if (!record) return record as T;
  const mirror =
    record[DATA_MIRROR_FIELD] && typeof record[DATA_MIRROR_FIELD] === 'object'
      ? record[DATA_MIRROR_FIELD]
      : null;
  const out: any = mirror ? { ...record, ...mirror } : { ...record };
  delete out[DATA_MIRROR_FIELD];
  delete out.collectionId;
  delete out.collectionName;
  delete out.expand;
  // Nomor struk memakai "/" (mis. BS2026/11/0001) dan dikirim ke server sebagai
  // "_" supaya aman sebagai kunci. Cermin `data` tetap membawa bentuk aslinya,
  // jadi bentuk itulah yang harus kembali ke aplikasi — tanpa ini penomoran ulang
  // tidak lagi mengenali transaksi bulan ini dan tulis berikutnya menimpa record lama.
  out.id = resolveAppId(record) || out.id;
  if (out.appPassword) {
    out.password = out.appPassword;
  }
  return out as T;
}

/**
 * Cari record berdasarkan id logis aplikasi. Gangguan jaringan/sesi dilempar
 * (bukan dikembalikan sebagai null): pemanggil tidak boleh mengira "lookup
 * gagal" sebagai "record tidak ada" lalu membuat record kembar — mekanisme
 * duplikat struk lama. Daftar kosong tetap berarti memang tidak ada.
 */
async function findByAppId(collection: string, appId: string): Promise<any | null> {
  const list = await pbService(collection).getList(1, 1, {
    filter: `${LEGACY_ID_FIELD} = "${appId.replace(/"/g, '')}"`,
  });
  return list.items[0] || null;
}

/**
 * Serialisasi penulisan per record (collection + id logis).
 *
 * Tanpa ini, dua pemanggilan `saveXCloud()` bersamaan untuk id yang sama
 * sama-sama tidak menemukan record lalu sama-sama membuat record baru —
 * inilah penyebab ratusan duplikat pelanggan/agen di database.
 */
const writeQueues = new Map<string, Promise<void>>();

/**
 * Panggil endpoint manajemen akun di server. Gagal jaringan menghasilkan error
 * dengan pesan "Failed to fetch" sehingga outbox dapat mengenalinya dan mengulang.
 */
async function accountApiRequest(
  path: string,
  options: { method: string; body?: any }
): Promise<void> {
  const response = await fetch(path, {
    method: options.method,
    credentials: 'same-origin',
    headers: options.body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  if (response.ok) return;

  const data = await response.json().catch(() => null);
  // Pesan PocketBase sering generik ("Failed to create record."); detail per
  // field dari server dilampirkan supaya penyebabnya terbaca tanpa gali log.
  const details =
    data?.details && typeof data.details === 'object'
      ? Object.entries(data.details as Record<string, string>)
          .map(([field, message]) => `${field}: ${message}`)
          .join('; ')
      : '';
  const message = String(data?.error || `Gagal menyimpan akun (HTTP ${response.status}).`);
  const err: any = new Error(details ? `${message} (${details})` : message);
  err.status = response.status;
  err.code = data?.code;
  throw err;
}

/**
 * Jalankan tulis cloud: bila gagal karena jaringan atau karena sesi browser
 * kedaluwarsa, simpan di outbox agar dikirim ulang saat koneksi/sesi kembali;
 * entri lama untuk target yang sama dibuang karena tulis ini sudah membawa
 * kondisi terbaru. Penolakan 4xx lainnya (payload memang tidak akan pernah
 * diterima) tetap dilaporkan tanpa menghapus data antrean.
 */
function isRetryableWriteError(err: any): boolean {
  if (isNetworkError(err)) return true;
  if (isSessionRejected(err)) return true;
  const status = Number(err?.status || 0);
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

async function guardNetworkWrite(
  collection: string,
  docId: string,
  action: OutboxEntry['action'],
  data: any,
  run: () => Promise<void>
): Promise<void> {
  const pendingIds = readOutbox().filter((entry) => entry.collection === collection && entry.docId === docId).map((entry) => entry.id);
  let caught: any = null;
  try {
    await run();
    await dropOutboxTarget(pendingIds);
    return;
  } catch (err) {
    caught = err;
  }
  // Sesi yang kedaluwarsa di tengah shift pernah membuat satu perubahan hilang
  // diam-diam dari server. Coba sekali lagi dengan token baru sebelum mengantre.
  if (isSessionRejected(caught) && (await ensureCloudSession())) {
    try {
      await run();
      await dropOutboxTarget(pendingIds);
      return;
    } catch (err) {
      caught = err;
    }
  }
  if (isRetryableWriteError(caught)) {
    try {
      await enqueueOutbox({ collection, docId, action, data });
    } catch (error) {
      throw new CloudWriteFailure(error);
    }
    throw new CloudWriteFailure(caught, true);
  }
  throw caught;
}

async function dropOutboxTarget(ids: string[]): Promise<void> {
  if (!ids.length) return;
  if (!await updateOutbox((entries) => entries.filter((entry) => !ids.includes(entry.id)))) {
    console.error('[PocketBase] Tulis terkirim, tetapi tanda antrean belum dapat dibersihkan.');
  }
}

async function upsertRecord(
  collection: string,
  id: string,
  data: Record<string, any>
): Promise<void> {
  const key = `${collection}:${id}`;
  const previous = writeQueues.get(key) || Promise.resolve();
  const task = previous
    .catch(() => {})
    .then(() =>
      guardNetworkWrite(collection, id, 'UPDATE', data, () =>
        executeUpsert(collection, id, data)
      )
    );
  writeQueues.set(key, task);
  try {
    await task;
  } finally {
    if (writeQueues.get(key) === task) writeQueues.delete(key);
  }
}

async function executeUpsert(
  collection: string,
  id: string,
  data: Record<string, any>
): Promise<void> {
  // Akun staf tidak boleh ditulis browser ke koleksi auth (butuh superuser),
  // jadi serahkan ke server yang memproyeksikannya ke `app_users`.
  if (collection === USERS_COLLECTION) {
    await accountApiRequest('/api/users', { method: 'POST', body: data });
    return;
  }

  const service = pbService(collection);
  const payload = stripPbFields(sanitizeForDb(data));
  // Salinan utuh objek aplikasi (field yang tidak ada di skema tetap tersimpan)
  const mirror: Record<string, any> = { ...payload };
  delete payload.id;
  payload[LEGACY_ID_FIELD] = id;
  payload[DATA_MIRROR_FIELD] = mirror;
  delete payload.password;

  // 1) Coba update langsung memakai id (hanya bila id cocok pola primary key PocketBase)
  if (PB_ID_PATTERN.test(id)) {
    try {
      await service.update(id, payload);
      return;
    } catch (err: any) {
      if (err?.status !== 404) throw err;
    }
  }

  // 2) Cari berdasarkan legacyId
  const existing = await findByAppId(collection, id);
  if (existing) {
    await service.update(existing.id, payload);
    return;
  }

  // 3) Buat record baru (PocketBase membuat primary key sendiri)
  try {
    await service.create(payload);
  } catch (err: any) {
    // Race condition antar tab/proses: record dengan legacyId yang sama sudah dibuat.
    const raced = await findByAppId(collection, id);
    if (raced) {
      await service.update(raced.id, payload);
      return;
    }
    throw err;
  }
}

async function removeRecord(collection: string, id: string): Promise<void> {
  await guardNetworkWrite(collection, id, 'DELETE', undefined, () =>
    executeRemoveRecord(collection, id)
  );
}

async function executeRemoveRecord(collection: string, id: string): Promise<void> {
  if (collection === USERS_COLLECTION) {
    await accountApiRequest(`/api/users/${encodeURIComponent(id)}`, { method: 'DELETE' });
    return;
  }
  const service = pbService(collection);
  if (PB_ID_PATTERN.test(id)) {
    try {
      await service.delete(id);
      return;
    } catch (err: any) {
      if (err?.status !== 404) throw err;
    }
  }
  const existing = await findByAppId(collection, id);
  if (existing) {
    await service.delete(existing.id);
  }
}

async function fetchAllRecords(
  collection: string,
  options?: { filter?: string; sort?: string; perPage?: number; expand?: string }
): Promise<any[]> {
  const service = pbService(collection);
  // getFullList mengambil SEMUA halaman. Sebelumnya getList dibatasi 500 record,
  // sehingga data ke-501 dst. tidak pernah sampai ke aplikasi.
  const items = await service.getFullList({
    filter: options?.filter,
    sort: options?.sort,
    expand: options?.expand,
    batch: options?.perPage || 500,
  } as any);
  return items.map((item) => withAppId(stripPbFields(item as any)));
}

async function fetchOneRecord(
  collection: string,
  id: string,
  expand?: string
): Promise<any | null> {
  // Cari lewat legacyId terlebih dahulu (menghindari 404 pada id yang tidak valid)
  const byLegacy = await findByAppId(collection, id);
  if (byLegacy) return withAppId(stripPbFields(byLegacy));

  // Hanya probing getOne bila id resemble primary key PocketBase ([a-z0-9]{15})
  if (!PB_ID_PATTERN.test(id)) return null;

  try {
    const record = await pbService(collection).getOne(id, { expand });
    return withAppId(stripPbFields(record as any));
  } catch (err: any) {
    if (err?.status !== 404) throw err;
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/*  Write / subscribe helpers                                                 */
/* -------------------------------------------------------------------------- */
export async function safeCloudWrite(
  operation: () => Promise<void>,
  opType: OperationType,
  path: string
): Promise<void> {
  return observeCloudWrite(async () => {
    await authReady;
    await operation();
    isCloudUnavailable = false;
  }, (outcome, failure) => {
    if (outcome.serverSaved) {
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('app:write-result', { detail: { ...outcome, path } }));
      return;
    }
    const error = failure || new CloudWriteFailure(outcome.error, outcome.queuedForRetry);
    handleBackendError(error, opType, path);
    publishWriteWarning(error, path);
  });
}

function publishWriteWarning(error: CloudWriteFailure, path: string): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('app:write-result', {
      detail: { path, serverSaved: false, queuedForRetry: error.queuedForRetry, error: error.message },
    }));
  }
}

/**
 * Membuat subscription real-time PocketBase yang tahan putus.
 *
 * Kanal selalu dihidupkan lagi setelah error, setelah sesi dashboard siap, atau
 * saat pengawas realtime mendeteksi koneksi SDK sudah mati — tanpa ini satu
 * gangguan jaringan kecil membuat user tidak pernah menerima perubahan dari
 * user lain sampai halaman di-refresh.
 */
function createSafeSubscription(
  path: string,
  opType: OperationType,
  setup: (onError: (error: any) => void) => { stop: () => void; refetch: () => void; ready: Promise<void> }
): () => void {
  let live: { stop: () => void; refetch: () => void; ready: Promise<void> } | null = null;
  let disposed = false;
  let confirmed = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelay = 3000;

  const stopLive = () => {
    confirmed = false;
    if (!live) return;
    try {
      live.stop();
    } catch (error) {
      console.error('[Realtime] Gagal menghentikan kanal:', error);
    }
    live = null;
    updateRealtimeConnection();
  };

  const attempt = () => {
    if (disposed || live) return;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    authReady
      .then(() => {
        if (disposed || live) return;
        // Pengunjung landing publik tidak punya sesi dashboard; jangan mencoba
        // membaca koleksi aplikasi sebelum login berhasil.
        if (!hasDashboardSession || isCloudUnavailable) {
          scheduleRetry();
          return;
        }
        try {
          live = setup(onError);
          const installed = live;
          installed.ready.then(() => {
            if (!disposed && live === installed) {
              confirmed = true;
              updateRealtimeConnection();
            }
          }).catch((error: unknown) => {
            if (!disposed && live === installed) onError(error);
          });
          retryDelay = 3000;
        } catch (err) {
          onError(err);
        }
      })
      .catch(() => scheduleRetry());
  };

  const scheduleRetry = () => {
    if (disposed || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      attempt();
    }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 60000);
  };

  const onError = (error: any) => {
    if (disposed) return;
    handleBackendError(error, opType, path);
    stopLive();
    // Sesi kedaluwarsa membuat kanal diam-diam tidak pernah lagi menerima
    // perubahan dari perangkat lain. Token baru menghidupkan semua kanal sekaligus.
    if (isSessionRejected(error)) {
      void ensureCloudSession().then((renewed) => {
        if (!renewed) scheduleRetry();
      });
      return;
    }
    scheduleRetry();
  };

  const channel: RealtimeChannel = {
    get confirmed() { return confirmed; },
    attempt,
    revive: () => {
      stopLive();
      attempt();
    },
    refetch: () => live?.refetch(),
    dispose: () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      realtimeChannels.delete(channel);
      stopLive();
      updateRealtimeConnection();
      stopRealtimeWatchdogIfIdle();
      emitSyncStatus();
    },
  };

  realtimeChannels.add(channel);
  ensureRealtimeWatchdog();
  emitSyncStatus();
  attempt();

  return () => channel.dispose();
}

/**
 * Subscription daftar record (real-time).
 */
function subscribeCollection(
  collection: string,
  onData: (items: any[]) => void,
  onError: (error: any) => void,
  options?: { filter?: string; sort?: string }
): { stop: () => void; refetch: () => void; ready: Promise<void> } {
  const service = pbService(collection);
  let cancelled = false;
  const refresh = createRealtimeRefresh(async () => {
      const items = await fetchAllRecords(collection, {
        filter: options?.filter,
        sort: options?.sort,
      });
      if (cancelled) return;
      markSyncActivity();
      const projected = projectPendingCollection(collection, items, readOutbox());
      onData(projected);
  }, onError, 200);

  const unsub = subscribeRealtime(service, '*', () => {
    markSyncActivity();
    refresh.refetch();
  });

  // Ambil snapshot awal SEKARANG. Sebelumnya data baru dimuat setelah
  // ada event realtime, sehingga client yang baru dibuka / setelah
  // localStorage dibersihkan tidak pernah menerima data dari server.
  refresh.start();

  return {
    stop: () => {
      cancelled = true;
      refresh.stop();
      unsub.stop();
    },
    refetch: refresh.refetch,
    ready: unsub.ready,
  };
}

/**
 * Subscription single record (settings / singletons).
 */
function subscribeRecord(
  collection: string,
  id: string,
  onData: (item: any | null) => void,
  onError: (error: any) => void
): { stop: () => void; refetch: () => void; ready: Promise<void> } {
  const service = pbService(collection);
  let cancelled = false;
  const refresh = createRealtimeRefresh(async () => {
      const item = await fetchOneRecord(collection, id);
      if (cancelled) return;
      markSyncActivity();
      onData(projectPendingRecord(collection, id, item, readOutbox()));
  }, onError, 150);

  // Subscribe ke '*' lalu filter apakah record yang berubah sesuai dengan ID yang dicari
  const unsub = subscribeRealtime(service, '*', (e) => {
    const recId = e?.record?.id;
    const legId = e?.record?.[LEGACY_ID_FIELD];
    if (recId === id || legId === id) {
      refresh.refetch();
    }
  });

  // Snapshot awal tanpa menunggu event
  refresh.start();

  return {
    stop: () => {
      cancelled = true;
      refresh.stop();
      unsub.stop();
    },
    refetch: refresh.refetch,
    ready: unsub.ready,
  };
}

/* -------------------------------------------------------------------------- */
/*  Health check                                                              */
/* -------------------------------------------------------------------------- */
export async function testPocketBaseConnection(): Promise<boolean> {
  try {
    await getPB().health.check();
    isCloudUnavailable = false;
    hasReportedUnavailable = false;
    console.log('Connected to PocketBase successfully');
    emitSyncStatus();
    return true;
  } catch (error: any) {
    if (isNetworkError(error)) {
      isCloudUnavailable = true;
      handleBackendError(error, OperationType.GET, 'health');
    } else {
      console.error('PocketBase configuration error:', error);
    }
    emitSyncStatus();
    return false;
  }
}

/** Alias lama (kompatibilitas) */
export const testFirestoreConnection = testPocketBaseConnection;
export const testConnection = testPocketBaseConnection;

// Cek koneksi pada boot
testPocketBaseConnection();

/* -------------------------------------------------------------------------- */
/*  1. Products                                                               */
/* -------------------------------------------------------------------------- */
export function subscribeProducts(onData: (products: Product[]) => void): () => void {
  return createSafeSubscription('products', OperationType.LIST, (onError) =>
    subscribeCollection('products', (items) => onData(items as Product[]), onError)
  );
}

export async function saveProductCloud(product: Product): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('products', product.id, product as any);
  }, OperationType.WRITE, `products/${product.id}`);
}

export async function deleteProductCloud(productId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await removeRecord('products', productId);
  }, OperationType.DELETE, `products/${productId}`);
}

/* -------------------------------------------------------------------------- */
/*  2. Product Categories                                                      */
/* -------------------------------------------------------------------------- */
export function subscribeProductCategories(
  onData: (categories: ProductCategoryItem[]) => void
): () => void {
  return createSafeSubscription('product_categories', OperationType.LIST, (onError) =>
    subscribeCollection('product_categories', (items) => onData(items as ProductCategoryItem[]), onError)
  );
}

export async function saveProductCategoryCloud(category: ProductCategoryItem): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('product_categories', category.id, category as any);
  }, OperationType.WRITE, `product_categories/${category.id}`);
}

export async function deleteProductCategoryCloud(categoryId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await removeRecord('product_categories', categoryId);
  }, OperationType.DELETE, `product_categories/${categoryId}`);
}

/* -------------------------------------------------------------------------- */
/*  3. Customers                                                               */
/* -------------------------------------------------------------------------- */
export function subscribeCustomers(onData: (customers: Customer[]) => void): () => void {
  return createSafeSubscription('customers', OperationType.LIST, (onError) =>
    subscribeCollection('customers', (items) => onData(items as Customer[]), onError)
  );
}

export async function saveCustomerCloud(customer: Customer): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('customers', customer.id, customer as any);
  }, OperationType.WRITE, `customers/${customer.id}`);
}

export async function deleteCustomerCloud(customerId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await removeRecord('customers', customerId);
  }, OperationType.DELETE, `customers/${customerId}`);
}

/* -------------------------------------------------------------------------- */
/*  4. Customer Categories                                                     */
/* -------------------------------------------------------------------------- */
export function subscribeCustomerCategories(
  onData: (categories: CustomerCategory[]) => void
): () => void {
  return createSafeSubscription('customer_categories', OperationType.LIST, (onError) =>
    subscribeCollection('customer_categories', (items) => onData(items as CustomerCategory[]), onError)
  );
}

export async function saveCustomerCategoryCloud(category: CustomerCategory): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('customer_categories', category.id, category as any);
  }, OperationType.WRITE, `customer_categories/${category.id}`);
}

export async function deleteCustomerCategoryCloud(categoryId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await removeRecord('customer_categories', categoryId);
  }, OperationType.DELETE, `customer_categories/${categoryId}`);
}

/* -------------------------------------------------------------------------- */
/*  5. Transactions                                                            */
/* -------------------------------------------------------------------------- */
export function subscribeTransactions(onData: (transactions: Transaction[]) => void): () => void {
  return createSafeSubscription('transactions', OperationType.LIST, (onError) =>
    subscribeCollection('transactions', (items) => {
      const list = items as Transaction[];
      list.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
      onData(list);
    }, onError)
  );
}

/** Tanda isi satu penjualan untuk membandingkan struk bernomor sama. */
function txSignature(tx: Partial<Transaction> | null | undefined): string {
  return saleSignature({
    recordId: '',
    appId: '',
    legacyId: '',
    mirrorId: '',
    hasMirror: true,
    createdAt: '',
    updated: '',
    timestamp: Number(tx?.timestamp ?? 0),
    total: Number(tx?.total ?? 0),
    date: String(tx?.date ?? ''),
    time: String(tx?.time ?? ''),
    items: tx?.items ?? [],
  });
}

/**
 * Nomor struk bebas berikutnya di bulan yang sama terhadap daftar server.
 * Dua perangkat offline bisa menghasilkan nomor yang sama; penjualan yang
 * datang belakangan memakai nomor bebas, bukan menimpa struk perangkat lain.
 */
async function nextFreeServerReceiptId(tx: { id: string }): Promise<string | null> {
  const parsed = parseReceiptId(tx.id);
  if (!parsed) return null;
  const serverList = await fetchAllRecords('transactions');
  const taken = new Set<string>();
  for (const item of serverList) {
    const key = receiptKeyOf(String(item?.id ?? ''));
    if (key) taken.add(key);
  }
  for (let seq = parsed.seq + 1; seq <= parsed.seq + 100000; seq += 1) {
    const candidate = `BS${parsed.year}/${parsed.month}/${String(seq).padStart(4, '0')}`;
    const key = receiptKeyOf(candidate);
    if (key && !taken.has(key)) return candidate;
  }
  return null;
}

/**
 * Tulis penjualan BARU dengan penjaga tabrakan antar perangkat: bila server
 * sudah memegang struk bernomor sama berisi penjualan berbeda, penjualan ini
 * diberi nomor bebas dan dibuat sebagai record baru — record lama tidak
 * disentuh. Isi sama persis berarti kirim ulang/edit sah dan boleh diperbarui.
 * Mengembalikan id akhir yang benar-benar tersimpan di server.
 */
async function upsertNewSale(tx: Partial<Transaction> & { id: string }): Promise<string> {
  const docId = toStoredDocId(tx.id);
  const existing = await findByAppId('transactions', docId);
  if (existing) {
    const mirror = existing?.[DATA_MIRROR_FIELD];
    const existingContent = mirror && typeof mirror === 'object' ? mirror : existing;
    if (txSignature(existingContent) !== txSignature(tx)) {
      const freeId = await nextFreeServerReceiptId(tx);
      if (!freeId) {
        throw new Error(
          `Nomor struk ${tx.id} sudah dipakai penjualan lain di server dan tidak ada nomor bebas tersisa.`
        );
      }
      console.warn(`[PocketBase] Struk ${tx.id} bentrok dengan penjualan lain; memakai nomor bebas ${freeId}.`);
      const renumbered = { ...tx, id: freeId };
      await executeUpsert('transactions', toStoredDocId(freeId), renumbered);
      return freeId;
    }
  }
  await executeUpsert('transactions', docId, tx);
  return tx.id;
}

/**
 * `mode: 'new'` (bawaan) memasang penjaga tabrakan antar perangkat;
 * `mode: 'existing'` untuk edit/restore yang memang memperbarui record yang
 * sudah dikenal dengan id yang sama. Mengembalikan id akhir yang tersimpan di server.
 */
export async function saveTransactionCloud(
  tx: Transaction,
  mode: 'new' | 'existing' = 'new'
): Promise<string> {
  const safeDocId = toStoredDocId(tx.id);
  let finalId = tx.id;
  await safeCloudWrite(async () => {
    if (mode === 'new') {
      await guardNetworkWrite('transactions', safeDocId, 'CREATE', tx, async () => {
        finalId = await upsertNewSale(tx);
      });
    } else {
      await upsertRecord('transactions', safeDocId, tx as any);
    }
  }, OperationType.WRITE, `transactions/${safeDocId}`);
  return finalId;
}

export async function deleteTransactionCloud(txId: string): Promise<void> {
  const safeDocId = toStoredDocId(txId);
  return safeCloudWrite(async () => {
    await removeRecord('transactions', safeDocId);
  }, OperationType.DELETE, `transactions/${safeDocId}`);
}

/**
 * Nilai true berarti tulis yang gagal sudah masuk antrean kirim ulang.
 * Pemanggil memakai ini untuk menulis status yang benar: "akan terkirim otomatis"
 * bukan "gagal", dan sebaliknya.
 */
export function isWriteQueuedForRetry(err: unknown): boolean {
  return err instanceof CloudWriteFailure && err.queuedForRetry;
}

/* -------------------------------------------------------------------------- */
/*  6. Shifts                                                                  */
/* -------------------------------------------------------------------------- */
export function subscribeShifts(onData: (shifts: Shift[]) => void): () => void {
  return createSafeSubscription('shifts', OperationType.LIST, (onError) =>
    subscribeCollection('shifts', (items) => {
      const list = items as Shift[];
      list.sort((a, b) => new Date(b.startTime).getTime() - new Date(a.startTime).getTime());
      onData(list);
    }, onError)
  );
}

export async function saveShiftCloud(shift: Shift): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('shifts', shift.id, shift as any);
  }, OperationType.WRITE, `shifts/${shift.id}`);
}

export async function deleteShiftCloud(shiftId: string): Promise<void> {
  const safeDocId = toStoredDocId(shiftId);
  return safeCloudWrite(async () => {
    await removeRecord('shifts', safeDocId);
  }, OperationType.DELETE, `shifts/${safeDocId}`);
}

/* -------------------------------------------------------------------------- */
/*  7. Store Info & Active Shift (collection: settings)                        */
/* -------------------------------------------------------------------------- */
export function subscribeStoreInfo(onData: (info: StoreInfo) => void): () => void {
  return createSafeSubscription('settings/store_info', OperationType.GET, (onError) =>
    subscribeRecord('settings', 'store_info', (item) => {
      if (item) onData(item as StoreInfo);
    }, onError)
  );
}

export async function saveStoreInfoCloud(info: StoreInfo): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('settings', 'store_info', info as any);
  }, OperationType.WRITE, 'settings/store_info');
}

export function subscribeFinancialSettings(onData: (settings: FinancialSettings | null) => void): () => void {
  return createSafeSubscription('settings/financial_settings', OperationType.GET, (onError) =>
    subscribeRecord('settings', 'financial_settings', (item) => onData(item?.settings ?? null), onError));
}

export async function saveFinancialSettingsCloud(settings: FinancialSettings): Promise<void> {
  return safeCloudWrite(() => upsertRecord('settings', 'financial_settings', { settings }),
    OperationType.WRITE, 'settings/financial_settings');
}

export function subscribeAiSettings(onData: (settings: BejoAiSettings | null) => void): () => void {
  return createSafeSubscription('settings/ai_settings', OperationType.GET, (onError) =>
    subscribeRecord('settings', 'ai_settings', (item) => onData(item?.settings ?? null), onError));
}

export async function saveAiSettingsCloud(settings: BejoAiSettings): Promise<void> {
  return safeCloudWrite(() => upsertRecord('settings', 'ai_settings', { settings }),
    OperationType.WRITE, 'settings/ai_settings');
}

const OPEN_ACCOUNT_PREFIX = 'open_account_';

export function subscribeOpenAccountConfigs(
  onData: (configs: Record<string, OpenAccountCustomerConfig>) => void
): () => void {
  return createSafeSubscription('settings/open_account_configs', OperationType.LIST, (onError) =>
    subscribeCollection('settings', (items) => {
      const configs: Record<string, OpenAccountCustomerConfig> = {};
      for (const item of items) {
        if (String(item.id).startsWith(OPEN_ACCOUNT_PREFIX) && item.config?.customerId) {
          configs[item.config.customerId] = item.config;
        }
      }
      onData(configs);
    }, onError));
}

export async function saveOpenAccountCustomerConfigCloud(
  customerId: string,
  config: OpenAccountCustomerConfig | null
): Promise<void> {
  const id = OPEN_ACCOUNT_PREFIX + encodeURIComponent(customerId);
  return safeCloudWrite(() => config ? upsertRecord('settings', id, { config }) : removeRecord('settings', id),
    config ? OperationType.WRITE : OperationType.DELETE, `settings/${id}`);
}

export async function saveOpenAccountConfigsCloud(
  configs: Record<string, OpenAccountCustomerConfig>
): Promise<void> {
  const writes = await Promise.allSettled(Object.entries(configs).map(([customerId, config]) =>
    saveOpenAccountCustomerConfigCloud(customerId, { ...config, customerId })));
  const failed = writes.find((result) => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  const existing = await fetchAllRecords('settings');
  for (const item of existing) {
    if (String(item.id).startsWith(OPEN_ACCOUNT_PREFIX) && item.config?.customerId &&
        !Object.hasOwn(configs, item.config.customerId)) {
      await saveOpenAccountCustomerConfigCloud(item.config.customerId, null);
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Folder bersama LAN untuk berkas SPK (collection: settings)                 */
/* -------------------------------------------------------------------------- */
/**
 * Lokasi folder bersama disimpan di cloud, bukan hanya di localStorage, supaya
 * path yang disetel desainer otomatis dipakai semua perangkat lain. localStorage
 * hanyalah cache agar aplikasi tetap jalan saat cloud belum terjangkau.
 */
export function subscribeSharedLanFolder(onData: (cfg: SharedLanFolderConfig) => void): () => void {
  return createSafeSubscription('settings/spk_lan_folder', OperationType.GET, (onError) =>
    subscribeRecord('settings', 'spk_lan_folder', (item) => {
      if (item) onData(item as SharedLanFolderConfig);
    }, onError)
  );
}

export async function saveSharedLanFolderCloud(cfg: SharedLanFolderConfig): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('settings', 'spk_lan_folder', cfg as any);
  }, OperationType.WRITE, 'settings/spk_lan_folder');
}

/* -------------------------------------------------------------------------- */
/*  Multi-Store Profiles                                                       */
/* -------------------------------------------------------------------------- */
export function subscribeStoreProfiles(onData: (profiles: StoreProfile[]) => void): () => void {
  return createSafeSubscription('store_profiles', OperationType.LIST, (onError) =>
    subscribeCollection('store_profiles', (items) => {
      const list = items as StoreProfile[];
      if (list.length === 0) {
        onData([DEFAULT_MASTER_STORE_PROFILE]);
      } else {
        if (!list.some((p) => p.isMaster || p.id === 'bejo_polsek')) {
          list.unshift(DEFAULT_MASTER_STORE_PROFILE);
        }
        onData(list);
      }
    }, onError)
  );
}

export async function saveStoreProfileCloud(profile: StoreProfile): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('store_profiles', profile.id, profile as any);
  }, OperationType.WRITE, `store_profiles/${profile.id}`);
}

export async function deleteStoreProfileCloud(profileId: string): Promise<void> {
  if (profileId === 'bejo_polsek') return;
  return safeCloudWrite(async () => {
    await removeRecord('store_profiles', profileId);
  }, OperationType.DELETE, `store_profiles/${profileId}`);
}

export function subscribeActiveStoreProfileId(onData: (profileId: string) => void): () => void {
  return createSafeSubscription('settings/active_profile', OperationType.GET, (onError) =>
    subscribeRecord('settings', 'active_profile', (item) => {
      onData((item?.activeId as string) || 'bejo_polsek');
    }, onError)
  );
}

export async function saveActiveStoreProfileIdCloud(activeId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('settings', 'active_profile', { activeId: activeId || 'bejo_polsek' });
  }, OperationType.WRITE, 'settings/active_profile');
}

/* -------------------------------------------------------------------------- */
/*  Custom User Roles                                                          */
/* -------------------------------------------------------------------------- */
export function subscribeCustomRoles(onData: (roles: CustomRole[]) => void): () => void {
  return createSafeSubscription('custom_roles', OperationType.LIST, (onError) =>
    subscribeCollection('custom_roles', (items) => onData(items as CustomRole[]), onError)
  );
}

export async function saveCustomRoleCloud(role: CustomRole): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('custom_roles', role.id, role as any);
  }, OperationType.WRITE, `custom_roles/${role.id}`);
}

export async function deleteCustomRoleCloud(roleId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await removeRecord('custom_roles', roleId);
  }, OperationType.DELETE, `custom_roles/${roleId}`);
}

export function subscribeActiveShift(onData: (shift: Shift | null) => void): () => void {
  return createSafeSubscription('settings/active_shift', OperationType.GET, (onError) =>
    subscribeRecord('settings', 'active_shift', (item) => {
      onData(item && Object.keys(item).length > 0 ? (item as Shift) : null);
    }, onError)
  );
}

export async function saveActiveShiftCloud(shift: Shift | null): Promise<void> {
  return safeCloudWrite(async () => {
    if (!shift) {
      await removeRecord('settings', 'active_shift');
    } else {
      await upsertRecord('settings', 'active_shift', shift as any);
    }
  }, OperationType.WRITE, 'settings/active_shift');
}

/* -------------------------------------------------------------------------- */
/*  8. Cashiers                                                                */
/* -------------------------------------------------------------------------- */
export function subscribeCashiers(onData: (cashiers: CashierUser[]) => void): () => void {
  return createSafeSubscription('cashiers', OperationType.LIST, (onError) =>
    subscribeCollection('cashiers', (items) => onData(items as CashierUser[]), onError)
  );
}

export async function saveCashierCloud(cashier: CashierUser): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('cashiers', cashier.id, cashier as any);
  }, OperationType.WRITE, `cashiers/${cashier.id}`);
}

export async function deleteCashierCloud(cashierId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await removeRecord('cashiers', cashierId);
  }, OperationType.DELETE, `cashiers/${cashierId}`);
}

/* -------------------------------------------------------------------------- */
/*  9. Users                                                                   */
/*                                                                             */
/*  Baca:  `app_users` (bayangan tanpa rahasia, rules: login wajib)             */
/*  Tulis: endpoint /api/users di server (token superuser)                     */
/* -------------------------------------------------------------------------- */
export function subscribeUsers(onData: (users: AppUser[]) => void): () => void {
  return createSafeSubscription(USERS_READ_COLLECTION, OperationType.LIST, (onError) =>
    subscribeCollection(
      USERS_READ_COLLECTION,
      (items) => onData(items as AppUser[]),
      onError,
      { filter: 'isActive = true' }
    )
  );
}

export async function saveUserCloud(user: AppUser): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord(USERS_COLLECTION, user.id, user as any);
  }, OperationType.WRITE, `users/${user.id}`);
}

/**
 * Laporkan kehadiran ke bayangan direktori. Lewat server karena record akun
 * tidak boleh diubah browser; kegagalan di sini tidak pernah meng-hapus data.
 */
export async function updateUserPresenceCloud(user: AppUser): Promise<void> {
  await accountApiRequest('/api/users/presence', {
    method: 'POST',
    body: {
      id: user.id,
      isOnline: user.isOnline !== false,
      lastActiveAt: user.lastActiveAt || Date.now(),
      lastLoginAt: user.lastLoginAt,
    },
  });
}

export async function deleteUserCloud(userId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await removeRecord(USERS_COLLECTION, userId);
  }, OperationType.DELETE, `users/${userId}`);
}

/* -------------------------------------------------------------------------- */
/*  10. Stock Transactions                                                     */
/* -------------------------------------------------------------------------- */
export function subscribeStockTransactions(
  onData: (txs: StockTransaction[]) => void
): () => void {
  return createSafeSubscription('stock_transactions', OperationType.LIST, (onError) =>
    subscribeCollection('stock_transactions', (items) => onData(items as StockTransaction[]), onError)
  );
}

export async function saveStockTransactionCloud(tx: StockTransaction): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('stock_transactions', tx.id, tx as any);
  }, OperationType.WRITE, `stock_transactions/${tx.id}`);
}

export async function saveBatchStockTransactionsCloud(txs: StockTransaction[]): Promise<void> {
  if (!txs || txs.length === 0) return;
  return safeCloudWrite(async () => {
    // Satu record yang gagal (mis. koneksi putus) tidak boleh membatalkan
    // sisanya; yang gagal masuk outbox dan dikirim ulang saat online.
    let firstError: any = null;
    for (const tx of txs) {
      try {
        await upsertRecord('stock_transactions', tx.id, tx as any);
      } catch (err) {
        if (!firstError) firstError = err;
      }
    }
    if (firstError) throw firstError;
  }, OperationType.WRITE, 'stock_transactions');
}

export async function deleteStockTransactionCloud(txId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await removeRecord('stock_transactions', txId);
  }, OperationType.DELETE, `stock_transactions/${txId}`);
}

/* -------------------------------------------------------------------------- */
/*  10b. Asset Adjustments (penyebab perubahan nilai aset di luar mutasi stok) */
/* -------------------------------------------------------------------------- */
export function subscribeAssetAdjustments(
  onData: (items: AssetAdjustment[]) => void
): () => void {
  return createSafeSubscription('asset_adjustments', OperationType.LIST, (onError) =>
    subscribeCollection('asset_adjustments', (items) => {
      const list = items as AssetAdjustment[];
      list.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
      onData(list);
    }, onError)
  );
}

/**
 * Daftar aset tetap (tab Stok -> Penambahan Aset). onData hanya dipanggil
 * setelah snapshot server benar-benar terbaca, jadi pemanggil boleh memakainya
 * sebagai tanda "daftar sudah dimuat". Foto tidak ikut; photoDataUrl menunjuk
 * ke alamat foto asli di server.
 */
export function subscribeFixedAssets(onData: (items: FixedAsset[]) => void): () => void {
  return createSafeSubscription('fixed_assets', OperationType.LIST, (onError) =>
    subscribeCollection('fixed_assets', (items) => {
      const list = (items as Record<string, unknown>[])
        .map((item) => fixedAssetFromRecord(item))
        .filter((item): item is FixedAsset => Boolean(item));
      onData(sortFixedAssets(list));
    }, onError)
  );
}

/**
 * Ambil daftar aset tetap langsung dari server (bukan cermin perangkat) untuk
 * berkas cadangan. Melempar galat bila sesi belum aktif, server tidak menjawab,
 * atau ada record yang tidak terbaca: berkas tidak boleh diam-diam kurang isi.
 */
export async function fetchFixedAssetsFromServer(): Promise<FixedAsset[]> {
  await authReady;
  if (!hasDashboardSession) {
    throw new Error('Daftar aset tetap belum bisa diambil: sesi login ke server belum aktif.');
  }
  let records: Record<string, unknown>[];
  try {
    records = await fetchAllRecords('fixed_assets');
    isCloudUnavailable = false;
  } catch (err: any) {
    if (isNetworkError(err)) isCloudUnavailable = true;
    const status = Number(err?.status || 0);
    const reason = status ? `kode ${status}` : 'server tidak bisa dihubungi';
    throw new Error(`Daftar aset tetap belum bisa diambil dari server (${reason}).`);
  }
  const list = records.map((item) => fixedAssetFromRecord(item));
  const unreadable = list.filter((item) => !item).length;
  if (unreadable > 0) {
    throw new Error(`${unreadable} data aset tetap dari server tidak terbaca.`);
  }
  return sortFixedAssets(list as FixedAsset[]);
}

/**
 * Pulihkan aset tetap dari berkas cadangan lewat rute server (koleksi
 * `fixed_assets` hanya bisa ditulis server). Tidak memakai antrean kirim ulang
 * karena foto asli tidak muat di penyimpanan perangkat; kegagalan dilempar.
 */
export async function restoreFixedAssetCloud(item: FixedAsset): Promise<void> {
  // Berkas tanpa isi foto (mis. salinan perangkat) hanya membawa alamat foto di
  // server. Kirim kosong + sidiknya: server memakai foto yang sama bila masih ada,
  // atau menolak apa adanya bila fotonya sudah hilang.
  const photo = typeof item?.photoDataUrl === 'string' && item.photoDataUrl.startsWith('data:') ? item.photoDataUrl : '';
  await restoreFixedAssetToServer({ ...item, photoDataUrl: photo });
}
export async function saveAssetAdjustmentCloud(item: AssetAdjustment): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('asset_adjustments', item.id, item as any);
  }, OperationType.WRITE, `asset_adjustments/${item.id}`);
}

export async function saveBatchAssetAdjustmentsCloud(items: AssetAdjustment[]): Promise<void> {
  if (!items || items.length === 0) return;
  return safeCloudWrite(async () => {
    let firstError: any = null;
    for (const item of items) {
      try {
        await upsertRecord('asset_adjustments', item.id, item as any);
      } catch (err) {
        if (!firstError) firstError = err;
      }
    }
    if (firstError) throw firstError;
  }, OperationType.WRITE, 'asset_adjustments');
}

/* -------------------------------------------------------------------------- */
/*  10c. Rekonsiliasi (analisis varians & komparatif)                          */
/* -------------------------------------------------------------------------- */
export function subscribeReconciliationRuns(
  onData: (items: ReconciliationRun[]) => void
): () => void {
  return createSafeSubscription('reconciliation_runs', OperationType.LIST, (onError) =>
    subscribeCollection('reconciliation_runs', (items) => {
      const list = (items as ReconciliationRun[]).filter(Boolean);
      list.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
      onData(list);
    }, onError)
  );
}

export async function saveReconciliationRunCloud(run: ReconciliationRun): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('reconciliation_runs', run.id, run as any);
  }, OperationType.WRITE, `reconciliation_runs/${run.id}`);
}

export async function saveAllReconciliationRunsCloud(runs: ReconciliationRun[]): Promise<void> {
  if (!runs || runs.length === 0) return;
  return safeCloudWrite(async () => {
    let firstError: any = null;
    for (const run of runs) {
      try {
        await upsertRecord('reconciliation_runs', run.id, run as any);
      } catch (err) {
        if (!firstError) firstError = err;
      }
    }
    if (firstError) throw firstError;
  }, OperationType.WRITE, 'reconciliation_runs');
}

export async function deleteReconciliationRunCloud(runId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await removeRecord('reconciliation_runs', runId);
  }, OperationType.DELETE, `reconciliation_runs/${runId}`);
}

/* -------------------------------------------------------------------------- */
/*  Jurnal per entitas (collection: ledger_entries)                             */
/* -------------------------------------------------------------------------- */
/**
 * Semua laporan keuangan dibaca dari daftar jurnal ini, jadi isinya harus sama
 * di setiap perangkat: satu snapshot pengganti, termasuk saat server kosong.
 */
export function subscribeLedgerEntries(onData: (items: JournalEntry[]) => void): () => void {
  return createSafeSubscription('ledger_entries', OperationType.LIST, (onError) =>
    subscribeCollection('ledger_entries', (items) => {
      onData(normalizeJournalEntries(items));
    }, onError)
  );
}

export async function saveLedgerEntryCloud(entry: JournalEntry): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('ledger_entries', entry.id, { ...entry, updatedAt: Date.now() } as any);
  }, OperationType.WRITE, `ledger_entries/${entry.id}`);
}

export async function saveAllLedgerEntriesCloud(entries: JournalEntry[]): Promise<void> {
  if (!entries || entries.length === 0) return;
  return safeCloudWrite(async () => {
    let firstError: any = null;
    for (const entry of entries) {
      try {
        await upsertRecord('ledger_entries', entry.id, { ...entry, updatedAt: Date.now() } as any);
      } catch (err) {
        if (!firstError) firstError = err;
      }
    }
    if (firstError) throw firstError;
  }, OperationType.WRITE, 'ledger_entries');
}

export async function deleteLedgerEntryCloud(entryId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await removeRecord('ledger_entries', entryId);
  }, OperationType.DELETE, `ledger_entries/${entryId}`);
}

/* -------------------------------------------------------------------------- */
/*  11. Suppliers                                                              */
/* -------------------------------------------------------------------------- */
export function subscribeSuppliers(onData: (suppliers: Supplier[]) => void): () => void {
  return createSafeSubscription('suppliers', OperationType.LIST, (onError) =>
    subscribeCollection('suppliers', (items) => onData(items as Supplier[]), onError)
  );
}

export async function saveSupplierCloud(supplier: Supplier): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('suppliers', supplier.id, supplier as any);
  }, OperationType.WRITE, `suppliers/${supplier.id}`);
}

export async function deleteSupplierCloud(supplierId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await removeRecord('suppliers', supplierId);
  }, OperationType.DELETE, `suppliers/${supplierId}`);
}

/* -------------------------------------------------------------------------- */
/*  12. Agents                                                                 */
/* -------------------------------------------------------------------------- */
export function subscribeAgents(onData: (agents: Agent[]) => void): () => void {
  return createSafeSubscription('agents', OperationType.LIST, (onError) =>
    subscribeCollection('agents', (items) => onData(items as Agent[]), onError)
  );
}

export async function saveAgentCloud(agent: Agent): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('agents', agent.id, agent as any);
  }, OperationType.WRITE, `agents/${agent.id}`);
}

export async function deleteAgentCloud(agentId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await removeRecord('agents', agentId);
  }, OperationType.DELETE, `agents/${agentId}`);
}

/* -------------------------------------------------------------------------- */
/*  Activity Logs                                                              */
/* -------------------------------------------------------------------------- */
export function subscribeActivityLogs(onUpdate: (logs: UserActivityLog[]) => void): () => void {
  return createSafeSubscription('activity_logs', OperationType.LIST, (onError) =>
    subscribeCollection('activity_logs', (items) => {
      const list = items as UserActivityLog[];
      list.sort((a, b) => b.timestamp - a.timestamp);
      onUpdate(list);
    }, onError)
  );
}

export async function saveActivityLogCloud(logRecord: UserActivityLog): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('activity_logs', logRecord.id, logRecord as any);
  }, OperationType.WRITE, `activity_logs/${logRecord.id}`);
}

/* -------------------------------------------------------------------------- */
/*  13. Agent Notifications                                                    */
/* -------------------------------------------------------------------------- */
export function subscribeAgentNotifications(
  onData: (notifs: AgentNotification[]) => void
): () => void {
  return createSafeSubscription('agent_notifications', OperationType.LIST, (onError) =>
    subscribeCollection('agent_notifications', (items) => {
      const list = items as AgentNotification[];
      list.sort((a, b) => b.timestamp - a.timestamp);
      onData(list);
    }, onError)
  );
}

export async function saveAgentNotificationCloud(notif: AgentNotification): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('agent_notifications', notif.id, notif as any);
  }, OperationType.WRITE, `agent_notifications/${notif.id}`);
}

export async function markAgentNotificationReadCloud(
  notifId: string,
  userId: string
): Promise<void> {
  return safeCloudWrite(async () => {
    const current = await fetchOneRecord('agent_notifications', notifId);
    if (!current) return;
    const readBy: string[] = current.readBy || [];
    if (!readBy.includes(userId)) {
      await upsertRecord('agent_notifications', notifId, { readBy: [...readBy, userId] });
    }
  }, OperationType.WRITE, `agent_notifications/${notifId}`);
}

export async function deleteAgentNotificationCloud(notifId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await removeRecord('agent_notifications', notifId);
  }, OperationType.DELETE, `agent_notifications/${notifId}`);
}

/* -------------------------------------------------------------------------- */
/*  14. SPK Orders                                                             */
/* -------------------------------------------------------------------------- */
export function subscribeSpkOrders(onData: (orders: SpkOrder[]) => void): () => void {
  return createSafeSubscription('spk_orders', OperationType.LIST, (onError) =>
    subscribeCollection('spk_orders', (items) => {
      const list = items as SpkOrder[];
      list.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
      onData(list);
    }, onError)
  );
}

export async function saveSpkOrderCloud(order: SpkOrder): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('spk_orders', order.id, order as any);
  }, OperationType.WRITE, `spk_orders/${order.id}`);
}

export async function deleteSpkOrderCloud(orderId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await removeRecord('spk_orders', orderId);
  }, OperationType.DELETE, `spk_orders/${orderId}`);
}

/* -------------------------------------------------------------------------- */
/*  15. Machines                                                               */
/* -------------------------------------------------------------------------- */
export function subscribeMachines(onData: (machines: MachineItem[]) => void): () => void {
  return createSafeSubscription('machines', OperationType.LIST, (onError) =>
    subscribeCollection('machines', (items) => onData(items as MachineItem[]), onError)
  );
}

export async function saveMachineCloud(machine: MachineItem): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('machines', machine.id, machine as any);
  }, OperationType.WRITE, `machines/${machine.id}`);
}

export async function deleteMachineCloud(machineId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await removeRecord('machines', machineId);
  }, OperationType.DELETE, `machines/${machineId}`);
}

/* -------------------------------------------------------------------------- */
/*  16. AI Chat Messages                                                       */
/* -------------------------------------------------------------------------- */
export function subscribeAiChatMessages(
  onData: (messages: AiInternalChatMessage[]) => void
): () => void {
  return createSafeSubscription('ai_chat_messages', OperationType.LIST, (onError) =>
    subscribeCollection('ai_chat_messages', (items) => {
      const list = items as AiInternalChatMessage[];
      list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      onData(list);
    }, onError)
  );
}

export async function saveAiChatMessageCloud(message: AiInternalChatMessage): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('ai_chat_messages', message.id, message as any);
  }, OperationType.WRITE, `ai_chat_messages/${message.id}`);
}

/* -------------------------------------------------------------------------- */
/*  17. User Mentions                                                          */
/* -------------------------------------------------------------------------- */
export function subscribeUserMentions(
  targetUsername: string | (() => string),
  onData: (notifications: UserMentionNotification[]) => void
): () => void {
  return createSafeSubscription('user_mentions', OperationType.LIST, (onError) =>
    subscribeCollection(
      'user_mentions',
      (items) => {
        const target = typeof targetUsername === 'function' ? targetUsername() : targetUsername;
        const list = (items as UserMentionNotification[]).filter((d) =>
          d.targetUsername ? d.targetUsername.toLowerCase() === target.toLowerCase() : false
        );
        list.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        onData(list);
      },
      onError
    )
  );
}

export async function saveUserMentionCloud(notif: UserMentionNotification): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('user_mentions', notif.id, notif as any);
  }, OperationType.WRITE, `user_mentions/${notif.id}`);
}

export async function markUserMentionReadCloud(notifId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('user_mentions', notifId, { isRead: true });
  }, OperationType.WRITE, `user_mentions/${notifId}`);
}

/* -------------------------------------------------------------------------- */
/*  18. Private Chat Messages                                                   */
/* -------------------------------------------------------------------------- */
export function subscribePrivateChatMessages(
  user1: string,
  user2: string,
  onData: (messages: PrivateChatMessage[]) => void
): () => void {
  const u1 = user1.toLowerCase();
  const u2 = user2.toLowerCase();
  return createSafeSubscription('private_chat_messages', OperationType.LIST, (onError) =>
    subscribeCollection('private_chat_messages', (items) => {
      const list = (items as PrivateChatMessage[]).filter(
        (d) =>
          d.senderUsername?.toLowerCase() === u1 && d.recipientUsername?.toLowerCase() === u2
      );
      list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      onData(list);
    }, onError)
  );
}

export function subscribeAllMyPrivateMessages(
  myUsername: string,
  onData: (messages: PrivateChatMessage[]) => void
): () => void {
  const me = myUsername.toLowerCase();
  return createSafeSubscription('private_chat_messages', OperationType.LIST, (onError) =>
    subscribeCollection('private_chat_messages', (items) => {
      const list = (items as PrivateChatMessage[]).filter(
        (d) =>
          d.senderUsername?.toLowerCase() === me || d.recipientUsername?.toLowerCase() === me
      );
      list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      onData(list);
    }, onError)
  );
}

export async function savePrivateChatMessageCloud(message: PrivateChatMessage): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('private_chat_messages', message.id, message as any);
  }, OperationType.WRITE, `private_chat_messages/${message.id}`);
}

/* -------------------------------------------------------------------------- */
/*  19. Printing Rejects                                                       */
/* -------------------------------------------------------------------------- */
export function subscribePrintingRejects(
  callback: (rejects: PrintingRejectRecord[]) => void
): () => void {
  return createSafeSubscription('printing_rejects', OperationType.LIST, (onError) =>
    subscribeCollection('printing_rejects', (items) => {
      const list = items as PrintingRejectRecord[];
      list.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
      callback(list);
    }, onError)
  );
}

export async function savePrintingRejectCloud(record: PrintingRejectRecord): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('printing_rejects', record.id, record as any);
  }, OperationType.WRITE, `printing_rejects/${record.id}`);
}

export async function deletePrintingRejectCloud(rejectId: string): Promise<void> {
  return safeCloudWrite(async () => {
    await removeRecord('printing_rejects', rejectId);
  }, OperationType.DELETE, `printing_rejects/${rejectId}`);
}

/* -------------------------------------------------------------------------- */
/*  20. Invoices                                                               */
/* -------------------------------------------------------------------------- */
export function subscribeInvoices(callback: (invoices: Invoice[]) => void): () => void {
  return createSafeSubscription('invoices', OperationType.LIST, (onError) =>
    subscribeCollection('invoices', (items) => {
      const list = filterOutDummyInvoices(items as Invoice[]);
      list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      callback(list);
    }, onError)
  );
}

export async function saveInvoiceCloud(invoice: Invoice): Promise<void> {
  if (isDummyInvoice(invoice)) return;
  const safeDocId = toStoredDocId(invoice.id);
  return safeCloudWrite(async () => {
    await upsertRecord('invoices', safeDocId, invoice as any);
  }, OperationType.WRITE, `invoices/${invoice.id}`);
}

export async function deleteInvoiceCloud(invoiceId: string): Promise<void> {
  const safeDocId = toStoredDocId(invoiceId);
  return safeCloudWrite(async () => {
    await removeRecord('invoices', safeDocId);
    if (invoiceId !== safeDocId) {
      await removeRecord('invoices', invoiceId).catch(() => {});
    }
  }, OperationType.DELETE, `invoices/${invoiceId}`);
}

/* -------------------------------------------------------------------------- */
/*  21. Invoice Store Identity                                                  */
/* -------------------------------------------------------------------------- */
export function subscribeInvoiceStoreIdentity(
  callback: (identity: InvoiceStoreIdentity | null) => void
): () => void {
  return createSafeSubscription('invoice_settings/store_identity', OperationType.GET, (onError) =>
    subscribeRecord('invoice_settings', 'store_identity', (item) => {
      callback((item as InvoiceStoreIdentity) ?? null);
    }, onError)
  );
}

export async function saveInvoiceStoreIdentityCloud(
  identity: InvoiceStoreIdentity
): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('invoice_settings', 'store_identity', identity as any);
  }, OperationType.WRITE, 'invoice_settings/store_identity');
}

/* -------------------------------------------------------------------------- */
/*  22. Tax Module                                                             */
/* -------------------------------------------------------------------------- */
export function subscribeTaxpayerProfile(
  callback: (profile: TaxpayerProfile | null) => void
): () => void {
  return createSafeSubscription('taxpayer_profile/primary', OperationType.GET, (onError) =>
    subscribeRecord('taxpayer_profile', 'primary', (item) => {
      callback((item as TaxpayerProfile) ?? null);
    }, onError)
  );
}

export async function saveTaxpayerProfileCloud(profile: TaxpayerProfile): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('taxpayer_profile', 'primary', profile as any);
  }, OperationType.WRITE, 'taxpayer_profile/primary');
}

export function subscribeTaxAnnualReturns(
  callback: (returns: TaxAnnualReturn1770[]) => void
): () => void {
  return createSafeSubscription('tax_annual_returns', OperationType.LIST, (onError) =>
    subscribeCollection('tax_annual_returns', (items) => {
      const list = items as TaxAnnualReturn1770[];
      list.sort((a, b) => b.taxYear - a.taxYear);
      callback(list);
    }, onError)
  );
}

export async function saveTaxAnnualReturnCloud(returnItem: TaxAnnualReturn1770): Promise<void> {
  const safeDocId = toStoredDocId(returnItem.id);
  return safeCloudWrite(async () => {
    await upsertRecord('tax_annual_returns', safeDocId, returnItem as any);
  }, OperationType.WRITE, `tax_annual_returns/${returnItem.id}`);
}

export async function saveAllTaxAnnualReturnsCloud(
  returns: TaxAnnualReturn1770[]
): Promise<void> {
  if (!returns || !returns.length) return;
  return safeCloudWrite(async () => {
    let firstError: any = null;
    for (const r of returns) {
      const safeDocId = toStoredDocId(r.id);
      try {
        await upsertRecord('tax_annual_returns', safeDocId, r as any);
      } catch (err) {
        if (!firstError) firstError = err;
      }
    }
    if (firstError) throw firstError;
  }, OperationType.WRITE, 'tax_annual_returns/batch');
}

export async function deleteTaxAnnualReturnCloud(returnId: string): Promise<void> {
  const safeDocId = toStoredDocId(returnId);
  return safeCloudWrite(async () => {
    await removeRecord('tax_annual_returns', safeDocId);
  }, OperationType.DELETE, `tax_annual_returns/${returnId}`);
}

export function subscribeTaxMonthlyBillings(
  callback: (billings: MonthlyBillingsByYear | null) => void
): () => void {
  return createSafeSubscription('tax_monthly_billings/all_years', OperationType.GET, (onError) =>
    subscribeRecord('tax_monthly_billings', 'all_years', (item) => {
      if (item && (item as any).billingsByYear) {
        callback((item as any).billingsByYear as MonthlyBillingsByYear);
      } else {
        callback((item as unknown as MonthlyBillingsByYear) ?? null);
      }
    }, onError)
  );
}

export async function saveTaxMonthlyBillingsCloud(
  billings: MonthlyBillingsByYear
): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('tax_monthly_billings', 'all_years', {
      billingsByYear: billings,
      updatedAt: Date.now(),
    });
  }, OperationType.WRITE, 'tax_monthly_billings/all_years');
}

/* -------------------------------------------------------------------------- */
/*  Daftar tahun pajak (collection: settings, record "tax_years")              */
/* -------------------------------------------------------------------------- */
/**
 * Tahun mana saja yang boleh diisi di tab Pajak disetel satu kali dan berlaku
 * di semua perangkat, jadi disimpan sebagai satu catatan bersama.
 */
export function subscribeTaxYears(onData: (cfg: TaxYearsConfig | null) => void): () => void {
  return createSafeSubscription('settings/tax_years', OperationType.GET, (onError) =>
    subscribeRecord('settings', 'tax_years', (item) => {
      const years = (item as any)?.years;
      onData(Array.isArray(years) ? { years, updatedAt: Number((item as any)?.updatedAt) || 0 } : null);
    }, onError)
  );
}

export async function saveTaxYearsCloud(cfg: TaxYearsConfig): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('settings', 'tax_years', cfg as any);
  }, OperationType.WRITE, 'settings/tax_years');
}

/* -------------------------------------------------------------------------- */
/*  Entitas usaha & bagan akun (collection: settings)                          */
/* -------------------------------------------------------------------------- */
/**
 * Profil entitas (Perorangan -> PT) dan bagan akun dipakai bersama supaya
 * laporan di setiap perangkat berbasis sama. Keduanya satu catatan, bukan
 * daftar baris: nilainya kecil dan selalu dibaca utuh.
 */
export function subscribeEntityRegistry(
  onData: (registry: EntityRegistry | null) => void
): () => void {
  return createSafeSubscription('settings/entity_registry', OperationType.GET, (onError) =>
    subscribeRecord('settings', 'entity_registry', (item) => {
      onData((item as any)?.registry ? ((item as any).registry as EntityRegistry) : null);
    }, onError)
  );
}

export async function saveEntityRegistryCloud(registry: EntityRegistry): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('settings', 'entity_registry', {
      registry,
      transitionDate: registry.transitionDate,
      updatedAt: Date.now(),
    } as any);
  }, OperationType.WRITE, 'settings/entity_registry');
}

export function subscribeAccountChart(
  onData: (chart: AccountChart | null) => void
): () => void {
  return createSafeSubscription('settings/account_chart', OperationType.GET, (onError) =>
    subscribeRecord('settings', 'account_chart', (item) => {
      onData((item as any)?.chart ? ((item as any).chart as AccountChart) : null);
    }, onError)
  );
}

export async function saveAccountChartCloud(chart: AccountChart): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('settings', 'account_chart', {
      chart,
      updatedAt: Date.now(),
    } as any);
  }, OperationType.WRITE, 'settings/account_chart');
}

/* -------------------------------------------------------------------------- */
/*  Seeding database                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Kunci modul agar seeding hanya berjalan SATU KALI per instance aplikasi.
 * (React StrictMode / multi-tab bisa memanggil seeding berkali-kali sehingga
 *  record duplikat pernah terjadi bila dua proses seeding berjalan bersamaan.)
 */
let seedPromise: Promise<void> | null = null;

/* -------------------------------------------------------------------------- */
/*  Landing Page CMS Config (collection: settings)                             */
/* -------------------------------------------------------------------------- */
export function subscribeLandingConfig(
  onData: (config: LandingPageConfig) => void
): () => void {
  return createSafeSubscription('settings/landing_config', OperationType.GET, (onError) =>
    subscribeRecord('settings', 'landing_config', (item) => {
      if (item && Object.keys(item).length > 0) {
        onData(item as LandingPageConfig);
      }
    }, onError)
  );
}

export function subscribeLandingDraft(
  onData: (config: LandingPageConfig) => void
): () => void {
  return createSafeSubscription('settings/landing_config_draft', OperationType.GET, (onError) =>
    subscribeRecord('settings', 'landing_config_draft', (item) => {
      if (item && Object.keys(item).length > 0) {
        onData(item as LandingPageConfig);
      }
    }, onError)
  );
}

/**
 * Tulis yang WAJIB berhasil (draft & publish). Berbeda dari safeCloudWrite yang
 * menelan kegagalan jaringan, fungsi ini melempar error agar UI tidak pernah
 * mengklaim "sudah live" padahal penulisan database gagal.
 */
async function writeLandingRecordStrict(
  id: string,
  config: LandingPageConfig,
  path: string
): Promise<void> {
  try {
    await authReady;
    // Buang metadata PocketBase agar tidak ikut tersimpan ke mirror `data`.
    const payload: Record<string, any> = { ...(config as any) };
    for (const key of ['id', 'legacyId', 'created', 'updated', 'collectionId', 'collectionName', 'expand']) {
      delete payload[key];
    }
    await upsertRecord('settings', id, payload);
    isCloudUnavailable = false;
  } catch (err: any) {
    if (isNetworkError(err)) isCloudUnavailable = true;
    handleBackendError(err, OperationType.WRITE, path);
    throw err;
  }
}

export function saveLandingDraftCloud(config: LandingPageConfig): Promise<void> {
  return writeLandingRecordStrict('landing_config_draft', config, 'settings/landing_config_draft');
}

export function saveLandingPublishedCloud(config: LandingPageConfig): Promise<void> {
  return writeLandingRecordStrict('landing_config', config, 'settings/landing_config');
}

export async function saveLandingConfigCloud(config: LandingPageConfig): Promise<void> {
  return safeCloudWrite(async () => {
    await upsertRecord('settings', 'landing_config', config as any);
  }, OperationType.WRITE, 'settings/landing_config');
}

/* -------------------------------------------------------------------------- */
/*  Database seeding                                                          */
/* -------------------------------------------------------------------------- */
export async function seedDatabaseIfEmpty(): Promise<void> {
  await authReady;
  if (!hasDashboardSession || isCloudUnavailable) {
    console.log('[PocketBase] Data awal ditunda sampai sesi dashboard siap.');
    return;
  }
  if (!seedPromise) {
    seedPromise = runSeed().catch((err) => {
      seedPromise = null; // izinkan percobaan ulang bila gagal
      throw err;
    });
  }
  return seedPromise;
}

async function runSeed(): Promise<void> {
  if (isCloudUnavailable) {
    console.warn('[PocketBase] Seeding dilewati karena server tidak terjangkau.');
    return;
  }
  try {
    await authReady;

    const initRecord = await fetchOneRecord('settings', 'database_init');
    if (initRecord?.isSeeded) {
      // Database sudah di-seed sebelumnya
      return;
    }

    // Pengaman lintas-tab: proses seeding lain sedang berjalan
    if (initRecord?.seedingAt) {
      const startedAt = Number(initRecord.seedingAt) || 0;
      if (Date.now() - startedAt < 5 * 60 * 1000) {
        console.log('[PocketBase] Seeding sedang berjalan di instance lain - dilewati.');
        return;
      }
    }

    const existing = await fetchAllRecords('products');
    if (existing.length > 0) {
      await upsertRecord('settings', 'database_init', {
        isSeeded: true,
        seededAt: new Date().toISOString(),
      });
      return;
    }

    console.log('Seeding initial BEJO Digital Print data to PocketBase...');

    // Tandai sedang seeding (pengaman untuk tab/perangkat lain)
    await upsertRecord('settings', 'database_init', {
      isSeeded: false,
      seedingAt: Date.now(),
    });

    const seed = async (
      collection: string,
      items: Array<{ id: string } & Record<string, any>>
    ) => {
      for (const item of items) {
        const { id, ...rest } = item;
        await upsertRecord(collection, id, rest as any);
      }
    };

    await seed('products', INITIAL_PRODUCTS as any);
    await seed('product_categories', DEFAULT_PRODUCT_CATEGORIES as any);
    await seed('customer_categories', INITIAL_CATEGORIES as any);
    await seed('customers', INITIAL_CUSTOMERS as any);
    await seed('cashiers', INITIAL_CASHIERS as any);
    // Akun staf TIDAK pernah di-seed dari browser: pembuatannya butuh token
    // superuser dan password default yang ikut ter-bundle sudah dianggap bocor.
    // Server yang memproyeksikan daftar akun ke `app_users` saat menyala.
    await seed('suppliers', INITIAL_SUPPLIERS as any);
    await seed('agents', INITIAL_AGENTS as any);
    await seed(
      'transactions',
      INITIAL_TRANSACTIONS.map((tx) => ({
        ...tx,
        id: tx.id.replace(/\//g, '_'),
      })) as any
    );
    await seed('store_profiles', DEFAULT_STORE_PROFILES as any);
    await seed('spk_orders', DEFAULT_SPK_ORDERS as any);
    await seed('machines', DEFAULT_MACHINES as any);
    await upsertRecord('settings', 'store_info', DEFAULT_STORE_INFO as any);

    await upsertRecord('settings', 'database_init', {
      isSeeded: true,
      seededAt: new Date().toISOString(),
      seedingAt: 0,
    });

    console.log('Successfully seeded database with initial data!');
  } catch (e: any) {
    if (isNetworkError(e)) {
      isCloudUnavailable = true;
      console.warn('[PocketBase] Server tidak terjangkau saat seeding. Mode Lokal diaktifkan.');
      handleBackendError(e, OperationType.WRITE, 'seedDatabase');
    } else {
      console.error('Error seeding initial data to PocketBase:', e);
    }
  }
}

/**
 * Keamanan: role, akun agen, profil toko, dan agen disinkronkan ke database.
 * (Deprecated — gunakan seedDatabaseIfEmpty)
 */
export async function syncAgentSettingsToCloud(): Promise<void> {
  return;
}
