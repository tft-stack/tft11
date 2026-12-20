const CACHE_NAME = 'tft11-shell-v3';
const SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './icon-192.png'
];
const CHART_CDN_HOST = 'cdn.jsdelivr.net';
const IDB_NAME = 'TFT11_OfflineDB';
const IDB_VERSION = 1;

// ---- INSTALL: Precache App Shell ----
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async cache => {
      // Cache each asset independently so a missing optional icon doesn't block SW install
      await Promise.all(
        SHELL_ASSETS.map(url =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => {})
        )
      );
    }).then(() => self.skipWaiting())
  );
});

// ---- ACTIVATE: Clean old caches ----
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// ---- FETCH: Network-First for HTML, Cache-First for Static & Chart.js ----
self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return; // Never intercept POST (Apps Script API)

  const url = new URL(req.url);

  // Skip Google Sign-In & Apps Script origins
  if (
    url.hostname.includes('script.google.com') ||
    url.hostname.includes('script.googleusercontent.com') ||
    url.hostname.includes('accounts.google.com')
  ) {
    return;
  }

  // Network-First for HTML navigation (gets GitHub updates immediately, falls back to cache offline)
  if (req.mode === 'navigate' || url.pathname.endsWith('.html') || url.pathname.endsWith('/')) {
    event.respondWith(
      fetch(req)
        .then(res => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then(cache => cache.put('./index.html', copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match('./index.html').then(cached => cached || caches.match('./')))
    );
    return;
  }

  // Cache-First for same-origin static assets and Chart.js CDN
  if (url.origin === self.location.origin || url.hostname === CHART_CDN_HOST) {
    event.respondWith(
      caches.match(req).then(cached => {
        if (cached) return cached;
        return fetch(req).then(res => {
          if (res && (res.ok || res.type === 'opaque')) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(req, copy)).catch(() => {});
          }
          return res;
        });
      })
    );
  }
});

// ---- ANDROID CHROME BACKGROUND SYNC ----
self.addEventListener('sync', event => {
  if (event.tag === 'tft-outbox-sync') {
    event.waitUntil(handleBackgroundSync());
  }
});

function openOfflineDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'opId' });
      if (!db.objectStoreNames.contains('conflicts')) db.createObjectStore('conflicts', { keyPath: 'opId' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGet(db, store, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGetAll(db, store) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

function idbPut(db, store, val) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(val);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function idbDelete(db, store, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function handleBackgroundSync() {
  // If an app window is open and visible, let the page run flushOutbox() directly
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (clients && clients.length > 0) {
    clients.forEach(c => c.postMessage({ type: 'TRIGGER_SYNC' }));
    return;
  }

  // Headless Background Sync (PWA closed on Android)
  let db;
  try {
    db = await openOfflineDB();
    const metaRec = await idbGet(db, 'kv', 'meta');
    const meta = metaRec ? metaRec.value : null;
    if (!meta || !meta.apiUrl || !meta.userEmail) return;

    const outbox = await idbGetAll(db, 'outbox');
    if (!outbox.length) return;
    outbox.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

    const resp = await fetch(meta.apiUrl, {
      method: 'POST',
      body: JSON.stringify({
        action: 'syncBatch',
        user: meta.userEmail,
        operations: outbox.map(item => ({ opId: item.opId, ...item.payload }))
      })
    });
    const result = await resp.json();
    if (result.error && !result.results) {
      if (result.userPerms) {
        meta.userPerms = result.userPerms;
        await idbPut(db, 'kv', { key: 'meta', value: meta });
      }
      return;
    }

    const opMap = new Map(outbox.map(o => [o.opId, o]));
    for (const r of (result.results || [])) {
      const orig = opMap.get(r.opId);
      if (r.status === 'ok' || r.status === 'duplicate_skipped') {
        await idbDelete(db, 'outbox', r.opId);
      } else if (r.status === 'conflict' || r.status === 'permission_denied') {
        await idbDelete(db, 'outbox', r.opId);
        if (orig) {
          await idbPut(db, 'conflicts', {
            opId: r.opId,
            createdAt: Date.now(),
            status: r.status,
            conflictType: r.conflictType || r.status,
            error: r.error || 'Sync conflict',
            existingRow: r.existingRow || null,
            origOp: orig
          });
        }
      }
    }

    // Persist fresh server state to IndexedDB so next app open is instantly up-to-date
    if (result.userPerms) meta.userPerms = result.userPerms;
    if (result.monthTotal !== undefined) meta.mtdTotal = Number(result.monthTotal) || 0;
    if (result.monthDaysCount !== undefined) meta.mtdDaysCount = Number(result.monthDaysCount) || 0;
    meta.lastSyncAt = Date.now();
    await idbPut(db, 'kv', { key: 'meta', value: meta });

    const appRec = await idbGet(db, 'kv', 'appData');
    const appData = (appRec && appRec.value) ? appRec.value : { sale: [], payment: [], receipt: [], uniqueVendors: [], uniqueFruits: [], vendorChartData: {} };
    if (result.saleRows !== undefined) appData.sale = result.saleRows;
    if (result.paymentRows !== undefined) appData.payment = result.paymentRows;
    if (result.receiptRows !== undefined) appData.receipt = result.receiptRows;
    if (result.uniqueVendors) appData.uniqueVendors = result.uniqueVendors;
    if (result.uniqueFruits) appData.uniqueFruits = result.uniqueFruits;
    if (result.vendorChartData !== undefined) appData.vendorChartData = result.vendorChartData;
    await idbPut(db, 'kv', { key: 'appData', value: appData });

    if (result.chartData !== undefined) {
      await idbPut(db, 'kv', { key: 'chartData', value: result.chartData });
    }
  } finally {
    if (db) db.close();
  }
}
