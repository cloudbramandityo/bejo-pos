import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import PocketBase, { type RecordModel } from 'pocketbase';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import dotenv from 'dotenv';

test.describe.configure({ mode: 'serial', timeout: 90000 });
const prefix = `rt_${randomBytes(6).toString('hex')}`;
const admin = new PocketBase('http://127.0.0.1:8090');
admin.autoCancellation(false);
const credentials: Array<{ username: string; password: string }> = [];
const authIds: string[] = [];
const directoryIds: string[] = [];
const originals: Array<{ collection: string; legacyId: string; record: RecordModel | null }> = [];
let sender: Page;
let receiver: Page;
let contexts: BrowserContext[] = [];

async function recordByLegacyId(collection: string, legacyId: string): Promise<RecordModel | null> {
  const records = await admin.collection(collection).getList(1, 1, {
    filter: admin.filter('legacyId = {:id}', { id: legacyId }),
  });
  return records.items[0] ?? null;
}

async function backend(page: Page, method: string, args: unknown[]) {
  return page.evaluate(async ({ method, args }) => {
    const modulePath = '/src/backend/pocketbaseBackend.ts';
    const api = await import(modulePath);
    await api.authReady;
    return api[method](...args);
  }, { method, args });
}

async function cachedRow(page: Page, key: string, id: string) {
  return page.evaluate(({ key, id }) => {
    const rows = JSON.parse(localStorage.getItem(key) || '[]');
    return rows.find((row: { id: string }) => row.id === id) ?? null;
  }, { key, id });
}

async function product(page: Page, id: string, name: string) {
  return page.evaluate(async ({ id, name }) => {
    const modulePath = '/src/data/initialData.ts';
    const data = await import(modulePath);
    return { ...data.INITIAL_PRODUCTS[0], id, name };
  }, { id, name });
}

test.beforeAll(async () => {
  const env = dotenv.parse(await readFile('.env.development.local'));
  await admin.collection('_superusers').authWithPassword(env.PB_ADMIN_EMAIL, env.PB_ADMIN_PASSWORD);
  if (!await recordByLegacyId('settings', 'database_init')) {
    await admin.collection('settings').create({ legacyId: 'database_init', data: { isSeeded: true } });
  }
  for (const [collection, legacyId] of [
    ['settings', 'financial_settings'], ['settings', 'ai_settings'], ['taxpayer_profile', 'primary'],
  ]) {
    originals.push({ collection, legacyId, record: await recordByLegacyId(collection, legacyId) });
  }
  for (const label of ['sender', 'receiver']) {
    const username = `${prefix}_${label}`;
    const password = `Q9${randomBytes(24).toString('base64url')}`;
    const user = await admin.collection('users').create({
      email: `${username}@staff.bejo.local`, password, passwordConfirm: password,
      name: 'Penguji langsung', username, role: 'ADMIN', isActive: true, verified: true,
    });
    authIds.push(user.id);
    const profile = {
      id: user.id, authId: user.id, username, name: 'Penguji langsung', role: 'ADMIN',
      isActive: true, mustChangePassword: false, createdAt: new Date().toISOString(),
    };
    const directory = await admin.collection('app_users').create({
      ...profile, legacyId: user.id, data: profile,
    });
    directoryIds.push(directory.id);
    credentials.push({ username, password });
  }
});

test.beforeEach(async ({ browser }) => {
  contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  const pages = await Promise.all(contexts.map((context) => context.newPage()));
  [sender, receiver] = pages;
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    await page.route('**/*', (route) => {
      const hostname = new URL(route.request().url()).hostname;
      return ['127.0.0.1', 'localhost'].includes(hostname) ? route.continue() : route.abort();
    });
    const login = await page.request.post('http://127.0.0.1:3100/api/auth/login', { data: credentials[i] });
    expect(login.status()).toBe(200);
    const result = await login.json();
    await page.addInitScript((profile) => {
      localStorage.setItem('bejo_pos_auth_user_v1', JSON.stringify(profile));
    }, result.user);
    await page.goto('http://127.0.0.1:3100/');
    await expect.poll(() => backend(page, 'getSyncStatus', []), { timeout: 30000 })
      .toMatchObject({ state: 'connected', realtimeConnected: true });
  }
});

test.afterEach(async () => {
  await Promise.all(contexts.map((context) => context.close()));
});

