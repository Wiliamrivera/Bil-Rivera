import { PracticeTrack } from '../types/studio';
import { readNativeBillingState, syncNativeTrialImportedCount } from '../utils/nativeBridge';

export const UNLOCK_PRODUCT_ID = 'desbloqueio_completo';
export const FREE_TRIAL_TRACK_LIMIT = 5;

const FREEMIUM_STORAGE_KEY = 'rivera_vs_freemium_v1';
const DB_NAME = 'riveraVSAudioDB';
const DB_VERSION = 2;
const STORE_META = 'meta';
const IDB_FREEMIUM_KEY = 'freemium_state_v1';

export interface FreemiumPersistedState {
  trialUsedCount: number;
  trialLockEngaged: boolean;
  legacyProtectedTrackIds: string[];
  initializedAt: number;
}

function parsePersistedState(raw: unknown): FreemiumPersistedState | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<FreemiumPersistedState>;
  const count =
    typeof obj.trialUsedCount === 'number' && Number.isFinite(obj.trialUsedCount)
      ? Math.max(0, Math.floor(obj.trialUsedCount))
      : 0;
  const legacyIds = Array.isArray(obj.legacyProtectedTrackIds)
    ? obj.legacyProtectedTrackIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  const initializedAt =
    typeof obj.initializedAt === 'number' && Number.isFinite(obj.initializedAt)
      ? obj.initializedAt
      : Date.now();
  return {
    trialUsedCount: count,
    trialLockEngaged: Boolean(obj.trialLockEngaged),
    legacyProtectedTrackIds: Array.from(new Set(legacyIds)),
    initializedAt,
  };
}

function readFromLocalStorage(): FreemiumPersistedState | null {
  try {
    const raw = localStorage.getItem(FREEMIUM_STORAGE_KEY);
    if (!raw) return null;
    return parsePersistedState(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeToLocalStorage(state: FreemiumPersistedState): void {
  try {
    localStorage.setItem(FREEMIUM_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore quota errors
  }
}

async function readFromIndexedDbMeta(): Promise<FreemiumPersistedState | null> {
  if (typeof indexedDB === 'undefined') return null;
  try {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const database = req.result;
        if (!database.objectStoreNames.contains('audioFiles')) {
          database.createObjectStore('audioFiles');
        }
        if (!database.objectStoreNames.contains(STORE_META)) {
          database.createObjectStore(STORE_META);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('IndexedDB blocked'));
    });

    try {
      if (!db.objectStoreNames.contains(STORE_META)) return null;
      return await new Promise<FreemiumPersistedState | null>((resolve) => {
        const tx = db.transaction(STORE_META, 'readonly');
        const req = tx.objectStore(STORE_META).get(IDB_FREEMIUM_KEY);
        req.onsuccess = () => resolve(parsePersistedState(req.result));
        req.onerror = () => resolve(null);
        tx.onabort = () => resolve(null);
      });
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

async function writeToIndexedDbMeta(state: FreemiumPersistedState): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  try {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const database = req.result;
        if (!database.objectStoreNames.contains('audioFiles')) {
          database.createObjectStore('audioFiles');
        }
        if (!database.objectStoreNames.contains(STORE_META)) {
          database.createObjectStore(STORE_META);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('IndexedDB blocked'));
    });

    try {
      if (!db.objectStoreNames.contains(STORE_META)) return;
      await new Promise<void>((resolve) => {
        const tx = db.transaction(STORE_META, 'readwrite');
        tx.objectStore(STORE_META).put(state, IDB_FREEMIUM_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
    } finally {
      db.close();
    }
  } catch {
    // ignore storage errors
  }
}

/**
 * Loads or initializes the freemium state synchronously on first render.
 * Existing users / testers updating with saved local tracks keep all pre-update tracks
 * protected in `legacyProtectedTrackIds` so no existing data or access is lost on update.
 */
export function loadInitialFreemiumState(existingTracks: PracticeTrack[]): FreemiumPersistedState {
  const existingStored = readFromLocalStorage();
  const nativeState = readNativeBillingState();
  const nativeCount = nativeState?.trialImportedCount ?? 0;

  if (existingStored) {
    const syncedCount = syncNativeTrialImportedCount(
      Math.max(existingStored.trialUsedCount, nativeCount)
    );
    if (syncedCount !== existingStored.trialUsedCount) {
      const updated = { ...existingStored, trialUsedCount: syncedCount };
      writeToLocalStorage(updated);
      return updated;
    }
    return existingStored;
  }

  // First run after freemium update: preserve pre-existing imported tracks for testers/existing users
  const preExistingLocalIds = existingTracks
    .filter((tr) => tr.source === 'local')
    .map((tr) => tr.id);

  const initialCount = syncNativeTrialImportedCount(
    Math.max(nativeCount, Math.min(FREE_TRIAL_TRACK_LIMIT, preExistingLocalIds.length))
  );

  const initialState: FreemiumPersistedState = {
    trialUsedCount: initialCount,
    trialLockEngaged: false,
    legacyProtectedTrackIds: preExistingLocalIds,
    initializedAt: Date.now(),
  };

  writeToLocalStorage(initialState);
  void writeToIndexedDbMeta(initialState);
  return initialState;
}

export async function reconcileFreemiumWithIndexedDb(
  current: FreemiumPersistedState
): Promise<FreemiumPersistedState> {
  const idbState = await readFromIndexedDbMeta();
  const nativeState = readNativeBillingState();
  const mergedCount = syncNativeTrialImportedCount(
    Math.max(
      current.trialUsedCount,
      idbState?.trialUsedCount ?? 0,
      nativeState?.trialImportedCount ?? 0
    )
  );
  const mergedLegacy = Array.from(
    new Set([
      ...current.legacyProtectedTrackIds,
      ...(idbState?.legacyProtectedTrackIds ?? []),
    ])
  );
  const mergedEngaged = Boolean(current.trialLockEngaged || idbState?.trialLockEngaged);

  const merged: FreemiumPersistedState = {
    trialUsedCount: mergedCount,
    trialLockEngaged: mergedEngaged,
    legacyProtectedTrackIds: mergedLegacy,
    initializedAt: Math.min(current.initializedAt, idbState?.initializedAt ?? current.initializedAt),
  };

  if (
    merged.trialUsedCount !== current.trialUsedCount ||
    merged.trialLockEngaged !== current.trialLockEngaged ||
    merged.legacyProtectedTrackIds.length !== current.legacyProtectedTrackIds.length
  ) {
    writeToLocalStorage(merged);
  }
  await writeToIndexedDbMeta(merged);
  return merged;
}

export function persistFreemiumState(state: FreemiumPersistedState): FreemiumPersistedState {
  const syncedCount = syncNativeTrialImportedCount(state.trialUsedCount);
  const normalized: FreemiumPersistedState = {
    ...state,
    trialUsedCount: syncedCount,
  };
  writeToLocalStorage(normalized);
  void writeToIndexedDbMeta(normalized);
  return normalized;
}
