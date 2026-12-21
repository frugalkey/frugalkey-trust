/**
 * API keys are encrypted with AES-GCM under a device-bound, non-extractable
 * CryptoKey kept in IndexedDB. Only ciphertext reaches extension storage, and
 * keys are never synced, logged or sent anywhere but their own provider.
 */
const DB = 'frugalkey-vault';
const STORE = 'k';

function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

let keyLoad: Promise<CryptoKey> | null = null;

/** One load at a time: two first-run calls must not each create and store a different device key. */
function deviceKey(): Promise<CryptoKey> {
  keyLoad ??= loadDeviceKey().finally(() => { keyLoad = null; });
  return keyLoad;
}

async function loadDeviceKey(): Promise<CryptoKey> {
  // Every connection is closed after use: an open one would make wipeVault() wait forever.
  const db = await idb();
  try {
    const existing = await new Promise<CryptoKey | undefined>((res, rej) => {
      const q = db.transaction(STORE).objectStore(STORE).get('device');
      q.onsuccess = () => res(q.result as CryptoKey | undefined);
      q.onerror = () => rej(q.error);
    });
    if (existing) return existing;
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await new Promise<void>((res, rej) => {
      const t = db.transaction(STORE, 'readwrite');
      t.objectStore(STORE).put(key, 'device');
      t.oncomplete = () => res();
      t.onerror = () => rej(t.error);
    });
    return key;
  } finally {
    db.close();
  }
}

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

export async function seal(plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await deviceKey(), new TextEncoder().encode(plain)));
  return `${b64(iv)}.${b64(ct)}`;
}

export async function open(sealed: string): Promise<string> {
  const [iv, ct] = sealed.split('.');
  if (!iv || !ct) throw new Error('Corrupt key record');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await deviceKey(), unb64(ct));
  return new TextDecoder().decode(pt);
}

export async function wipeVault(): Promise<void> {
  await new Promise<void>((res, rej) => {
    const r = indexedDB.deleteDatabase(DB);
    r.onsuccess = () => res();
    r.onerror = () => rej(r.error);
    r.onblocked = () => rej(new Error('Close other Frugalkey windows, then try again.'));
  });
}
