import { chromium } from 'playwright-core';
import { SessionPool, type PooledSession } from '@browsercash/pool';
import { loadEnvString, loadEnvNumber } from './env.js';

const BROWSER_API_KEY = loadEnvString('BROWSER_API_KEY');
const DEBUG_LOG = process.env.DEBUG_LOG === '1' || process.env.DEBUG_LOG === 'true';

// Pool configuration
const SESSION_MAX_USES = loadEnvNumber('SESSION_MAX_USES', 50);
const SESSION_MAX_AGE_MS = loadEnvNumber('SESSION_MAX_AGE_MS', 5 * 60 * 1000);
const HEALTH_CHECK_INTERVAL_MS = loadEnvNumber('HEALTH_CHECK_INTERVAL_MS', 10_000);

export type { PooledSession };

// Singleton pool instance
let pool: SessionPool | null = null;
let poolSize: number = 1;
let poolInitialized = false;

/**
 * Get the initialized pool instance (lazy — creates on first call)
 */
export async function getPool(): Promise<SessionPool> {
  if (!pool) {
    pool = new SessionPool({
      apiKey: BROWSER_API_KEY,
      chromium,
      size: poolSize,
      maxUses: SESSION_MAX_USES,
      maxAgeMs: SESSION_MAX_AGE_MS,
      enableHealthCheck: true,
      healthCheckIntervalMs: HEALTH_CHECK_INTERVAL_MS,
      enableWaitQueue: true,
      enableDisconnectHandling: true,
      debug: DEBUG_LOG,
    });
  }

  if (!poolInitialized) {
    if (DEBUG_LOG) {
      console.log(`[pool] Lazy-initializing session pool (size=${poolSize})`);
    }
    await pool.init();
    poolInitialized = true;
  }

  return pool;
}

/**
 * Configure pool size (call before first getPool)
 */
export function configurePool(size: number): void {
  poolSize = size;
}

/**
 * Shutdown the pool and close all sessions
 */
export async function shutdownPool(): Promise<void> {
  if (pool) {
    await pool.shutdown();
    pool = null;
    poolInitialized = false;
  }
}

/**
 * Close all active Browser.cash sessions via the REST API
 */
export async function closeAllSessions(): Promise<{ closed: number }> {
  await shutdownPool();

  let closed = 0;
  try {
    for (let page = 0; page < 5; page++) {
      const res = await fetch(
        `https://api.driver.dev/v1/browser/sessions?pageSize=100&page=${page}`,
        { headers: { Authorization: `Bearer ${BROWSER_API_KEY}` } }
      );
      const data = await res.json() as {
        sessions?: Array<{ sessionId: string; status: string }>;
        totalPages?: number;
      };
      const sessions = data.sessions ?? [];
      const active = sessions.filter((s) => s.status === 'active');

      for (const s of active) {
        try {
          await fetch(
            `https://api.driver.dev/v1/browser/session?sessionId=${s.sessionId}`,
            { method: 'DELETE', headers: { Authorization: `Bearer ${BROWSER_API_KEY}` } }
          );
          closed++;
        } catch { /* ignore individual failures */ }
      }

      if (page >= (data.totalPages ?? 1) - 1) break;
    }
  } catch (err) {
    if (DEBUG_LOG) {
      console.error('[pool] Error closing sessions via API:', err);
    }
  }

  return { closed };
}
