// The audio engine. Offscreen documents only get chrome.runtime, so settings live in localStorage.
// Chrome closes this document after about 30s of silence; saved state lets it resume.
import {
  getTrack, getTracks, removeTrack, clearTracks,
  getPlaylist, getPlaylists, savePlaylist, clearPlaylists,
} from './db.js';
import { countClick } from './radio.js';

const audio = document.getElementById('audio');
const saved = JSON.parse(localStorage.getItem('state') || '{}');
const state = { mode: 'offline', station: null, stations: [], playlistId: null, currentId: null, loops: 0, position: 0, volume: 1, shuffle: false, repeat: 'off', ...saved };

let loadedId = null;
let objectUrl = null;
let error = '';
let liveId = null; // the radio station connected to the audio element
let history = []; // previously played ids, for "previous" and shuffle
audio.volume = state.volume;

const save = () => localStorage.setItem('state', JSON.stringify(state));

function snapshot() {
  return {
    mode: state.mode,
    station: state.station,
    buffering: liveId !== null && !audio.paused && audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA,
    currentId: state.currentId,
    playlistId: state.playlistId,
    loops: state.loops, // times the current song has played through in a row
    position: loadedId === null ? state.position : audio.currentTime,
    duration: Number.isFinite(audio.duration) ? audio.duration : 0,
    playing: !audio.paused,
    volume: state.volume,
    shuffle: state.shuffle,
    repeat: state.repeat,
    error,
  };
}

// Rejects when no panel is open, which is fine.
const broadcast = () => chrome.runtime.sendMessage({ type: 'state', state: snapshot() }).catch(() => {});

function unload() {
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
  objectUrl = URL.createObjectURL(track.blob);
  audio.src = objectUrl;
  audio.currentTime = startAt;
  if (id !== state.currentId) state.loops = 0;
  loadedId = state.currentId = id;
  state.position = startAt;
  save();
  navigator.mediaSession.metadata = new MediaMetadata({ title: track.name });
  return true;
}

// The ids that next/previous move through: one playlist, or the whole library.
async function queueIds() {
  const all = (await getTracks()).map((t) => t.id);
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
    if (audio.currentTime > 3) return void (audio.currentTime = 0);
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
const pause = () => (liveId === null ? audio.pause() : unload());

const commands = {
  get: () => {},
  mode: (m) => {
    if (m.mode === state.mode) return;
    unload(); // the saved song and position stay for the way back
    error = '';
    state.mode = m.mode;
    save();
  },
  radio: (m) => {
    state.mode = 'online';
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
  toggle: () => (audio.paused ? play() : pause()),
  next: () => step(1),
  prev: () => step(-1),
  seek: async (m) => {
    if (loadedId === null && state.currentId !== null) await load(state.currentId, state.position);
    audio.currentTime = state.position = m.time;
    save();
  },
  volume: (m) => {
    audio.volume = state.volume = m.value;
    save();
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
    await removeTrack(m.id);
    for (const playlist of await getPlaylists()) {
      if (!playlist.trackIds.includes(m.id)) continue;
      await savePlaylist({ ...playlist, trackIds: playlist.trackIds.filter((id) => id !== m.id) });
    }
    if (m.id === state.currentId) forgetCurrent();
  },
  clear: async () => {
    await clearTracks();
    await clearPlaylists();
    state.playlistId = null;
    forgetCurrent();
  },
};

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
    state.loops += 1;
    save();
    if (state.repeat === 'one') await audio.play();
    else await step(1, true);
    broadcast();
  }),
);

let lastSave = 0;
audio.addEventListener('timeupdate', () => {
  if (loadedId === null) return;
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
