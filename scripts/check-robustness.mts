import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { assertDevelopmentTargets, loadRuntimeEnvironment } from '../server/runtimeEnvironment';
import { registerRequestBodyLimits, requestBodyLimit } from '../server/requestBodyLimits';
import { readPendingWrites, persistPendingWrites, planPendingWrite, projectPendingCollection, projectPendingRecord, type PendingWrite } from '../src/utils/pendingWrites';
import { createRealtimeRefresh } from '../src/utils/realtimeRefresh';
import { BACKUP_DOMAINS } from '../src/utils/backupDomains';
import { observeCloudWrite, CloudWriteFailure, cloudWriteWarning } from '../src/utils/writeOutcome';

assert.doesNotThrow(() => assertDevelopmentTargets({
  POCKETBASE_UPSTREAM: 'http://127.0.0.1:8090', VITE_POCKETBASE_URL: 'http://localhost:8090',
}));
for (const value of ['https://production.example/api/pb', 'http://127.0.0.1.production.example', 'not-a-url', 'ftp://localhost']) {
  assert.throws(() => assertDevelopmentTargets({ VITE_POCKETBASE_URL: value }), /Startup/);
}

const workingDirectory = process.cwd();
const originalEnv = process.env;
const originalArgv = process.argv;
const isolatedDirectory = mkdtempSync(path.join(tmpdir(), 'bejo-development-test-'));
try {
  process.env = { NODE_ENV: 'development' };
  process.chdir(isolatedDirectory);
  writeFileSync('.env', 'APP_URL=https://production.example\nGEMINI_API_KEY=production-sentinel\n');
  writeFileSync('.env.development.local', 'VITE_POCKETBASE_URL=http://127.0.0.1:8090\n');
  loadRuntimeEnvironment();
  assert.equal(process.env.NODE_ENV, 'development');
  assert.equal(process.env.GEMINI_API_KEY, undefined, 'development tidak boleh memuat kredensial dari .env production');
  assert.equal(process.env.APP_URL, 'http://127.0.0.1:3000');
  writeFileSync('.env.development.local', 'VITE_POCKETBASE_URL=https://production.example/api/pb\n');
  delete process.env.VITE_POCKETBASE_URL;
  assert.throws(() => loadRuntimeEnvironment(), /menolak target production/);
  process.argv = ['node', path.join(isolatedDirectory, 'dist', 'server.cjs')];
  process.env = {};
  loadRuntimeEnvironment();
  assert.equal(process.env.NODE_ENV, 'production', 'service lama tanpa NODE_ENV tetap harus memuat konfigurasi production');
  assert.equal(process.env.GEMINI_API_KEY, 'production-sentinel');
  assert.equal(process.env.APP_URL, 'https://production.example');
  writeFileSync('.env.development.local', 'VITE_POCKETBASE_URL=http://127.0.0.1:8090\n');
  process.argv.push('--development');
  process.env = {};
  loadRuntimeEnvironment();
  assert.equal(process.env.NODE_ENV, 'development');
  assert.equal(process.env.GEMINI_API_KEY, undefined, 'development eksplisit pada bundle tetap tidak boleh membaca .env production');
} finally {
  process.chdir(workingDirectory);
  process.env = originalEnv;
  process.argv = originalArgv;
  rmSync(isolatedDirectory, { recursive: true });
}

let raw: string | null = null;
let full = false;
const storage = {
  getItem: () => raw,
  setItem: (_key: string, value: string) => {
    if (full) throw new Error('quota');
    raw = value;
  },
};
const entry = (id: string): PendingWrite => ({
  id, collection: 'products', docId: id, action: 'UPDATE', data: { id }, timestamp: 1,
});
const queue = Array.from({ length: 500 }, (_, i) => entry(`p${i}`));
persistPendingWrites(storage, 'queue', queue);
const original = raw;
assert.throws(() => planPendingWrite(readPendingWrites(storage, 'queue'), entry('new'), 500), /penuh/);
assert.equal(raw, original, 'batas antrean tidak boleh menghapus entri tertua');
const replacement = planPendingWrite(queue, { ...entry('p0'), id: 'revision2' }, 500);
assert.equal(replacement.length, 500);
assert.equal(replacement[0].id, 'revision2');
assert.ok(replacement.filter((item) => item.id !== queue[0].id).some((item) => item.id === 'revision2'),
  'pengiriman revisi lama tidak boleh menghapus revisi baru');
