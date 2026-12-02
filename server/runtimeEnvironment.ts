import dotenv from 'dotenv';
import path from 'node:path';

export function assertDevelopmentTargets(env: NodeJS.ProcessEnv): void {
  for (const key of ['APP_URL', 'POCKETBASE_UPSTREAM', 'POCKETBASE_URL', 'VITE_POCKETBASE_URL']) {
    const value = env[key]?.trim();
    if (!value) continue;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`[Startup] ${key} harus berupa URL lokal yang sah.`);
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password
    ) {
      throw new Error(`[Startup] ${key} bukan target lokal. Mode pengembangan menolak target production.`);
    }
  }
}

export function loadRuntimeEnvironment(): void {
  const compiledServer = path.basename(process.argv[1] || '') === 'server.cjs';
  const development = process.argv.includes('--development') ||
    (!compiledServer && !process.argv.includes('--production') && process.env.NODE_ENV !== 'production');
  if (development) {
    // Tidak membaca .env production, termasuk saat npm run dev dijalankan di VPS.
    dotenv.config({ path: path.resolve('.env.development.local'), quiet: true });
    process.env.NODE_ENV = 'development';
    process.env.APP_URL ||= 'http://127.0.0.1:3000';
    process.env.POCKETBASE_UPSTREAM ||= 'http://127.0.0.1:8090';
    process.env.VITE_POCKETBASE_URL ||= 'http://127.0.0.1:8090';
    assertDevelopmentTargets(process.env);
  } else {
    dotenv.config({ quiet: true });
    process.env.NODE_ENV = 'production';
  }
}
