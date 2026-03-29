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
let poolInitPromise: Promise<void> | null = null;

/**
 * Get the initialized pool instance (lazy — creates on first call).
 * Uses a single-flight promise so concurrent callers share one init.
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

  if (!poolInitPromise) {
    if (DEBUG_LOG) {
      console.log(`[pool] Lazy-initializing session pool (size=${poolSize})`);
    }
    poolInitPromise = pool.init().catch((err) => {
      pool = null;
      poolInitPromise = null;
      throw err;
    });
  }

  await poolInitPromise;
  return pool;
}

/**
 * Configure pool size (call before first getPool)
 */
export function configurePool(size: number): void {
  if (pool || poolInitPromise) {
    console.warn('[pool] configurePool called after pool initialization; size change ignored');
    return;
  }
  poolSize = size;
}

/**
 * Shutdown the pool and close all sessions
 */
export async function shutdownPool(): Promise<void> {
  if (pool) {
    try {
      await pool.shutdown();
    } catch (err) {
      if (DEBUG_LOG) {
        console.error('[pool] Error during pool.shutdown():', err);
      }
    } finally {
      pool = null;
      poolInitPromise = null;
    }
  }
}

/**
 * Close all active Browser.cash sessions via the REST API
 */
const CLOSE_TIMEOUT_MS = 10_000;

export async function closeAllSessions(): Promise<{ closed: number }> {
  try {
    await shutdownPool();
  } catch (err) {
    if (DEBUG_LOG) {
      console.error('[pool] shutdownPool failed, continuing with session cleanup:', err);
    }
  }

  let closed = 0;
  try {
    let page = 1;
    let totalPages = 1;

    do {
      const listCtrl = AbortSignal.timeout(CLOSE_TIMEOUT_MS);
      const res = await fetch(
        `https://api.driver.dev/v1/browser/sessions?pageSize=100&page=${page}`,
        { headers: { Authorization: `Bearer ${BROWSER_API_KEY}` }, signal: listCtrl }
      );
      if (!res.ok) {
        throw new Error(`Session list failed: ${res.status} ${res.statusText}`);
      }
      const data = await res.json() as {
        sessions?: Array<{ sessionId: string; status: string }>;
        totalPages?: number;
      };
      totalPages = data.totalPages ?? 1;
      const sessions = data.sessions ?? [];
      const active = sessions.filter((s) => s.status === 'active');

      const deletePromises = active.map(async (s) => {
        try {
          const delCtrl = AbortSignal.timeout(CLOSE_TIMEOUT_MS);
          const delRes = await fetch(
            `https://api.driver.dev/v1/browser/session?sessionId=${s.sessionId}`,
            { method: 'DELETE', headers: { Authorization: `Bearer ${BROWSER_API_KEY}` }, signal: delCtrl }
          );
          return delRes.ok ? 1 : 0;
        } catch {
          return 0;
        }
      });
      const results = await Promise.allSettled(deletePromises);
      closed += results.reduce((sum, r) => sum + (r.status === 'fulfilled' ? r.value : 0), 0);

      page++;
    } while (page <= totalPages);
  } catch (err) {
    if (DEBUG_LOG) {
      console.error('[pool] Error closing sessions via API:', err);
    }
  }

  return { closed };
}
