import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';
import dotenv from 'dotenv';
import { assertDevelopmentTargets } from '../server/runtimeEnvironment';

const execute = promisify(execFile);
const root = path.resolve('.development-pocketbase');
const binary = path.join(root, process.platform === 'win32' ? 'pocketbase.exe' : 'pocketbase');
const dataDir = path.join(root, 'pb_data');
const environmentFile = path.resolve('.env.development.local');
let secrets: string[] = [];

try {
  if (!['win32', 'linux'].includes(process.platform) || process.arch !== 'x64') {
    throw new Error('Pengujian database mendukung Windows/Linux x64.');
  }
  await mkdir(root, { recursive: true });
  if (!existsSync(binary)) {
    const archive = path.join(root, 'pocketbase.zip');
    const platform = process.platform === 'win32' ? 'windows' : 'linux';
    const response = await fetch(`https://github.com/pocketbase/pocketbase/releases/download/v0.28.1/pocketbase_0.28.1_${platform}_amd64.zip`);
    if (!response.ok) throw new Error(`Unduhan PocketBase ditolak: HTTP ${response.status}.`);
    await writeFile(archive, Buffer.from(await response.arrayBuffer()));
    if (process.platform === 'win32') {
      await execute('powershell', ['-NoProfile', '-Command',
        `Expand-Archive -LiteralPath '${archive.replaceAll("'", "''")}' -DestinationPath '${root.replaceAll("'", "''")}' -Force`]);
    } else {
      await execute('unzip', ['-o', archive, '-d', root]);
      await chmod(binary, 0o755);
    }
  }
  const version = await execute(binary, ['--version']);
  if (!version.stdout.includes('0.28.1')) throw new Error('Versi PocketBase pengujian tidak sesuai.');

  if (!existsSync(environmentFile)) {
    if (existsSync(path.join(dataDir, 'data.db'))) {
      throw new Error('Database sudah ada tanpa konfigurasi pengujian; tidak diubah.');
    }
    const adminPassword = randomBytes(32).toString('base64url');
    const syncPassword = randomBytes(32).toString('base64url');
    const sessionSecret = randomBytes(48).toString('base64url');
    secrets = [adminPassword, syncPassword, sessionSecret];
    await writeFile(environmentFile, [
      'APP_URL=http://127.0.0.1:3000',
      'POCKETBASE_URL=http://127.0.0.1:8090',
      'POCKETBASE_UPSTREAM=http://127.0.0.1:8090',
      'VITE_POCKETBASE_URL=http://127.0.0.1:8090',
      'PUBLIC_SITE=false',
      'PB_ADMIN_EMAIL=admin@development.bejo.local',
      `PB_ADMIN_PASSWORD=${adminPassword}`,
      'PB_SYNC_EMAIL=sync@development.bejo.local',
      `PB_SYNC_PASSWORD=${syncPassword}`,
      `APP_SESSION_SECRET=${sessionSecret}`,
      'DEV_PASSWORD_HASH=',
      '',
    ].join('\n'), { mode: 0o600 });
  }
  const env = dotenv.parse(await readFile(environmentFile));
  secrets = [env.PB_ADMIN_PASSWORD, env.PB_SYNC_PASSWORD, env.APP_SESSION_SECRET].filter(Boolean);
  assertDevelopmentTargets(env);
  if (env.POCKETBASE_URL !== 'http://127.0.0.1:8090' || !env.PB_ADMIN_EMAIL || !env.PB_ADMIN_PASSWORD) {
    throw new Error('Database pengujian harus memakai 127.0.0.1:8090 dan kredensial lokal yang terisi.');
  }
  if (!existsSync(path.join(dataDir, 'data.db'))) {
    await execute(binary, ['superuser', 'create', env.PB_ADMIN_EMAIL, env.PB_ADMIN_PASSWORD, '--dir', dataDir]);
  }

  const database = spawn(binary, ['serve', '--http=127.0.0.1:8090', '--dir', dataDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('PocketBase pengujian belum siap dalam 10 detik.')), 10000);
      database.once('error', (error) => { clearTimeout(timeout); reject(error); });
      database.once('exit', (code) => { clearTimeout(timeout); reject(new Error(`PocketBase pengujian berhenti: ${code}. Port 8090 harus kosong.`)); });
      const ready = (data: Buffer) => {
        if (data.toString().includes('Server started at http://127.0.0.1:8090')) {
          clearTimeout(timeout);
          resolve();
        }
      };
      database.stdout.on('data', ready);
      database.stderr.on('data', ready);
    });
    await execute(process.execPath, ['scripts/create-pocketbase-collections.mjs', '--harden'], {
      env: { ...process.env, ...env },
      maxBuffer: 4 * 1024 * 1024,
    });
    console.log('PocketBase pengujian siap; skema lokal terverifikasi. Tidak memakai .env production.');
    const tests = spawn(process.execPath, ['node_modules/@playwright/test/cli.js', 'test'], {
      stdio: 'inherit',
      env: { ...process.env, BEJO_REAL_DATABASE_TEST: '1' },
    });
    const [code] = await once(tests, 'exit');
    process.exitCode = Number(code ?? 1);
  } finally {
    database.kill();
    if (database.exitCode === null) await once(database, 'exit');
  }
} catch (error) {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) message = message.replaceAll(secret, '[disembunyikan]');
  console.error(message);
  process.exitCode = 1;
}