test.afterAll(async () => {
  const deletes: Array<Promise<unknown>> = [];
  for (const collection of ['products', 'customers', 'agents', 'settings', 'tax_annual_returns', 'reconciliation_runs', 'printing_rejects']) {
    const records = await admin.collection(collection).getFullList({
      filter: admin.filter('legacyId ~ {:prefix}', { prefix }),
    });
    deletes.push(...records.map((record) => admin.collection(collection).delete(record.id)));
  }
  for (const original of originals) {
    const current = await recordByLegacyId(original.collection, original.legacyId);
    if (original.record && current) {
      const { id, created, updated, collectionId, collectionName, expand, ...payload } = original.record;
      deletes.push(admin.collection(original.collection).update(current.id, payload));
    } else if (!original.record && current) {
      deletes.push(admin.collection(original.collection).delete(current.id));
    }
  }
  deletes.push(...directoryIds.map((id) => admin.collection('app_users').delete(id)));
  deletes.push(...authIds.map((id) => admin.collection('users').delete(id)));
  const results = await Promise.allSettled(deletes);
  const failures = results.filter((result) => result.status === 'rejected');
  expect(failures, 'Seluruh data pengujian harus dibersihkan atau nilai awal dipulihkan').toHaveLength(0);
});

test('buat, ubah dan hapus muncul di sesi lain tanpa refresh', async () => {
  const id = `${prefix}_product`;
  const value = await product(sender, id, 'Produk langsung');
  const started = Date.now();
  await backend(sender, 'saveProductCloud', [value]);
  await expect.poll(() => cachedRow(receiver, 'bejo_pos_products_v1', id), { timeout: 5000 })
    .toMatchObject({ id, name: 'Produk langsung' });
  expect(Date.now() - started).toBeLessThan(5000);
  expect((await recordByLegacyId('products', id))?.data.id).toBe(id);
  await backend(sender, 'saveProductCloud', [{ ...value, name: 'Produk diubah' }]);
  await expect.poll(() => cachedRow(receiver, 'bejo_pos_products_v1', id), { timeout: 5000 })
    .toMatchObject({ name: 'Produk diubah' });
  await backend(sender, 'deleteProductCloud', [id]);
  await expect.poll(() => cachedRow(receiver, 'bejo_pos_products_v1', id), { timeout: 5000 }).toBeNull();
});

test('pelanggan historis dan agen tidak disembunyikan atau dihapus saat aplikasi dibuka ulang', async () => {
  const customerIds = ['first', 'same_phone', 'historical'].map((suffix) => `${prefix}_${suffix}`);
  for (let i = 0; i < customerIds.length; i++) {
    const value = {
      id: customerIds[i], name: i === 0 ? `${prefix} Dewi Lestari` : `${prefix} Pelanggan ${i}`,
      phone: i < 2 ? '07100011' : '07100012', categoryId: 'cat_agen',
      notes: `Catatan lama ${i}`, createdAt: '2026-01-01', totalSpent: 100 + i, transactionCount: 2,
    };
    const { id, ...payload } = value;
    await admin.collection('customers').create({ ...payload, legacyId: id, data: value });
  }
  const agent = { id: `${prefix}_agent`, name: `${prefix} Studio Kreasi`, phone: '07100011', createdAt: '2026-01-01' };
  const { id: agentId, ...agentPayload } = agent;
  await admin.collection('agents').create({ ...agentPayload, legacyId: agentId, data: agent });
  await receiver.reload();
  for (let i = 0; i < customerIds.length; i++) {
    await expect.poll(() => cachedRow(receiver, 'bejo_pos_customers_v1', customerIds[i]), { timeout: 10000 })
      .toMatchObject({ id: customerIds[i], notes: `Catatan lama ${i}`, totalSpent: 100 + i });
    expect(await recordByLegacyId('customers', customerIds[i])).not.toBeNull();
  }
  await expect.poll(() => cachedRow(receiver, 'bejo_pos_agents_v1', agent.id), { timeout: 10000 })
    .toMatchObject({ id: agent.id, name: agent.name });
});

