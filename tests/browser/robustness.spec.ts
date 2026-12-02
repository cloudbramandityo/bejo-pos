import { test, expect, type Page } from '@playwright/test';

async function stubServices(page: Page, authenticated = false, role: 'SPK' | 'ADMIN' = 'SPK') {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'EventSource', { value: class extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSED = 2;
      readyState = 1;
      constructor(_url: string) {
        super();
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('PB_CONNECT', {
          data: JSON.stringify({ clientId: 'mock-realtime' }),
        })));
      }
      close() { this.readyState = 2; }
    } });
  });
  const user = { id: 'test_spk', username: 'test_spk', name: 'Penguji', role, isActive: true };
  if (authenticated) {
    await page.addInitScript((profile) => {
      localStorage.setItem('bejo_pos_auth_user_v1', JSON.stringify(profile));
    }, user);
  }
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) {
      await route.abort();
      return;
    }
    const json = async (body: unknown, status = 200) => route.fulfill({
      status, json: body, headers: { 'Access-Control-Allow-Origin': '*' },
    });
    if (url.port === '8090') {
      if (url.pathname === '/api/realtime' && route.request().method() === 'POST') {
        await route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*' } });
      } else if (url.pathname.includes('/auth-refresh')) {
        await json({ token: token(), record: { id: 'test_sync' } });
      } else if (route.request().method() === 'GET') {
        await json({ page: 1, perPage: 500, totalItems: 0, totalPages: 0, items: [] });
      } else {
        await json({ status: 400, message: 'Harga ditolak untuk pengujian.', data: {} }, 400);
      }
      return;
    }
    if (url.pathname === '/api/auth/me') await json({ success: true, authenticated, user: authenticated ? user : null });
    else if (url.pathname === '/api/auth/mode') await json({ success: true, publicSite: true, mode: 'public' });
    else if (url.pathname === '/api/auth/login') await json({ success: false, error: 'Login ditolak.', code: 'INVALID_CREDENTIALS' }, 401);
    else if (url.pathname === '/api/pocketbase/session') await json({ token: token(), record: { id: 'test_sync' } });
    else if (url.pathname === '/api/landing/published') await json({ published: false });
    else if (url.pathname === '/api/branding') await json({ success: false });
    else if (url.pathname.startsWith('/api/')) await json({ success: false }, 503);
    else await route.continue();
  });
}

function token() {
  return `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.test`;
}