full = true;
assert.throws(() => persistPendingWrites(storage, 'queue', replacement), /quota/);
assert.equal(raw, original, 'kuota penuh tidak boleh memangkas data lama');
full = false;
raw = '{"broken":true}';
assert.throws(() => readPendingWrites(storage, 'queue'), /tidak terbaca/);
assert.equal(raw, '{"broken":true}');

const create = { ...entry('sale'), action: 'CREATE' as const };
assert.equal(planPendingWrite([create], entry('sale'), 500)[0].action, 'CREATE');
assert.equal(planPendingWrite([create], { ...entry('sale'), action: 'DELETE' }, 500)[0].action, 'DELETE');

raw = JSON.stringify([{ ...entry('invalid'), data: null }]);
assert.throws(() => readPendingWrites(storage, 'queue'), /tidak terbaca/);
const receipt = { id: 'BS2026/11/0001', price: 10 };
const pendingReceipt = { ...entry('BS2026_11_0001'), collection: 'transactions', data: { ...receipt, price: 20 } };
assert.deepEqual(projectPendingCollection('transactions', [receipt], [pendingReceipt]), [{ ...receipt, price: 20 }]);
assert.deepEqual(projectPendingCollection('transactions', [], [pendingReceipt]), [{ ...receipt, price: 20 }]);
assert.deepEqual(projectPendingCollection('transactions', [receipt], [{ ...pendingReceipt, action: 'DELETE' }]), []);
assert.deepEqual(projectPendingCollection('products', [receipt], [pendingReceipt]), [receipt]);
const singleton = { ...entry('profile'), collection: 'settings', data: { id: 'profile', name: 'Lokal' } };
assert.deepEqual(projectPendingRecord('settings', 'profile', { id: 'profile', name: 'Server' }, [singleton]), singleton.data);
assert.deepEqual(projectPendingRecord('settings', 'profile', null, [singleton]), singleton.data);
assert.equal(projectPendingRecord('settings', 'profile', singleton.data, [{ ...singleton, action: 'DELETE' }]), null);
const activeShift = { ...entry('active_shift'), collection: 'settings', data: { id: 'new-shift', cashierName: 'Kasir baru' } };
assert.deepEqual(projectPendingRecord('settings', 'active_shift', { id: 'old-shift', cashierName: 'Kasir lama' }, [activeShift]), activeShift.data);
assert.equal(projectPendingRecord('settings', 'active_shift', { id: 'old-shift' }, [{ ...activeShift, action: 'DELETE' }]), null);

let loads = 0;
let active = 0;
let maxActive = 0;
let release = () => {};
const blocked = new Promise<void>((resolve) => { release = resolve; });
const refresh = createRealtimeRefresh(async () => {
  loads++;
  active++;
  maxActive = Math.max(maxActive, active);
  if (loads === 1) await blocked;
  active--;
}, (error) => { throw error; }, 5);
refresh.start();
refresh.refetch();
refresh.refetch();
await wait(15);
assert.equal(loads, 1, 'snapshot tidak boleh berjalan bersamaan');
release();
await wait(20);
assert.equal(loads, 2, 'perubahan selama membaca wajib menarik satu snapshot susulan');
assert.equal(maxActive, 1);
refresh.stop();
refresh.refetch();
await wait(10);
assert.equal(loads, 2);
let continuousLoads = 0;
const continuous = createRealtimeRefresh(async () => { continuousLoads++; }, (error) => { throw error; }, 10);
const updates = setInterval(continuous.refetch, 2);
await wait(40);
clearInterval(updates);
continuous.stop();
assert.ok(continuousLoads > 0, 'aliran perubahan terus-menerus tidak boleh menunda pembacaan selamanya');
const refreshErrors: unknown[] = [];
const expectedError = new Error('Snapshot ditolak');
const rejectedRefresh = createRealtimeRefresh(async () => { throw expectedError; }, (error) => refreshErrors.push(error), 1);
rejectedRefresh.start();
await wait(1);
rejectedRefresh.stop();
assert.deepEqual(refreshErrors, [expectedError]);

