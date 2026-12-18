// Disc data sources for the PWA.
//
// The ISO and extracted resources are never bundled with the app. On first run
// the user chooses one of two ways to load the extraction output:
//
//   * copy it into origin-private file system (OPFS) — self-contained copy
//   * keep it on disk and read it through a File System Access directory handle
//
// Both modes expose the same relative paths as the static docs/ folder
// (catalog.json, assets/…, media/…, wasm/…), so the rest of the app does not
// need to know where the bytes live.

const DB_NAME = 'knj-data-v1';
const DB_STORE = 'handles';
const HANDLE_KEY = 'disc-root';
const SOURCE_KEY = 'knj.source.v1';
const OPFS_ROOT = 'knj-disc';
const KEEP_DIRS = ['assets/', 'media/', 'wasm/'];

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readonly');
    const req = tx.objectStore(DB_STORE).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbDelete(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function isAllowedFile(path) {
  return path === 'catalog.json' || KEEP_DIRS.some((d) => path.startsWith(d));
}

function shouldDescend(path) {
  const prefix = path + '/';
  return KEEP_DIRS.some((d) => d.startsWith(prefix) || prefix.startsWith(d));
}

async function permissionState(handle, request = false) {
  if (!handle) return 'denied';
  if (typeof handle.queryPermission !== 'function') return 'granted';
  let p = await handle.queryPermission({ mode: 'read' });
  if (p !== 'granted' && request && typeof handle.requestPermission === 'function') {
    p = await handle.requestPermission({ mode: 'read' });
  }
  return p;
}

async function hasCatalog(dir) {
  try {
    await dir.getFileHandle('catalog.json');
    return true;
  } catch (_) {
    return false;
  }
}

async function resolveBase(dir) {
  if (!dir) throw new Error('No folder was selected.');
  if (await hasCatalog(dir)) return dir;
  try {
    const docs = await dir.getDirectoryHandle('docs');
    if (await hasCatalog(docs)) return docs;
  } catch (_) {}
  throw new Error(
    'catalog.json was not found in that folder. Run "node build/extract.mjs --clips all" first, then select the generated docs/ folder (or the repo root that contains docs/).'
  );
}

async function collectFiles(dir, prefix = '', out = []) {
  for await (const [name, handle] of dir.entries()) {
    if (name.startsWith('.')) continue;
    const path = prefix ? `${prefix}/${name}` : name;
    if (handle.kind === 'directory') {
      if (shouldDescend(path)) await collectFiles(handle, path, out);
    } else if (isAllowedFile(path)) {
      const file = await handle.getFile();
      out.push({ path, handle, size: file.size });
    }
  }
  return out;
}

function splitPath(path) {
  const parts = String(path).replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.some((p) => p === '.' || p === '..')) throw new Error('Invalid disc path: ' + path);
  return parts;
}

function formatBytes(n) {
  if (!Number.isFinite(n)) return '—';
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB';
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}

export { formatBytes };

export class DiscStore {
  constructor() {
    this.mode = 'bundled';
    this.root = null;
    this.cache = new Map();
    this._bundled = undefined;
  }

  get isLocal() {
    return this.mode === 'opfs' || this.mode === 'handle';
  }

  modeLabel() {
    if (this.mode === 'opfs') return 'OPFS copy';
    if (this.mode === 'handle') return this.root?.name ? `folder “${this.root.name}”` : 'on-disk folder';
    return 'app files';
  }

  cachedUrl(path) {
    if (this.mode === 'bundled') return './' + path;
    return this.cache.get(path) || null;
  }

