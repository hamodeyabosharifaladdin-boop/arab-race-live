// Lightweight IndexedDB helper for unlimited local MP3, Video (<=25MB), GIF, SVG, and custom icons.
// Stored directly on the device browser so Railway free-tier disk is never filled or wiped.

const DB_NAME = 'ArabRaceMediaDB';
const DB_VERSION = 1;
const STORE_MEDIA = 'mediaFiles';
const MAX_VIDEO_BYTES = 25 * 1024 * 1024; // 25 MB limit

function openMediaDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_MEDIA)) {
        db.createObjectStore(STORE_MEDIA, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveMediaFile(file, meta = {}) {
  const isVideo = file.type.startsWith('video/');
  if (isVideo && file.size > MAX_VIDEO_BYTES) {
    throw new Error(`حجم الفيديو ${(file.size / 1024 / 1024).toFixed(1)} MB يتجاوز الحد المسموح (25 MB)`);
  }
  const db = await openMediaDB();
  const id = `m_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const record = {
    id,
    name: meta.name || file.name,
    type: file.type,
    size: file.size,
    trigger: meta.trigger || 'manual', // join | comment | gift | win | manual | icon
    countryCode: meta.countryCode || '',
    condition: meta.condition || '',
    durationSec: Number(meta.durationSec) || 5,
    position: meta.position || 'center', // top | center | bottom | fullscreen
    priority: Number(meta.priority) || 1,
    blob: file,
    createdAt: Date.now(),
  };
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_MEDIA, 'readwrite');
    tx.objectStore(STORE_MEDIA).put(record);
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(tx.error);
  });
}

async function listMediaFiles() {
  const db = await openMediaDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_MEDIA, 'readonly');
    const req = tx.objectStore(STORE_MEDIA).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function deleteMediaFile(id) {
  const db = await openMediaDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_MEDIA, 'readwrite');
    tx.objectStore(STORE_MEDIA).delete(id);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

window.ArabRaceDB = { saveMediaFile, listMediaFiles, deleteMediaFile, MAX_VIDEO_BYTES };