const parseSource = (file: string) => ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const visit = (node: ts.Node, callback: (node: ts.Node) => void) => {
  callback(node);
  ts.forEachChild(node, (child) => visit(child, callback));
};
const backendSource = parseSource('src/backend/pocketbaseBackend.ts');
const channelFunctions = new Map<string, string>();
for (const statement of backendSource.statements) {
  if (!ts.isFunctionDeclaration(statement) || !statement.name) continue;
  const name = statement.name.text;
  visit(statement, (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'createSafeSubscription' &&
        node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
      channelFunctions.set(node.arguments[0].text, name);
    }
  });
}
const appSource = parseSource('src/App.tsx');
let agentAlignment: ts.VariableDeclaration | undefined;
visit(appSource, (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'syncAgentsToCustomers') {
    agentAlignment = node;
  }
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'useEffect') {
    assert.ok(!node.arguments[0]?.getText(appSource).includes('syncAgentsToCustomers('),
      'membuka aplikasi tidak boleh menjalankan penataan atau penghapusan pelanggan agen');
  }
});
assert.ok(agentAlignment);
type AlignmentCustomer = Pick<import('../src/types').Customer, 'id' | 'name' | 'phone' | 'categoryId' | 'notes'>;
let alignedCustomers: AlignmentCustomer[] = [];
const deletedCustomers: string[] = [];
const alignmentContext = {
  categories: [{ id: 'cat_agen', name: 'AGEN' }],
  setCustomers: (customers: AlignmentCustomer[]) => { alignedCustomers = customers; },
  saveStoredCustomers: () => {},
  saveCustomerCloud: () => Promise.resolve(),
  deleteCustomerCloud: (id: string) => { deletedCustomers.push(id); return Promise.resolve(); },
};
const align = runInNewContext(ts.transpileModule(`const ${agentAlignment.getText(appSource)};\nsyncAgentsToCustomers;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText, alignmentContext) as (agents: unknown[], customers: AlignmentCustomer[]) => void;
const historicalCustomers: AlignmentCustomer[] = [
  { id: 'first', name: 'Agen terdaftar', phone: '07100011', categoryId: 'cat_umum', notes: 'Catatan lama pertama' },
  { id: 'second', name: 'Pelanggan nomor sama', phone: '07100011', categoryId: 'cat_agen', notes: 'Catatan lama kedua' },
  { id: 'orphan', name: 'Agen historis', phone: '07100012', categoryId: 'cat_agen', notes: 'Riwayat harus tetap ada' },
];
align([{ id: 'agent', name: 'Agen terdaftar', phone: '07100011' }], historicalCustomers);
assert.deepEqual(Array.from(alignedCustomers, (customer) => customer.id).sort(), ['first', 'orphan', 'second']);
assert.deepEqual(deletedCustomers, [], 'nomor sama atau agen tidak terdaftar bukan izin menghapus pelanggan');
assert.equal(alignedCustomers.find((customer) => customer.id === 'second')?.notes, 'Catatan lama kedua');
assert.equal(alignedCustomers.find((customer) => customer.id === 'orphan')?.notes, 'Riwayat harus tetap ada');

const deploySource = readFileSync('deploy/deploy-vps.ps1', 'utf8');
assert.ok(deploySource.indexOf('$dataPreservation = New-DeploymentDataBackup') < deploySource.indexOf("Write-Step '1/7 Menyiapkan source"),
  'cadangan wajib mendahului penyalinan source, perubahan konfigurasi, dan hardening');
assert.equal((deploySource.match(/Assert-PbDataPreserved \$dataPreservation\.Inventory/g) || []).length, 2,
  'record lama diperiksa setelah skema dan setelah restart');
const finalizer = readFileSync('deploy/finish-deploy.ps1', 'utf8');
assert.ok(finalizer.includes('& $deployScript -SkipSourceUpdate'));
assert.ok(!finalizer.includes('--drop') && !finalizer.includes('import-original-data') && !finalizer.includes('Set-EnvValue'),
  'perintah finalisasi lama tidak boleh menghapus, mengimpor ulang, atau mengganti kredensial');
if (process.platform === 'win32') {
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'deploy\\deploy-vps.ps1', '-SelfTest'],
    { stdio: 'pipe', timeout: 60000 });
}
let persistentEffect: ts.Node | undefined;
visit(appSource, (node) => {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'useEffect' &&
      node.arguments[1] && ts.isArrayLiteralExpression(node.arguments[1]) && node.arguments[1].elements.length === 0 &&
      node.arguments[0].getText(appSource).includes('const unsubProducts = subscribeProducts(')) {
    persistentEffect = node.arguments[0];
  }
});
assert.ok(persistentEffect, 'efek langganan sepanjang sesi wajib ada');
const installed = new Map<string, string>();
const cleaned = new Set<string>();
visit(persistentEffect, (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
      ts.isCallExpression(node.initializer) && ts.isIdentifier(node.initializer.expression)) {
    installed.set(node.initializer.expression.text, node.name.text);
  }
  if (ts.isReturnStatement(node) && node.expression) {
    visit(node.expression, (cleanup) => {
      if (ts.isCallExpression(cleanup) && ts.isIdentifier(cleanup.expression)) cleaned.add(cleanup.expression.text);
    });
  }
});
for (const domain of BACKUP_DOMAINS.filter((domain) => domain.cloudWrite !== 'none')) {
  const subscriber = channelFunctions.get(domain.cloudChannel!);
  assert.ok(subscriber, `${domain.key}: kanal aman belum ada`);
  const unsubscribe = installed.get(subscriber);
  assert.ok(unsubscribe, `${domain.key}: kanal belum dipasang sepanjang sesi`);
  assert.ok(cleaned.has(unsubscribe), `${domain.key}: langganan belum dibersihkan`);
}

const clientSource = parseSource('src/lib/pocketbase.ts');
const taxSource = parseSource('src/utils/taxStorage.ts');
const taxSeeding = taxSource.statements.find((node) => ts.isVariableStatement(node) &&
  node.declarationList.declarations.some((declaration) =>
    ts.isIdentifier(declaration.name) && declaration.name.text === 'ensureTaxYearsSeeded'));
assert.ok(taxSeeding);
const seedingExports: { ensureTaxYearsSeeded?: (fromCloud?: boolean) => void } = {};
let localTaxWrites = 0;
let cloudTaxWrites = 0;
runInNewContext(ts.transpileModule(taxSeeding.getText(taxSource), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, {
  exports: seedingExports, console,
  getStoredMonthlyBillings: () => ({}), getStoredAnnualReturns: () => [],
  saveStoredMonthlyBillings: (_data: unknown, fromCloud: boolean) => {
    localTaxWrites++;
    if (!fromCloud) cloudTaxWrites++;
  },
  saveStoredAnnualReturns: () => { localTaxWrites++; },
  saveAllTaxAnnualReturnsCloud: () => { cloudTaxWrites++; return Promise.resolve(); },
});
assert.ok(seedingExports.ensureTaxYearsSeeded);
seedingExports.ensureTaxYearsSeeded(true);
assert.equal(localTaxWrites, 2);
assert.equal(cloudTaxWrites, 0, 'tahun dari server tidak boleh memantulkan billing dan draf ke server');
localTaxWrites = cloudTaxWrites = 0;
seedingExports.ensureTaxYearsSeeded(false);
assert.equal(localTaxWrites, 2);
assert.equal(cloudTaxWrites, 2, 'penambahan tahun oleh operator tetap menulis billing dan draf');

const subscribeSource = clientSource.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'subscribeRealtime');
assert.ok(subscribeSource);
const subscriptionExports: { subscribeRealtime?: typeof import('../src/lib/pocketbase').subscribeRealtime } = {};
runInNewContext(ts.transpileModule(subscribeSource.getText(clientSource), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports: subscriptionExports, console });
assert.ok(subscriptionExports.subscribeRealtime);
const subscribe = subscriptionExports.subscribeRealtime;
await assert.rejects(subscribe({ subscribe: async () => { throw new Error('Langganan ditolak'); } }, '*', () => {}).ready, /ditolak/);
let unsubscribeCalls = 0;
let install = (_unsubscribe: () => Promise<void>) => {};
const subscription = subscribe({
  subscribe: () => new Promise((resolve) => { install = resolve; }),
}, '*', () => {});
await Promise.resolve();
subscription.stop();
install(async () => { unsubscribeCalls++; });
await subscription.ready;
await Promise.resolve();
subscription.stop();
assert.equal(unsubscribeCalls, 1, 'kanal yang dihentikan sebelum siap tetap dilepas tepat sekali');

const outcomes: Array<{ serverSaved: boolean; queuedForRetry: boolean; error?: string }> = [];
const report = (outcome: typeof outcomes[number]) => outcomes.push(outcome);
assert.equal(await observeCloudWrite(async () => 'saved-id', report), 'saved-id');
assert.deepEqual(outcomes.pop(), { serverSaved: true, queuedForRetry: false });
await assert.rejects(observeCloudWrite(async () => { throw new Error('Server menolak kolom harga.'); }, report), /menolak/);
assert.equal(outcomes.at(-1)?.serverSaved, false);
assert.equal(outcomes.at(-1)?.queuedForRetry, false);
assert.match(cloudWriteWarning(outcomes.at(-1)!), /Server menolak kolom harga/);
await assert.rejects(observeCloudWrite(async () => { throw new CloudWriteFailure('Failed to fetch', true); }, report));
assert.equal(outcomes.at(-1)?.queuedForRetry, true);
await assert.rejects(observeCloudWrite(async () => { throw new Error('Failed to fetch'); }, report));
assert.equal(outcomes.at(-1)?.queuedForRetry, false, 'jaringan gagal tanpa bukti antrean tidak boleh dijanjikan kirim ulang');

const app = express();
registerRequestBodyLimits(app);
app.post('/api/auth/login', (_req, res) => res.json({ accepted: true }));
app.post('/api/invoices', (_req, res) => res.json({ accepted: true }));
app.post('/api/journal/sheets', (_req, res) => res.json({ accepted: true }));
app.post('/api/marketing/tiktok-infeed-ads/publish', (_req, res) => res.json({ accepted: true }));
app.post('/api/marketing/shopee-discovery-ads/publish', (_req, res) => res.json({ accepted: true }));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert.ok(address && typeof address !== 'string');
const base = `http://127.0.0.1:${address.port}`;
try {
  for (const route of [
    '/api/auth/login', '/api/invoices', '/api/journal/sheets',
    '/api/marketing/shopee-discovery-ads/publish', '/api/marketing/tiktok-infeed-ads/publish',
  ]) {
    const limit = requestBodyLimit(route);
    const bodyAtLimit = JSON.stringify({ value: 'x'.repeat(limit - 12) });
    assert.equal(Buffer.byteLength(bodyAtLimit), limit);
    assert.equal((await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: bodyAtLimit })).status, 200);
    const rejected = await fetch(base + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: bodyAtLimit + ' ',
    });
    assert.equal(rejected.status, 413);
    assert.equal((await rejected.json()).code, 'PAYLOAD_TOO_LARGE');
  }
  const malformed = await fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"invalid":',
  });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).code, 'INVALID_JSON');
} finally {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
console.log('Robustness OK: target lokal, antrean utuh, snapshot berurutan, seluruh domain punya kanal sepanjang sesi, dan batas HTTP terukur.');
