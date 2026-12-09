/**
 * Tiny IndexedDB wrapper shared by all caches (05 §3 `persistence/idb.ts`, P5.T5.3).
 * Works in windows and workers; every helper returns a Promise.
 */

/** Wraps an `IDBRequest` in a Promise. */
export function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Opens (and upgrades) a database. Rejects when IndexedDB is unavailable. */
export function openIdb(name: string, version: number, upgrade: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') return Promise.reject(new Error('IndexedDB is unavailable'));
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = () => upgrade(req.result);
    req.onsuccess = () => {
      const db = req.result;
      // Let other tabs/workers upgrade or delete the database instead of blocking them.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error(`IndexedDB ${name} upgrade blocked`));
  });
}

/**
 * Runs `fn` inside one transaction over `stores` and resolves with its result once the
 * transaction commits (rejects if it aborts).
 */
export function idbTransaction<T>(
  db: IDBDatabase,
  stores: string | string[],
  mode: IDBTransactionMode,
  fn: (tx: IDBTransaction) => T | Promise<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let result: T;
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    Promise.resolve(fn(tx)).then(
      (r) => {
        result = r;
      },
      (err: unknown) => {
        try {
          tx.abort();
        } catch {
          // already finished
        }
        reject(err);
      },
    );
  });
}

/** Deletes a database (tests, `runtime.storage.clear`). */
export function deleteIdb(name: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}