  async boot() {
    const source = localStorage.getItem(SOURCE_KEY);
    if (!source) {
      return { needsSetup: true, bundled: await this.peekBundled() };
    }
    if (source === 'bundled') {
      if (await this.peekBundled()) {
        this.mode = 'bundled';
        return { catalog: this._bundled };
      }
      return { needsSetup: true, bundled: false, error: 'The disc files served with this app are no longer available.' };
    }
    if (source === 'opfs') {
      const root = await this.getOpfsRoot(false);
      if (root) {
        this.mode = 'opfs';
        this.root = root;
        try {
          return { catalog: await this.readCatalog() };
        } catch (err) {
          return { needsSetup: true, bundled: await this.peekBundled(), error: 'The browser copy is incomplete: ' + err.message };
        }
      }
      return { needsSetup: true, bundled: await this.peekBundled(), error: 'No browser copy was found. Choose how to load the disc files again.' };
    }
    if (source === 'handle') {
      const handle = await idbGet(HANDLE_KEY);
      if (!handle) {
        return { needsSetup: true, bundled: await this.peekBundled(), error: 'The saved folder handle is missing.' };
      }
      const perm = await permissionState(handle, false);
      if (perm === 'granted') {
        this.mode = 'handle';
        this.root = handle;
        try {
          return { catalog: await this.readCatalog() };
        } catch (err) {
          return {
            needsSetup: true,
            handle,
            needsPermission: false,
            bundled: await this.peekBundled(),
            error: 'The saved folder cannot be read: ' + err.message,
          };
        }
      }
      return { needsSetup: true, handle, needsPermission: true, bundled: await this.peekBundled() };
    }
    return { needsSetup: true, bundled: await this.peekBundled() };
  }

  async peekBundled() {
    if (this._bundled !== undefined) return !!this._bundled;
    try {
      const res = await fetch('./catalog.json', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const catalog = await res.json();
      if (!catalog?.tracks?.length) throw new Error('catalog has no tracks');
      this._bundled = catalog;
      return true;
    } catch (_) {
      this._bundled = null;
      return false;
    }
  }

  useBundled() {
    if (!this._bundled) throw new Error('No bundled catalog is available.');
    localStorage.setItem(SOURCE_KEY, 'bundled');
    this.mode = 'bundled';
    return this._bundled;
  }

  async getSavedHandle() {
    return idbGet(HANDLE_KEY);
  }

  async reconnectHandle() {
    const handle = await idbGet(HANDLE_KEY);
    if (!handle) throw new Error('No saved folder handle. Choose “Use a folder on disk” again.');
    const perm = await permissionState(handle, true);
    if (perm !== 'granted') throw new Error('Read permission for the disc folder was not granted.');
    localStorage.setItem(SOURCE_KEY, 'handle');
    this.mode = 'handle';
    this.root = handle;
    return this.readCatalog();
  }

  async useHandleDirectory(dir) {
    const base = await resolveBase(dir);
    const perm = await permissionState(base, true);
    if (perm !== 'granted') throw new Error('Read permission for the disc folder was not granted.');
    await idbSet(HANDLE_KEY, base);
    localStorage.setItem(SOURCE_KEY, 'handle');
    this.mode = 'handle';
    this.root = base;
    this.cache.clear();
    return this.readCatalog();
  }

  async importToOpfs(dir, onProgress = () => {}) {
    if (!navigator.storage?.getDirectory) {
      throw new Error('This browser does not support OPFS (navigator.storage.getDirectory).');
    }
    const base = await resolveBase(dir);
    const perm = await permissionState(base, true);
    if (perm !== 'granted') throw new Error('Read permission for the disc folder was not granted.');

    onProgress({ phase: 'scan', copied: 0, total: 0, filesDone: 0, filesTotal: 0, current: 'Scanning folder…' });
    const files = await collectFiles(base);
    if (!files.some((f) => f.path === 'catalog.json')) {
      throw new Error('catalog.json was not found. Select the extracted docs/ folder.');
    }
    const total = files.reduce((n, f) => n + f.size, 0);

    try {
      if (navigator.storage.persist) await navigator.storage.persist();
      if (navigator.storage.estimate) {
        const est = await navigator.storage.estimate();
        const free = (est.quota || 0) - (est.usage || 0);
        if (est.quota && free < total * 1.02) {
          throw new Error(
            `Not enough browser storage: need about ${formatBytes(total)}, only ${formatBytes(free)} available. ` +
            'Use “Use a folder on disk” instead, or free some space.'
          );
        }
      }
    } catch (err) {
      if (String(err.message).startsWith('Not enough browser storage')) throw err;
      // Storage estimation is best-effort; continue if it is unavailable.
    }

    const root = await navigator.storage.getDirectory();
    try { await root.removeEntry(OPFS_ROOT, { recursive: true }); } catch (_) {}
    const dest = await root.getDirectoryHandle(OPFS_ROOT, { create: true });

    let copied = 0;
    let filesDone = 0;
    let active = 0;
    const queue = files.slice();

    const copyOne = async (entry) => {
      const parts = splitPath(entry.path);
      const fileName = parts.pop();
      let dirHandle = dest;
      for (const part of parts) {
        dirHandle = await dirHandle.getDirectoryHandle(part, { create: true });
      }
      const out = await dirHandle.getFileHandle(fileName, { create: true });
      const writable = await out.createWritable();
      const file = await entry.handle.getFile();
      await writable.write(file);
      await writable.close();
      copied += file.size;
      filesDone++;
      onProgress({
        phase: 'copy',
        copied,
        total,
        filesDone,
        filesTotal: files.length,
        current: entry.path,
      });
    };

    const worker = async () => {
      while (queue.length) {
        const entry = queue.shift();
        active++;
        try {
          await copyOne(entry);
        } finally {
          active--;
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(3, files.length) }, worker));
    localStorage.setItem(SOURCE_KEY, 'opfs');
    this.mode = 'opfs';
    this.root = dest;
    this.cache.clear();
    onProgress({
      phase: 'done',
      copied,
      total,
      filesDone: files.length,
      filesTotal: files.length,
      current: 'Finished',
    });
    return this.readCatalog();
  }

  async clearAll() {
    localStorage.removeItem(SOURCE_KEY);
    try { await idbDelete(HANDLE_KEY); } catch (_) {}
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(OPFS_ROOT, { recursive: true });
    } catch (_) {}
    this.cache.clear();
    this.root = null;
    this.mode = 'bundled';
  }