test('cadangan Windows menyimpan database, password akun, lampiran dan berkas runtime sebelum hardening', async () => {
  test.skip(process.platform !== 'win32', 'Jalur deploy Windows diuji pada Windows.');
  test.setTimeout(180000);
  const env = dotenv.parse(await readFile('.env.development.local'));
  const fixtureDir = mkdtempSync(path.join(tmpdir(), 'bejo-native-backup-'));
  const fixtureApp = path.join(fixtureDir, 'app');
  const backupRoot = path.join(fixtureDir, 'backups');
  const restoreDir = path.join(fixtureDir, 'restored');
  mkdirSync(path.join(fixtureApp, 'data'), { recursive: true });
  writeFileSync(path.join(fixtureApp, '.env'), 'TEST_CONFIGURATION=preserved\n');
  writeFileSync(path.join(fixtureApp, 'data', 'identity.json'), '{"website":"https://fixture.example"}');
  const collection = await admin.collections.create({
    name: `${prefix}_backup`, type: 'base',
    fields: [
      { name: 'payload', type: 'json', maxSize: 5000000 },
      { name: 'attachment', type: 'file', maxSelect: 1, maxSize: 1000000 },
    ],
  });
  const backupPrefix = `deploy_test_${prefix}_`;
  try {
    const value = { savedAmount: 12345, notes: 'Isian lama tetap utuh', nested: { years: [2022, 2028] } };
    const fixture = await admin.collection(collection.name).create({
      payload: value, attachment: new File(['Lampiran lama'], 'proof.txt', { type: 'text/plain' }),
    });
    await admin.backups.create(`${backupPrefix}previous.zip`);
    const liveDb = new DatabaseSync(path.resolve('.development-pocketbase', 'pb_data', 'data.db'), { readOnly: true });
    let passwordBefore: unknown;
    try {
      passwordBefore = liveDb.prepare('SELECT password FROM users WHERE id = ?').get(authIds[0])?.password;
      expect(passwordBefore).toBeTruthy();
    } finally { liveDb.close(); }
    const command = `
$ErrorActionPreference = 'Stop'
$env:PSModulePath = (Join-Path $PSHOME 'Modules') + ';' + [Environment]::GetEnvironmentVariable('PSModulePath', 'Machine')
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $env:REPOSITORY 'deploy\\deploy-vps.ps1'), [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'Skrip deploy tidak terbaca.' }
$names = @('Get-PbSuperToken','Get-PbDataInventory','Assert-PbDataPreserved','Write-PbInventorySummary','Test-PbBackupArchive','New-DeploymentDataBackup')
foreach ($definition in $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $names -contains $node.Name }, $true)) { Invoke-Expression $definition.Extent.Text }
function Get-EnvValue([string]$Path, [string]$Key) { return [Environment]::GetEnvironmentVariable($Key) }
$Stamp = 'test_' + $env:FIXTURE_PREFIX + '_' + (Get-Date -Format 'yyyyMMdd-HHmmss')
$backup = New-DeploymentDataBackup $env:FIXTURE_APP $env:FIXTURE_BACKUPS (Join-Path $env:FIXTURE_APP '.env')
Assert-PbDataPreserved $backup.Inventory (Get-PbDataInventory $backup.BaseUrl $backup.Token)
@{ directory = $backup.Directory } | ConvertTo-Json -Compress
`;
    const result = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 120000,
      env: {
        ...process.env, REPOSITORY: process.cwd(), FIXTURE_APP: fixtureApp, FIXTURE_BACKUPS: backupRoot, FIXTURE_PREFIX: prefix,
        POCKETBASE_UPSTREAM: 'http://127.0.0.1:8090', PB_ADMIN_EMAIL: env.PB_ADMIN_EMAIL, PB_ADMIN_PASSWORD: env.PB_ADMIN_PASSWORD,
      },
    });
    const { directory } = JSON.parse(result.trim()) as { directory: string };
    const checksums = JSON.parse(readFileSync(path.join(directory, 'checksums.json'), 'utf8')) as Array<{ file: string; sha256: string }>;
    expect(checksums.length).toBeGreaterThanOrEqual(4);
    for (const checksum of checksums) expect(checksum.sha256).toMatch(/^[A-F0-9]{64}$/);
    expect(readFileSync(path.join(directory, 'data', 'identity.json'), 'utf8'))
      .toBe('{"website":"https://fixture.example"}');
    expect(readFileSync(path.join(directory, 'environment.dpapi')).equals(readFileSync(path.join(fixtureApp, '.env')))).toBe(false);
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:BACKUP_ZIP, $env:RESTORE_DIR)'], {
      env: { ...process.env, BACKUP_ZIP: path.join(directory, 'pocketbase.zip'), RESTORE_DIR: restoreDir }, timeout: 30000,
    });
    const recoveredDb = new DatabaseSync(path.join(restoreDir, 'data.db'), { readOnly: true });
    try {
      expect(recoveredDb.prepare('PRAGMA quick_check').get()).toMatchObject({ quick_check: 'ok' });
      expect(recoveredDb.prepare('SELECT password FROM users WHERE id = ?').get(authIds[0])?.password).toBe(passwordBefore);
      const saved = recoveredDb.prepare(`SELECT payload FROM "${collection.name}" WHERE id = ?`).get(fixture.id);
      expect(JSON.parse(String(saved?.payload))).toEqual(value);
    } finally { recoveredDb.close(); }
    expect(readFileSync(path.join(restoreDir, 'storage', collection.id, fixture.id, fixture.attachment), 'utf8'))
      .toBe('Lampiran lama');
    execFileSync(process.execPath, ['scripts/create-pocketbase-collections.mjs', '--harden'], {
      env: { ...process.env, POCKETBASE_URL: 'http://127.0.0.1:8090', PB_ADMIN_EMAIL: env.PB_ADMIN_EMAIL, PB_ADMIN_PASSWORD: env.PB_ADMIN_PASSWORD },
      timeout: 60000, stdio: 'pipe',
    });
    expect((await admin.collection(collection.name).getOne(fixture.id)).payload).toEqual(value);
    const login = new PocketBase('http://127.0.0.1:8090');
    expect((await login.collection('users').authWithPassword(credentials[0].username + '@staff.bejo.local', credentials[0].password)).record.id)
      .toBe(authIds[0]);
  } finally {
    try {
      const backups = await admin.backups.getFullList();
      const cleanup = await Promise.allSettled([
        ...backups.filter((backup) => backup.key.startsWith(backupPrefix)).map((backup) => admin.backups.delete(backup.key)),
        admin.collections.delete(collection.id),
      ]);
      expect(cleanup.filter((result) => result.status === 'rejected'), 'Lampiran, koleksi dan cadangan pengujian harus dibersihkan').toHaveLength(0);
    } finally { rmSync(fixtureDir, { recursive: true, force: true }); }
  }
});

