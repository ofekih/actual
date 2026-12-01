import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type * as ActualApiModule from '@actual-app/api';

let cachedApiModule: typeof ActualApiModule | null = null;

async function loadActualApi(): Promise<typeof ActualApiModule> {
  if (!cachedApiModule) {
    cachedApiModule = await import('@actual-app/api');
  }
  return cachedApiModule;
}

export type BudgetAuthConfig = {
  serverURL: string;
  password?: string;
  sessionToken?: string;
  syncId: string;
  encryptionPassword?: string;
  dataDir?: string;
  syncTtlMs?: number;
  syncTimeoutMs?: number;
};

export type BudgetExecutionMeta = {
  syncId: string;
  lastSyncedAt: number | null;
  syncWarning?: string;
};

export type BudgetApi = typeof ActualApiModule;

export type BudgetRunner = {
  withBudget: <T>(
    auth: BudgetAuthConfig,
    fn: (actualApi: BudgetApi, meta: BudgetExecutionMeta) => Promise<T>,
    opts?: { forceRefresh?: boolean; mutates?: boolean },
  ) => Promise<T>;
  shutdown: () => Promise<void>;
};

const DEFAULT_SYNC_TTL_MS = 30_000;
const DEFAULT_SYNC_TIMEOUT_MS = 20_000;
const SYNC_FAILURE_BACKOFF_MS = 60_000;

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      err => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function authFingerprint(auth: BudgetAuthConfig, dataDir: string): string {
  return JSON.stringify({
    serverURL: auth.serverURL,
    password: auth.password ? 'pw' : '',
    sessionToken: auth.sessionToken ?? '',
    dataDir,
  });
}

/**
 * Serializes access to the process-wide `@actual-app/api` engine so concurrent
 * MCP tool calls safely share one warm SQLite cache without racing on budget
 * loading, syncing, or switching.
 */
export class BudgetEngine implements BudgetRunner {
  private queue: Promise<void> = Promise.resolve();
  private initialized = false;
  private currentAuthKey: string | null = null;
  private currentSyncId: string | null = null;
  private lastSyncedAt: number | null = null;
  private lastSyncFailedAt: number | null = null;
  private readonly defaultDataDir: string;

  constructor(defaultDataDir?: string) {
    this.defaultDataDir =
      defaultDataDir ?? path.join(os.tmpdir(), 'actual-mcp-cache');
  }

  async withBudget<T>(
    auth: BudgetAuthConfig,
    fn: (actualApi: BudgetApi, meta: BudgetExecutionMeta) => Promise<T>,
    opts?: { forceRefresh?: boolean; mutates?: boolean },
  ): Promise<T> {
    const runTask = async (): Promise<T> => {
      const api = await loadActualApi();
      const dataDir = auth.dataDir ?? this.defaultDataDir;
      fs.mkdirSync(dataDir, { recursive: true });

      const nextAuthKey = authFingerprint(auth, dataDir);
      if (this.initialized && this.currentAuthKey !== nextAuthKey) {
        await this.shutdownInternal();
      }

      if (!this.initialized) {
        if (auth.sessionToken) {
          await api.init({
            serverURL: auth.serverURL,
            dataDir,
            sessionToken: auth.sessionToken,
          });
        } else if (auth.password) {
          await api.init({
            serverURL: auth.serverURL,
            dataDir,
            password: auth.password,
          });
        } else {
          throw new Error(
            'Budget authentication requires either a sessionToken or password.',
          );
        }
        this.initialized = true;
        this.currentAuthKey = nextAuthKey;
        this.currentSyncId = null;
        this.lastSyncedAt = null;
        this.lastSyncFailedAt = null;
      }

      const syncTtlMs = auth.syncTtlMs ?? DEFAULT_SYNC_TTL_MS;
      const syncTimeoutMs = auth.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
      const now = Date.now();
      let syncWarning: string | undefined;

      if (this.currentSyncId !== auth.syncId) {
        await api.downloadBudget(auth.syncId, {
          password: auth.encryptionPassword,
        });
        this.currentSyncId = auth.syncId;
        this.lastSyncedAt = Date.now();
        this.lastSyncFailedAt = null;
      } else {
        const shouldPull =
          opts?.mutates ||
          opts?.forceRefresh ||
          this.lastSyncedAt === null ||
          now - this.lastSyncedAt >= syncTtlMs;
        const inBackoff =
          !opts?.mutates &&
          !opts?.forceRefresh &&
          this.lastSyncFailedAt !== null &&
          now - this.lastSyncFailedAt < SYNC_FAILURE_BACKOFF_MS;

        if (shouldPull && !inBackoff) {
          try {
            await withTimeout(api.sync(), syncTimeoutMs, 'Actual budget sync');
            this.lastSyncedAt = Date.now();
            this.lastSyncFailedAt = null;
          } catch (err) {
            this.lastSyncFailedAt = Date.now();
            const message = err instanceof Error ? err.message : String(err);
            if (opts?.mutates) {
              throw new Error(
                `Pre-write sync failed (${message}); aborting write to avoid conflicts.`,
              );
            }
            syncWarning = `Sync failed (${message}); answered from cached local copy.`;
          }
        }
      }

      const result = await fn(api, {
        syncId: auth.syncId,
        lastSyncedAt: this.lastSyncedAt,
        syncWarning,
      });

      if (opts?.mutates) {
        await withTimeout(
          api.sync(),
          syncTimeoutMs,
          'Actual budget post-write sync',
        );
        this.lastSyncedAt = Date.now();
        this.lastSyncFailedAt = null;
      }

      return result;
    };

    const previous = this.queue;
    let releaseQueue: (() => void) | undefined;
    this.queue = new Promise<void>(resolve => {
      releaseQueue = resolve;
    });

    await previous;
    try {
      return await runTask();
    } finally {
      releaseQueue?.();
    }
  }

  async shutdown(): Promise<void> {
    const previous = this.queue;
    let releaseQueue: (() => void) | undefined;
    this.queue = new Promise<void>(resolve => {
      releaseQueue = resolve;
    });

    await previous;
    try {
      await this.shutdownInternal();
    } finally {
      releaseQueue?.();
    }
  }

  private async shutdownInternal(): Promise<void> {
    if (!this.initialized) return;
    try {
      const api = await loadActualApi();
      await api.shutdown();
    } catch {
      // Ignore shutdown errors on teardown
    } finally {
      this.initialized = false;
      this.currentAuthKey = null;
      this.currentSyncId = null;
      this.lastSyncedAt = null;
      this.lastSyncFailedAt = null;
    }
  }
}
