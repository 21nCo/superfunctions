/**
 * One IndexedDB database with one object store, shared by the browser stores
 * of this package. `run` executes a body in one transaction and settles once
 * the transaction has committed, so a readwrite body that reads and then
 * writes is atomic across every window, tab and process of the origin: the
 * browser runs readwrite transactions over the same object store one at a
 * time across all connections.
 */
export interface IndexedDbRunner {
  run<T>(
    mode: IDBTransactionMode,
    body: (records: IDBObjectStore, decide: (value: T) => void) => void
  ): Promise<T>;
}

export function createIndexedDbRunner(
  factory: IDBFactory | null,
  databaseName: string,
  objectStoreName: string
): IndexedDbRunner {
  let opening: Promise<IDBDatabase> | null = null;
  const database = (): Promise<IDBDatabase> => {
    if (!factory) {
      return Promise.reject(new Error('IndexedDB is not available'));
    }
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(databaseName, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(objectStoreName)) {
          request.result.createObjectStore(objectStoreName);
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        const forget = () => {
          opening = null;
        };
        db.onversionchange = () => {
          db.close();
          forget();
        };
        db.onclose = forget;
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
      request.onblocked = () => reject(new Error('IndexedDB open is blocked'));
    }).catch((error: unknown) => {
      opening = null;
      throw error;
    });
    return opening;
  };
  return {
    run: async <T>(
      mode: IDBTransactionMode,
      body: (records: IDBObjectStore, decide: (value: T) => void) => void
    ): Promise<T> => {
      const db = await database();
      if (!db.objectStoreNames.contains(objectStoreName)) {
        throw new Error(
          `IndexedDB database "${databaseName}" has no "${objectStoreName}" object store; give each AuthFn store its own databaseName`
        );
      }
      return new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(objectStoreName, mode);
        let decided: T | undefined;
        transaction.oncomplete = () => resolve(decided as T);
        transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
        transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
        body(transaction.objectStore(objectStoreName), (value) => {
          decided = value;
        });
      });
    }
  };
}
