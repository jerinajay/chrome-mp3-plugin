// Track storage in IndexedDB, shared by the panel and the audio document.
const open = new Promise((resolve, reject) => {
  const req = indexedDB.open('mp3-player', 3);
  req.onupgradeneeded = () => {
    for (const name of ['tracks', 'playlists', 'folders']) {
      if (!req.result.objectStoreNames.contains(name)) {
        req.result.createObjectStore(name, { keyPath: 'id', autoIncrement: true });
      }
    }
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

async function run(mode, action, store = 'tracks') {
  const db = await open;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = action(tx.objectStore(store));
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = () => reject(tx.error);
  });
}

export const addTrack = (track) => run('readwrite', (s) => s.add(track));
export const saveTrack = (track) => run('readwrite', (s) => s.put(track));
export const getTrack = (id) => run('readonly', (s) => s.get(id));
export const getTracks = () => run('readonly', (s) => s.getAll());
export const removeTrack = (id) => run('readwrite', (s) => s.delete(id));
export const clearTracks = () => run('readwrite', (s) => s.clear());

export const getPlaylists = () => run('readonly', (s) => s.getAll(), 'playlists');
export const getPlaylist = (id) => run('readonly', (s) => s.get(id), 'playlists');
export const savePlaylist = (playlist) => run('readwrite', (s) => s.put(playlist), 'playlists');
export const removePlaylist = (id) => run('readwrite', (s) => s.delete(id), 'playlists');
export const clearPlaylists = () => run('readwrite', (s) => s.clear(), 'playlists');

// Mounted folders: a directory handle each. Their songs are read from disk, not copied.
export const getFolders = () => run('readonly', (s) => s.getAll(), 'folders');
export const getFolder = (id) => run('readonly', (s) => s.get(id), 'folders');
export const saveFolder = (folder) => run('readwrite', (s) => s.put(folder), 'folders');
export const removeFolder = (id) => run('readwrite', (s) => s.delete(id), 'folders');
export const clearFolders = () => run('readwrite', (s) => s.clear(), 'folders');
