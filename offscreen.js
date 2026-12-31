// The audio engine. Offscreen documents only get chrome.runtime, so settings live in localStorage.
// Chrome closes this document after about 30s of silence; saved state lets it resume.
import {
  getTrack, getTracks, saveTrack, removeTrack,
  getPlaylist, getPlaylists, savePlaylist, removePlaylist, getFolder, clearFolders,
} from './db.js';
import { countClick } from './radio.js';

const audio = document.getElementById('audio');
const saved = JSON.parse(localStorage.getItem('state') || '{}');
const state = { mode: 'offline', station: null, stations: [], playlistId: null, currentId: null, loops: 0, position: 0, volume: 1, shuffle: false, repeat: 'off', youtube: null, ytPlaying: false, ytDuration: 0, places: {}, history: [], ...saved };

let loadedId = null;
let objectUrl = null;
let error = '';
let liveId = null; // the radio station connected to the audio element
let history = state.history; // previously played ids, for "previous" and shuffle
audio.volume = state.volume;

const save = () => localStorage.setItem('state', JSON.stringify({ ...state, history }));

// YouTube plays in its own tab, which only the service worker can reach.
// state.youtube is the video being played there, or null.
const tab = (action, data = {}) => chrome.runtime.sendMessage({ type: 'youtube', action, ...data });
const isPlaying = () => (state.youtube ? state.ytPlaying : !audio.paused);

async function openVideo() {
  state.ytPlaying = true;
  save();
  const result = await tab('open', { videoId: state.youtube, position: state.position, volume: state.volume });
  if (result?.ok) return;
  state.ytPlaying = false;
  error = result?.error ?? 'Could not open YouTube.';
}

function snapshot() {
  return {
    mode: state.mode,
    station: state.station,
    buffering: liveId !== null && !audio.paused && audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA,
    currentId: state.currentId,
    playlistId: state.playlistId,
    loops: state.loops, // times the current song has played through in a row
    position: loadedId === null || state.youtube ? state.position : audio.currentTime,
    duration: state.youtube ? state.ytDuration : Number.isFinite(audio.duration) ? audio.duration : 0,
    playing: isPlaying(),
    volume: state.volume,
    shuffle: state.shuffle,
    repeat: state.repeat,
    error,
  };
}

// Rejects when no panel is open, which is fine.
const broadcast = () => chrome.runtime.sendMessage({ type: 'state', state: snapshot() }).catch(() => {});

function unload() {
  if (state.youtube) {
    tab('pause').catch(() => {});
    state.youtube = null;
    state.ytPlaying = false;
  }
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = null;
  loadedId = null;
  liveId = null;
}

// A live stream reconnects on every play, so resuming is never behind the broadcast.
// Not awaited: a slow station must not hold up the next command.
function tune(station) {
  unload();
  error = '';
  state.station = station;
  save();
  if (!station) return;
  liveId = station.id;
  audio.src = station.url;
  navigator.mediaSession.metadata = new MediaMetadata({ title: station.name, artist: 'Live radio' });
  audio.play().catch((err) => {
    if (err.name !== 'AbortError') failed();
  });
}

function failed() {
  unload(); // also clears liveId, so this reports once
  error = 'This station could not be played. Try another.';
  broadcast();
}

function stepStation(direction) {
  const { stations, station } = state;
  if (!stations.length) return;
  const index = stations.findIndex((s) => s.id === station?.id);
  const next = index < 0 ? 0 : (index + direction + stations.length) % stations.length;
  tune(stations[next]);
}

// A song in a mounted folder is read from disk each time it is loaded.
async function mountedFile({ folder, path }) {
  const { handle } = (await getFolder(folder)) ?? {};
  // Only the side panel can ask for access again, since that needs a click.
  if ((await handle?.queryPermission({ mode: 'read' })) !== 'granted') {
    throw new Error('Open the player and click a song to allow access to the folder again.');
  }
  try {
    let dir = handle;
    const names = path.split('/');
    for (const name of names.slice(0, -1)) dir = await dir.getDirectoryHandle(name);
    return await (await dir.getFileHandle(names.at(-1))).getFile();
  } catch {
    throw new Error('This file was moved or deleted. Rescan the folder.');
  }
}