test('form aset menerima tanggal lampau dan melaporkan penolakan server', async ({ page }) => {
  await stubServices(page, true, 'ADMIN');
  let status = 400;
  let submitted: Record<string, unknown> | null = null;
  await page.route('**/api/fixed-assets', async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({
      status,
      json: status === 400 ? { success: false, error: 'Isian aset ditolak.' } : { success: true, asset: { ...submitted, id: 'asset_test' } },
    });
  });
  await page.route('http://127.0.0.1:8090/api/collections/settings/records**', (route) => {
    if (route.request().method() !== 'GET' ||
        !new URL(route.request().url()).searchParams.get('filter')?.includes('active_shift')) return route.fallback();
    return route.fulfill({ json: { page: 1, totalItems: 1, totalPages: 1, items: [{
      id: 'mockshiftrecord', legacyId: 'active_shift',
      data: { id: 'mock-shift', cashierName: 'Penguji', storeName: 'Toko pengujian',
        startTime: new Date().toISOString(), startingCash: 0, status: 'OPEN',
        totalCashSales: 0, totalTransferSales: 0, totalQrisSales: 0, transactionCount: 0 },
    }] }, headers: { 'Access-Control-Allow-Origin': '*' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Stok', exact: true }).click();
  await page.getByRole('button', { name: 'Penambahan Aset' }).click();
  await page.getByLabel('Kode / Nomor Seri Aset').fill('MESIN-MANUAL');
  await page.getByLabel('Nama Aset / Mesin').fill('Mesin Laminasi');
  await page.getByLabel('Kategori Aset').selectOption({ label: 'Mesin Finishing' });
  await page.getByLabel('Merek / Tipe').fill('Model manual');
  await page.getByLabel('Jumlah / Qty').fill('2');
  await page.getByLabel('Harga Beli Satuan').fill('500000');
  await page.getByLabel('Tanggal Pembelian').fill('2020-02-29');
  await page.getByLabel('Kondisi Aset').selectOption({ label: 'Bekas / Second' });
  await page.getByLabel('Lokasi Penempatan').fill('Area Produksi');
  const file = page.getByLabel('Foto Aset');
  await file.setInputFiles({ name: 'besar.png', mimeType: 'image/png', buffer: Buffer.alloc(2 * 1024 * 1024 + 1) });
  await expect(page.getByRole('alert')).toContainText('maksimal 2 MB');
  await file.setInputFiles({
    name: 'foto.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=', 'base64'),
  });
  await expect(page.getByAltText('Pratinjau foto aset')).toBeVisible();
  await page.getByRole('button', { name: 'Simpan Aset' }).click();
  await expect(page.getByRole('alert')).toContainText('Isian aset ditolak.');
  await expect(page.getByLabel('Nama Aset / Mesin')).toHaveValue('Mesin Laminasi');
  expect(submitted).toMatchObject({
    code: 'MESIN-MANUAL', name: 'Mesin Laminasi', quantity: 2, unitPrice: 500000,
    purchaseDate: '2020-02-29',
  });
  status = 200;
  await page.getByRole('button', { name: 'Simpan Aset' }).click();
  await expect(page.getByRole('status')).toContainText('Aset berhasil disimpan.');
  await expect(page.getByLabel('Nama Aset / Mesin')).toHaveValue('');
});

test('laporan aset menampilkan daftar dan grafik sesuai rentang', async ({ page }) => {
  await stubServices(page, true, 'ADMIN');
  await page.route('http://127.0.0.1:8090/api/collections/settings/records**', (route) => {
    if (route.request().method() !== 'GET' ||
        !new URL(route.request().url()).searchParams.get('filter')?.includes('active_shift')) return route.fallback();
    return route.fulfill({ json: { page: 1, totalItems: 1, totalPages: 1, items: [{
      id: 'mockshiftrecord', legacyId: 'active_shift',
      data: { id: 'mock-shift', cashierName: 'Penguji', storeName: 'Toko pengujian',
        startTime: new Date().toISOString(), startingCash: 0, status: 'OPEN',
        totalCashSales: 0, totalTransferSales: 0, totalQrisSales: 0, transactionCount: 0 },
    }] }, headers: { 'Access-Control-Allow-Origin': '*' } });
  });
  await page.route('http://127.0.0.1:8090/api/collections/fixed_assets/records**', (route) =>
    route.fulfill({ json: { page: 1, perPage: 500, totalItems: 2, totalPages: 1, items: [
      { id: 'assetrecord1', legacyId: 'asset1', data: { id: 'asset1', code: 'A1', name: 'Mesin Lama', category: 'Mesin Finishing', brand: 'A', quantity: 1, unitPrice: 100, purchaseDate: '2021-01-01', condition: 'Baru', location: 'Produksi', notes: '' } },
      { id: 'assetrecord2', legacyId: 'asset2', data: { id: 'asset2', code: 'A2', name: 'Mesin Baru', category: 'Mesin Finishing', brand: 'B', quantity: 2, unitPrice: 500, purchaseDate: '2022-02-01', condition: 'Baru', location: 'Produksi', notes: '' } },
    ] }, headers: { 'Access-Control-Allow-Origin': '*' } }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Laporan', exact: true }).click();
  await page.getByRole('button', { name: 'Laporan Aset', exact: true }).click();
  await expect(page.getByText('Mesin Lama')).toBeVisible();
  await expect(page.getByText('Mesin Baru')).toBeVisible();
  await page.getByLabel('Tanggal awal').fill('2022-02-01');
  await page.getByLabel('Tanggal akhir').fill('2022-02-01');
  await expect(page.getByText('Mesin Lama')).toHaveCount(0);
  await expect(page.getByText('Mesin Baru')).toBeVisible();
  await expect(page.getByText(/Jumlah pembelian berjalan/)).toContainText('1.000');
  await expect(page.getByRole('img', { name: 'Grafik nilai pembelian aset selama rentang yang dipilih' })).toBeVisible();
  await page.getByLabel('Tanggal awal').fill('2022-03-01');
  await expect(page.getByRole('alert')).toContainText('Tanggal awal tidak boleh setelah tanggal akhir');
});

test('login ditolak tetap di halaman login', async ({ page }) => {
  let databaseWrites = 0;
  page.on('request', (request) => {
    if (request.url().includes(':8090/api/collections/') && request.method() !== 'GET') databaseWrites++;
  });
  await stubServices(page);
  await page.goto('/');
  await page.getByPlaceholder('Masukkan username').fill('penguji');
  await page.getByPlaceholder('Masukkan password').fill('input-pengujian');
  await page.locator('form button[type="submit"]').click();
  await expect(page.getByText('Username atau Password salah! Periksa kembali data login Anda.')).toBeVisible();
  await expect(page.getByPlaceholder('Masukkan username')).toBeVisible();
  await page.evaluate(async () => {
    const modulePath = '/src/backend/pocketbaseBackend.ts';
    const api = await import(modulePath);
    await api.seedDatabaseIfEmpty();
  });
  expect(databaseWrites, 'pengunjung tanpa sesi tidak boleh menulis data awal').toBe(0);
});

test('pembaruan laporan pajak tidak memicu penyimpanan berulang', async ({ page }) => {
  await stubServices(page, true, 'ADMIN');
  await page.route('http://127.0.0.1:8090/api/collections/settings/records**', (route) => {
    if (route.request().method() !== 'GET' ||
        !new URL(route.request().url()).searchParams.get('filter')?.includes('active_shift')) return route.fallback();
    return route.fulfill({ json: { page: 1, totalItems: 1, totalPages: 1, items: [{
      id: 'mockshiftrecord', legacyId: 'active_shift',
      data: { id: 'mock-shift', cashierName: 'Penguji', storeName: 'Toko pengujian',
        startTime: new Date().toISOString(), startingCash: 0, status: 'OPEN',
        totalCashSales: 0, totalTransferSales: 0, totalQrisSales: 0, transactionCount: 0 },
    }] }, headers: { 'Access-Control-Allow-Origin': '*' } });
  });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await page.getByRole('button', { name: 'Pajak', exact: true }).click();
  await expect(page.getByText('1. Dashboard Pajak', { exact: true })).toBeVisible();
  const dispatches = await page.evaluate(async () => {
    const modulePath = '/src/utils/taxStorage.ts';
    const storage = await import(modulePath);
    const original = window.dispatchEvent;
    let count = 0;
    window.dispatchEvent = function (event: Event) {
      if (event.type === 'bejo_annual_tax_returns_updated') count++;
      return original.call(this, event);
    };
    try {
      storage.saveStoredAnnualReturns([storage.createInitialTaxReturn(2026)]);
      return count;
    } finally {
      window.dispatchEvent = original;
    }
  });
  expect(dispatches).toBe(1);
  await expect(page.getByText('1. Dashboard Pajak', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('penolakan simpan terlihat oleh staf dan tidak diklaim berhasil', async ({ page }) => {
  await stubServices(page, true);
  await page.goto('/');
  await expect(page.getByText('Penguji', { exact: true }).first()).toBeVisible();
  const result = await page.evaluate(async () => {
    const modulePath = '/src/backend/pocketbaseBackend.ts';
    const backend = await import(modulePath);
    await backend.authReady;
    try {
      await backend.saveProductCloud({ id: 'test_product', name: 'Produk pengujian', price: 1000, stock: 1 });
      return { serverSaved: true };
    } catch (error) {
      return { serverSaved: false, queued: backend.isWriteQueuedForRetry(error) };
    }
  });
  expect(result).toEqual({ serverSaved: false, queued: false });
  await expect(page.getByRole('alert').filter({ hasText: 'Perubahan belum terkirim ke server.' })).toBeVisible();
});

test('penjualan offline masuk antrean sebelum menjanjikan kirim ulang', async ({ page }) => {
  await stubServices(page, true);
  await page.route('http://127.0.0.1:8090/**', (route) => route.abort('failed'));
  await page.goto('/');
  await expect(page.getByText('Penguji', { exact: true }).first()).toBeVisible();
  const result = await page.evaluate(async () => {
    const modulePath = '/src/backend/pocketbaseBackend.ts';
    const backend = await import(modulePath);
    await backend.authReady;
    try {
      await backend.saveTransactionCloud({
        id: 'BS2026/11/9001', items: [], total: 1000, timestamp: 1,
        date: '01/11/26', time: '12:00:00',
      });
      return { serverSaved: true };
    } catch (error) {
      const queue = JSON.parse(localStorage.getItem('bejo_pos_outbox_queue_v1') || '[]')
        .filter((item: { collection: string; docId: string }) => item.collection === 'transactions' && item.docId === 'BS2026_11_9001');
      return { serverSaved: false, queued: backend.isWriteQueuedForRetry(error), action: queue[0]?.action, count: queue.length };
    }
  });
  expect(result).toEqual({ serverSaved: false, queued: true, action: 'CREATE', count: 1 });
});

test('antrean penuh tidak menghapus perubahan lama', async ({ page }) => {
  await stubServices(page, true);
  await page.route('http://127.0.0.1:8090/**', (route) => route.abort('failed'));
  await page.goto('/');
  await expect(page.getByText('Penguji', { exact: true }).first()).toBeVisible();
  const result = await page.evaluate(async () => {
    const modulePath = '/src/backend/pocketbaseBackend.ts';
    const backend = await import(modulePath);
    await backend.authReady;
    const old = Array.from({ length: 500 }, (_, i) => ({
      id: `old${i}`, collection: 'products', docId: `old${i}`, action: 'UPDATE', data: { id: `old${i}` }, timestamp: 1,
    }));
    const before = JSON.stringify(old);
    localStorage.setItem('bejo_pos_outbox_queue_v1', before);
    try {
      await backend.saveTransactionCloud({ id: 'BS2026/11/9002', items: [], total: 1000, timestamp: 1 });
      return { serverSaved: true };
    } catch (error) {
      return {
        serverSaved: false, queued: backend.isWriteQueuedForRetry(error),
        unchanged: localStorage.getItem('bejo_pos_outbox_queue_v1') === before,
      };
    }
  });
  expect(result).toEqual({ serverSaved: false, queued: false, unchanged: true });
  await expect(page.getByRole('alert').filter({ hasText: 'Antrean kirim penuh.' })).toBeVisible();
});

test('penolakan antrean tetap disimpan dengan alasannya', async ({ page }) => {
  await stubServices(page, true);
  await page.route('http://127.0.0.1:8090/api/collections/products/records', (route) => {
    if (route.request().method() === 'POST' && route.request().postDataJSON()?.data?.id === 'accepted') {
      return route.fulfill({ status: 201, json: { id: 'acceptedrecord', ...route.request().postDataJSON() } });
    }
    return route.fallback();
  });
  await page.goto('/');
  await expect(page.getByText('Penguji', { exact: true }).first()).toBeVisible();
  const result = await page.evaluate(async () => {
    const modulePath = '/src/backend/pocketbaseBackend.ts';
    const backend = await import(modulePath);
    await backend.authReady;
    localStorage.setItem('bejo_pos_outbox_queue_v1', JSON.stringify([
      { id: 'rejected', collection: 'products', docId: 'rejected', action: 'UPDATE',
        data: { id: 'rejected', name: 'Produk pengujian' }, timestamp: 1 },
      { id: 'accepted', collection: 'products', docId: 'accepted', action: 'UPDATE',
        data: { id: 'accepted', name: 'Produk diterima' }, timestamp: 2 },
    ]));
    const flushed = await backend.flushPendingWrites();
    const queue = JSON.parse(localStorage.getItem('bejo_pos_outbox_queue_v1') || '[]');
    return { count: queue.length, id: queue[0]?.id, reason: queue[0]?.rejectedReason, flushed };
  });
  expect(result.count).toBe(1);
  expect(result.id).toBe('rejected');
  expect(result.reason).toContain('Harga ditolak');
  expect(result.flushed).toBe(1);
  await page.reload();
  await expect(page.getByRole('alert').filter({ hasText: 'Harga ditolak' })).toBeVisible();
});

test('jawaban revisi lama tidak menghapus revisi antrean yang lebih baru', async ({ page }) => {
  await stubServices(page, true);
  let release!: () => void;
  let arrived!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const requestArrived = new Promise<void>((resolve) => { arrived = resolve; });
  await page.route('http://127.0.0.1:8090/api/collections/products/records', async (route) => {
    if (route.request().method() === 'POST' && route.request().postDataJSON()?.data?.id === 'inflight') {
      arrived();
      await barrier;
      await route.fulfill({ status: 201, json: { id: 'inflightrecord', ...route.request().postDataJSON() } });
    } else {
      await route.fallback();
    }
  });
  await page.goto('/');
  await expect(page.getByText('Penguji', { exact: true }).first()).toBeVisible();
  await page.evaluate(async () => {
    const modulePath = '/src/backend/pocketbaseBackend.ts';
    const backend = await import(modulePath);
    await backend.authReady;
    localStorage.setItem('bejo_pos_outbox_queue_v1', JSON.stringify([{
      id: 'old-revision', collection: 'products', docId: 'inflight', action: 'UPDATE',
      data: { id: 'inflight', name: 'Lama' }, timestamp: 1,
    }]));
    Reflect.set(window, 'flushForTest', backend.flushPendingWrites());
  });
  try {
    await requestArrived;
    await page.evaluate(() => localStorage.setItem('bejo_pos_outbox_queue_v1', JSON.stringify([{
      id: 'new-revision', collection: 'products', docId: 'inflight', action: 'UPDATE',
      data: { id: 'inflight', name: 'Baru' }, timestamp: 2,
    }])));
  } finally {
    release();
  }
  const remaining = await page.evaluate(async () => {
    await Reflect.get(window, 'flushForTest');
    return JSON.parse(localStorage.getItem('bejo_pos_outbox_queue_v1') || '[]');
  });
  expect(remaining).toEqual([{
    id: 'new-revision', collection: 'products', docId: 'inflight', action: 'UPDATE',
    data: { id: 'inflight', name: 'Baru' }, timestamp: 2,
  }]);
});