test('pengaturan usaha dan penyesuaian dua pelanggan tidak saling menimpa', async () => {
  await sender.evaluate(async () => {
    const financialPath = '/src/utils/financialStorage.ts';
    const financial = await import(financialPath);
    financial.saveStoredFinancialSettings({ ...financial.getStoredFinancialSettings(), notes: 'Catatan langsung' });
    const storagePath = '/src/utils/storage.ts';
    const storage = await import(storagePath);
    storage.saveStoredAiSettings({ ...storage.getStoredAiSettings(), customCallName: 'Penguji langsung' });
  });
  await expect.poll(() => receiver.evaluate(() => JSON.parse(localStorage.getItem('bejo_laporan_keuangan_settings_v1') || '{}').notes))
    .toBe('Catatan langsung');
  await expect.poll(() => receiver.evaluate(() => JSON.parse(localStorage.getItem('bejo_ai_settings') || '{}').customCallName))
    .toBe('Penguji langsung');
  const a = `${prefix}_customer_a`;
  const b = `${prefix}_customer_b`;
  const change = (page: Page, customerId: string, adjustment: number) => page.evaluate(async ({ customerId, adjustment }) => {
    const modulePath = '/src/utils/openAccountStorage.ts';
    const storage = await import(modulePath);
    storage.updateOpenAccountConfigForCustomer(customerId, { adjustment, notes: 'Catatan tagihan' });
  }, { customerId, adjustment });
  await Promise.all([change(sender, a, 1200), change(receiver, b, -300)]);
  for (const page of [sender, receiver]) {
    await expect.poll(() => page.evaluate(({ a, b }) => {
      const configs = JSON.parse(localStorage.getItem('bejo_open_account_configs') || '{}');
      return [configs[a]?.adjustment, configs[b]?.adjustment];
    }, { a, b })).toEqual([1200, -300]);
  }
  await sender.evaluate(async (customerId) => {
    const modulePath = '/src/utils/openAccountStorage.ts';
    const storage = await import(modulePath);
    storage.clearOpenAccountConfigForCustomer(customerId);
  }, a);
  await expect.poll(() => receiver.evaluate(({ a, b }) => {
    const configs = JSON.parse(localStorage.getItem('bejo_open_account_configs') || '{}');
    return [configs[a] ?? null, configs[b]?.adjustment];
  }, { a, b })).toEqual([null, -300]);
});