async function load(id, startAt = 0) {
  const track = await getTrack(id);
  unload();
  error = '';
  if (!track) {
    state.currentId = null;
    state.position = 0;
    save();
    return false;
  }
  if (track.youtubeId) {
    state.youtube = track.youtubeId;
    state.ytDuration = track.duration;
  } else {
    let file = track.blob;
    if (track.folder) {
      try {
        file = await mountedFile(track);
      } catch (err) {
        error = err.message;
        return false;
      }
    }
    objectUrl = URL.createObjectURL(file);
    audio.src = objectUrl;
    audio.currentTime = startAt;
  }
  if (id !== state.currentId) state.loops = 0;
  loadedId = state.currentId = id;
  state.position = startAt;
  save();
  navigator.mediaSession.metadata = new MediaMetadata({ title: track.name });
  return true;
}

const ofMode = (track) => Boolean(track.youtubeId) === (state.mode === 'youtube');

// The ids that next/previous move through: one playlist, or all of this mode's songs.
async function queueIds() {
  const all = (await getTracks()).filter(ofMode).map((t) => t.id);
  if (state.playlistId === null) return all;
  const playlist = await getPlaylist(state.playlistId);
  if (playlist) return playlist.trackIds.filter((id) => all.includes(id));
  state.playlistId = null;
  return all;
}

async function play(id = state.currentId) {
  if (state.mode === 'online') return liveId === null ? tune(state.station) : undefined;
  if (id === null) id = (await queueIds())[0] ?? null;
  if (id === null) return;
  if (id !== loadedId && !(await load(id, id === state.currentId ? state.position : 0))) return;
  if (state.youtube) return openVideo();
  try {
    await audio.play();
  } catch {
    error = 'This file could not be played.';
  }
}

async function step(direction, automatic = false) {
  if (state.mode === 'online') return stepStation(direction);
  const ids = await queueIds();
  if (!ids.length) return;
  const index = ids.indexOf(state.currentId);
  let next;

  if (direction < 0) {
    if ((state.youtube ? state.position : audio.currentTime) > 3) return seek(0);
    next = state.shuffle ? history.pop() : ids[(Math.max(index, 0) - 1 + ids.length) % ids.length];
    if (!ids.includes(next)) next = ids[0];
  } else {
    if (state.currentId !== null) history.push(state.currentId);
    if (state.shuffle) {
      let unplayed = ids.filter((i) => i !== state.currentId && !history.includes(i));
      if (!unplayed.length) {
        if (automatic && state.repeat === 'off') return;
        history = [];
        unplayed = ids.filter((i) => i !== state.currentId);
      }
      next = unplayed[Math.floor(Math.random() * unplayed.length)] ?? ids[0];
    } else {
      if (automatic && state.repeat === 'off' && index === ids.length - 1) return;
      next = ids[(index + 1) % ids.length];
    }
  }
  await load(next);
  await play(next);
}

// Stops the sound; a live stream is also disconnected.
function pause() {
  if (state.youtube) {
    state.ytPlaying = false;
    save();
    return tab('pause');
  }
  return liveId === null ? audio.pause() : unload();
}

async function seek(time) {
  if (!state.youtube && loadedId === null && state.currentId !== null) await load(state.currentId, state.position);
  state.position = time;
  if (state.youtube) await tab('seek', { position: time });
  else audio.currentTime = time;
  save();
}

// My Music and YouTube each remember their own song, playlist and position.
function switchMode(mode) {
  if (mode === state.mode) return;
  unload();
  error = '';
  if (state.mode !== 'online') {
    const { currentId, playlistId, position } = state;
    state.places[state.mode] = { currentId, playlistId, position };
  }
  state.mode = mode;
  if (mode !== 'online') {
    Object.assign(state, { currentId: null, playlistId: null, position: 0, loops: 0 }, state.places[mode]);
    history = [];
  }
  save();
}