  async getOpfsRoot(create = false) {
    if (!navigator.storage?.getDirectory) return null;
    const root = await navigator.storage.getDirectory();
    if (create) return root.getDirectoryHandle(OPFS_ROOT, { create: true });
    try {
      return await root.getDirectoryHandle(OPFS_ROOT);
    } catch (_) {
      return null;
    }
  }

  async getFileHandle(path) {
    if (!this.root) throw new Error('No disc data is loaded.');
    const parts = splitPath(path);
    const fileName = parts.pop();
    let dir = this.root;
    for (const part of parts) {
      dir = await dir.getDirectoryHandle(part);
    }
    return dir.getFileHandle(fileName);
  }

  async readCatalog() {
    const handle = await this.getFileHandle('catalog.json');
    const file = await handle.getFile();
    const catalog = JSON.parse(await file.text());
    if (!catalog?.tracks?.length) throw new Error('catalog.json has no tracks');
    return catalog;
  }

  async fileUrl(path) {
    if (this.mode === 'bundled') return './' + path;
    const cached = this.cache.get(path);
    if (cached) return cached;
    const handle = await this.getFileHandle(path);
    const file = await handle.getFile();
    const url = URL.createObjectURL(file);
    this.cache.set(path, url);
    return url;
  }

  async preloadCatalog(catalog, onProgress = () => {}) {
    if (this.mode === 'bundled') return 0;
    const paths = new Set();
    for (const rco of Object.values(catalog.rco || {})) {
      for (const img of Object.values(rco.images || {})) {
        if (img?.file) paths.add(img.file);
      }
    }
    for (const img of Object.values(catalog.disc?.images || {})) {
      if (typeof img === 'string') paths.add(img);
    }
    const list = [...paths];
    let done = 0;
    for (const path of list) {
      try {
        await this.fileUrl(path);
      } catch (err) {
        console.warn('[store] missing texture', path, err);
      }
      done++;
      onProgress(done, list.length, path);
    }
    return list.length;
  }
}