test('profil pajak langsung tersedia walau tab Pajak belum dibuka', async () => {
  await sender.evaluate(async () => {
    const modulePath = '/src/utils/taxStorage.ts';
    const storage = await import(modulePath);
    storage.saveStoredTaxpayerProfile({ ...storage.getDefaultTaxpayerProfile(), fullName: 'Wajib pajak pengujian' });
  });
  await expect.poll(() => receiver.evaluate(() => JSON.parse(localStorage.getItem('bejo_taxpayer_profile') || '{}').fullName),
    { timeout: 5000 }).toBe('Wajib pajak pengujian');
});

test('laporan pajak dan hapusnya diterima tanpa membuka tabnya', async () => {
  const id = `${prefix}_annual`;
  const value = await sender.evaluate(async (id) => {
    const modulePath = '/src/utils/taxStorage.ts';
    const storage = await import(modulePath);
    return { ...storage.createInitialTaxReturn(2026), id };
  }, id);
  await backend(sender, 'saveTaxAnnualReturnCloud', [value]);
  await expect.poll(() => cachedRow(receiver, 'bejo_annual_tax_returns', id), { timeout: 5000 })
    .toMatchObject({ id, taxYear: 2026 });
  const record = await recordByLegacyId('tax_annual_returns', id);
  expect(record).not.toBeNull();
  await admin.collection('tax_annual_returns').delete(record!.id);
  await expect.poll(() => cachedRow(receiver, 'bejo_annual_tax_returns', id), { timeout: 5000 }).toBeNull();
});

test('direktori staf ikut berubah dan tidak memuat akun pengiriman server', async () => {
  const directory = await admin.collection('app_users').getOne(directoryIds[0]);
  await admin.collection('app_users').update(directory.id, {
    name: 'Nama staf diperbarui', data: { ...directory.data, name: 'Nama staf diperbarui' },
  });
  await expect.poll(() => cachedRow(receiver, 'bejo_pos_users_v1', authIds[0]), { timeout: 5000 })
    .toMatchObject({ name: 'Nama staf diperbarui' });
  await expect.poll(() => sender.evaluate(() => JSON.parse(localStorage.getItem('bejo_pos_auth_user_v1') || '{}').name),
    { timeout: 5000 }).toBe('Nama staf diperbarui');
  const env = dotenv.parse(await readFile('.env.development.local'));
  const sync = await admin.collection('users').getFirstListItem(admin.filter('email = {:email}', { email: env.PB_SYNC_EMAIL }));
  const entries = await admin.collection('app_users').getList(1, 1, {
    filter: admin.filter('authId = {:id}', { id: sync.id }),
  });
  expect(entries.totalItems).toBe(0);
});

test('putus dan pulih jaringan mempertahankan perubahan lokal lalu mengirimnya', async () => {
  const id = `${prefix}_offline`;
  const local = await product(sender, id, 'Perubahan lokal');
  await contexts[0].setOffline(true);
  const queued = await sender.evaluate(async (value) => {
    const storagePath = '/src/utils/storage.ts';
    const storage = await import(storagePath);
    storage.saveStoredProducts([...storage.getStoredProducts(), value]);
    const modulePath = '/src/backend/pocketbaseBackend.ts';
    const api = await import(modulePath);
    try {
      await api.saveProductCloud(value);
      return false;
    } catch (error) {
      return api.isWriteQueuedForRetry(error);
    }
  }, local);
  expect(queued).toBe(true);
  await backend(receiver, 'saveProductCloud', [{ ...local, name: 'Versi server saat putus' }]);
  await contexts[0].setOffline(false);
  await sender.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => recordByLegacyId('products', id), { timeout: 30000 })
    .toMatchObject({ data: { id, name: 'Perubahan lokal' } });
  await expect.poll(() => cachedRow(receiver, 'bejo_pos_products_v1', id), { timeout: 5000 })
    .toMatchObject({ name: 'Perubahan lokal' });
  await expect.poll(() => sender.evaluate(() => JSON.parse(localStorage.getItem('bejo_pos_outbox_queue_v1') || '[]').length),
    { timeout: 10000 }).toBe(0);
});