const commands = {
  get: () => {},
  mode: (m) => switchMode(m.mode),
  radio: (m) => {
    switchMode('online');
    state.stations = m.stations;
    tune(m.station);
    countClick(m.station.id);
  },
  play: (m) => {
    if (m.playlistId !== undefined && m.playlistId !== state.playlistId) {
      state.playlistId = m.playlistId;
      history = [];
      save();
    }
    if (m.id !== undefined && m.id !== state.currentId && state.currentId !== null) history.push(state.currentId);
    return play(m.id);
  },
  toggle: () => (isPlaying() ? pause() : play()),
  next: () => step(1),
  prev: () => step(-1),
  seek: (m) => seek(m.time),
  volume: (m) => {
    audio.volume = state.volume = m.value;
    save();
    if (state.youtube) tab('volume', { volume: m.value }).catch(() => {});
  },
  shuffle: () => {
    state.shuffle = !state.shuffle;
    history = [];
    save();
  },
  repeat: () => {
    state.repeat = { off: 'all', all: 'one', one: 'off' }[state.repeat];
    save();
  },
  remove: async (m) => {
    for (const id of m.ids) await removeTrack(id);
    for (const playlist of await getPlaylists()) {
      const trackIds = playlist.trackIds.filter((id) => !m.ids.includes(id));
      if (trackIds.length < playlist.trackIds.length) await savePlaylist({ ...playlist, trackIds });
    }
    if (m.ids.includes(state.currentId)) forgetCurrent();
  },
  // Removes this mode's songs and playlists, leaving the other mode's alone.
  clear: async () => {
    for (const track of await getTracks()) if (ofMode(track)) await removeTrack(track.id);
    for (const playlist of await getPlaylists()) {
      if (Boolean(playlist.youtube) === (state.mode === 'youtube')) await removePlaylist(playlist.id);
    }
    if (state.mode !== 'youtube') await clearFolders();
    state.playlistId = null;
    forgetCurrent();
  },
  // What the YouTube tab reports about itself.
  youtube: async (m) => {
    if (!state.youtube || (m.videoId !== state.youtube && m.event !== 'closed')) return;
    if (m.event === 'closed') state.ytPlaying = false;
    else if (m.event === 'error') {
      state.ytPlaying = false;
      error = m.message;
    } else if (m.event === 'ended') {
      state.position = 0;
      state.ytPlaying = false;
      await finished();
    } else {
      state.ytPlaying = m.event !== 'pause';
      state.position = m.position;
      error = '';
      if (m.duration && m.duration !== state.ytDuration) {
        state.ytDuration = m.duration;
        const track = await getTrack(state.currentId);
        if (track) await saveTrack({ ...track, duration: m.duration });
      }
    }
    save();
  },
};

// The current song played to its end.
async function finished() {
  state.loops += 1;
  save();
  if (state.repeat !== 'one') await step(1, true);
  else if (state.youtube) await openVideo();
  else await audio.play();
}

function forgetCurrent() {
  unload();
  state.currentId = null;
  state.loops = 0;
  state.position = 0;
  error = '';
  save();
}

// Commands run one at a time so quick clicks cannot interleave.
let queue = Promise.resolve();
function enqueue(task) {
  const result = queue.then(task);
  queue = result.catch((err) => (error = err.message));
  return result;
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.target !== 'offscreen') return;
  enqueue(() => commands[msg.cmd](msg))
    .catch(() => {})
    .then(() => {
      reply(snapshot());
      broadcast();
    });
  return true;
});

audio.addEventListener('error', () => liveId !== null && failed());

audio.addEventListener('ended', () =>
  enqueue(async () => {
    if (liveId !== null) return failed();
    await finished();
    broadcast();
  }),
);

let lastSave = 0;
audio.addEventListener('timeupdate', () => {
  if (loadedId === null || state.youtube) return;
  state.position = audio.currentTime;
  if (Date.now() - lastSave > 1000) {
    lastSave = Date.now();
    save();
  }
  broadcast();
});

for (const event of ['play', 'pause', 'durationchange', 'waiting', 'playing']) {
  audio.addEventListener(event, () => {
    if (loadedId !== null) save();
    broadcast();
  });
}

// Keyboard media keys and the OS "now playing" controls.
const media = {
  play: () => play(),
  pause,
  nexttrack: () => step(1),
  previoustrack: () => step(-1),
};
for (const [action, handler] of Object.entries(media)) {
  navigator.mediaSession.setActionHandler(action, () => enqueue(handler));
}

// The tab may have gone while this document was closed, for example after a browser restart.
if (state.youtube && state.ytPlaying) {
  enqueue(async () => {
    if ((await tab('status'))?.open) return;
    state.ytPlaying = false;
    save();
    broadcast();
  });
}
