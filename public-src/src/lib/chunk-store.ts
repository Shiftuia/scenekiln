/**
 * IndexedDB-backed durable queue for recorded-but-unsent audio chunks
 * (ADR 0001 §9 / arch card 7, F1). A chunk is written here the moment it is
 * cut, and removed only once the server confirms the upload — a tab reload
 * or browser crash mid-upload no longer loses audio. The server already
 * dedups by `X-Chunk-Local-Id` (migration 0024), so a chunk resent after a
 * reload is safe even if the previous upload actually succeeded.
 *
 * Plain native IndexedDB, no dependency: this is one object store with two
 * trivial operations (put/delete) plus a cursor scan for the size cap, well
 * under the threshold where a wrapper library earns its weight.
 */
export interface StoredChunk {
  localId: string;
  campaignId: string;
  sessionId: string;
  blob: Blob;
  contentType: string;
  savedAt: number;
}

export interface ChunkStore {
  /** Returns false (and does not write) if the store's byte cap would be exceeded. */
  save(item: StoredChunk): Promise<boolean>;
  remove(localId: string): Promise<void>;
  list(): Promise<StoredChunk[]>;
  clearForSession(sessionId: string): Promise<void>;
}

const DB_NAME = "scenekiln-pending-chunks";
const DB_VERSION = 1;
const STORE_NAME = "chunks";

/**
 * Cap on total bytes held for offline resume. The ADR does not pin a number
 * (deviation noted in the arch-7 card thread); chosen as roughly 6x the
 * server's single-chunk upload cap (`MAX_CHUNK_UPLOAD_BYTES`, 30 MiB) —
 * enough for several default 10-minute audio segments queued through an
 * extended outage without letting one runaway tab fill the browser's quota.
 */
export const MAX_STORED_BYTES = 200 * 1024 * 1024;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "localId" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Real browser implementation, used by RecordingEngine outside tests. */
export class IndexedDbChunkStore implements ChunkStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private db(): Promise<IDBDatabase> {
    if (!this.dbPromise) this.dbPromise = openDb();
    return this.dbPromise;
  }

  async save(item: StoredChunk): Promise<boolean> {
    const db = await this.db();
    const existing = await this.list();
    const currentBytes = existing.reduce((sum, c) => sum + c.blob.size, 0);
    if (currentBytes + item.blob.size > MAX_STORED_BYTES) return false;
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(item);
      tx.oncomplete = () => resolve(true);
      // Quota can still be exceeded by real browser storage limits even under our cap.
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    });
  }

  async remove(localId: string): Promise<void> {
    const db = await this.db();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(localId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  }

  async list(): Promise<StoredChunk[]> {
    const db = await this.db();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve((req.result as StoredChunk[]) || []);
      req.onerror = () => resolve([]);
    });
  }

  async clearForSession(sessionId: string): Promise<void> {
    const db = await this.db();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        if ((cursor.value as StoredChunk).sessionId === sessionId) cursor.delete();
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  }
}
