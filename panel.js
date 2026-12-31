import {
  addTrack, getTracks, getPlaylists, getPlaylist, savePlaylist, removePlaylist,
  getFolders, saveFolder, removeFolder,
} from './db.js';
import { searchStations, getLanguages, getCountries } from './radio.js';

const $ = (id) => document.getElementById(id);
const AUDIO_FILE = /\.(mp3|mpeg|flac|wav|ogg)$/i; // some apps save MP3 audio as .mpeg
let tracks = []; // this mode's songs
let playlists = [];
const views = {}; // the playlist each mode was left on
let folders = []; // mounted folders
let viewId = null; // the playlist on screen; null is the whole library
let player = { currentId: null, playlistId: null, playing: false };
let seeking = false;
let shownMode = 'offline';
let stations = []; // the radio search results on screen
let searchNumber = 0; // so a slow, outdated search cannot replace a newer one

async function send(cmd, data = {}) {
  const ready = await chrome.runtime.sendMessage({ type: 'ensure-offscreen' });
  if (!ready?.ok) return void ($('error').textContent = ready?.error ?? 'Player failed to start.');
  render(await chrome.runtime.sendMessage({ target: 'offscreen', cmd, ...data }));
}

const format = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const hue = (text) => [...text].reduce((h, c) => (h * 31 + c.codePointAt(0)) % 360, 7);
const viewPlaylist = () => playlists.find((p) => p.id === viewId);

function viewTracks() {
  const playlist = viewPlaylist();
  if (!playlist) return tracks;
  return playlist.trackIds.map((id) => tracks.find((t) => t.id === id)).filter(Boolean);
}

const setIcon = (button, name) => button.querySelector('use').setAttribute('href', `#i-${name}`);

function fill(range) {
  const max = Number(range.max) || 1;
  range.style.setProperty('--fill', `${(Number(range.value) / max) * 100}%`);
}

// The small number under the speaker button.
const showLevel = (value) => ($('volume-level').textContent = Math.round(value * 100));

function render(state) {
  if (!state) return;
  if (player.error && !state.error) $('error').textContent = '';
  player = state;
  if (state.mode !== shownMode) showMode(state.mode);
  const label = state.playing ? 'Pause' : 'Play';
  setIcon($('toggle'), label.toLowerCase());
  $('toggle').title = label;
  $('toggle').setAttribute('aria-label', label);
  if (state.error) $('error').textContent = state.error;
  if (!seeking) {
    // A restored track has a position before its duration is known.
    const duration = state.duration || tracks.find((t) => t.id === state.currentId)?.duration || 0;
    $('seek').max = duration;
    $('seek').value = state.position;
    $('elapsed').textContent = format(state.position);
    $('total').textContent = format(duration);
    fill($('seek'));
  }
  $('volume').value = state.volume;
  showLevel(state.volume);
  fill($('volume'));
  // Left alone while being typed in.
  if (document.activeElement !== $('volume-number')) $('volume-number').value = Math.round(state.volume * 100);
  $('shuffle').classList.toggle('on', state.shuffle);
  $('repeat').classList.toggle('on', state.repeat !== 'off');
  $('repeat').classList.toggle('one', state.repeat === 'one');
  $('repeat').title = `Repeat: ${state.repeat}`;
  $('repeat').setAttribute('aria-label', $('repeat').title);
  // Shown once a song has looped; a single play-through without repeat is not a loop.
  const looped = state.loops > 1 || (state.loops === 1 && state.repeat !== 'off');
  const online = state.mode === 'online';
  // A YouTube length is only known once it has played.
  const current = tracks.find((t) => t.id === state.currentId);
  if (current?.youtubeId && !current.duration && state.duration) {
    current.duration = state.duration;
    renderList();
  }
  $('live').hidden = !online || !state.station;
  $('live').textContent = state.buffering ? 'Connecting…' : 'LIVE';
  $('loops').hidden = online || !looped;
  if (looped) $('loops').textContent = `Played ${state.loops}×`;
  highlight();
}

function highlight() {
  const current = tracks.find((t) => t.id === player.currentId);
  const now = shownMode === 'online' ? player.station : current;
  $('title').textContent = now?.name ?? 'Nothing playing';
  $('now-cover').style.setProperty('--hue', now ? hue(now.name) : 260);
  for (const li of $('stations').children) {
    const active = li.dataset.id === player.station?.id;
    li.classList.toggle('current', active);
    li.classList.toggle('playing', active && player.playing);
  }
  for (const li of $('list').children) {
    const active = Number(li.dataset.id) === player.currentId;
    li.classList.toggle('current', active);
    li.classList.toggle('playing', active && player.playing);
  }
  const playingThis = player.playing && player.playlistId === viewId;
  setIcon($('play-all'), playingThis ? 'pause' : 'play');
  $('play-all').querySelector('span').textContent = playingThis ? 'Pause' : 'Play';
}

function element(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function button(className, text, onClick) {
  const el = element('button', className, text);
  el.type = 'button';
  el.addEventListener('click', onClick);
  return el;
}

// Static markup only: never pass file or playlist names in here.
function icon(name) {
  const t = document.createElement('template');
  t.innerHTML = `<svg><use href="#i-${name}"/></svg>`;
  return t.content.firstChild;
}

// The number that turns into moving bars while its row plays.
function rowNumber(index) {
  const number = element('span', 'number');
  const bars = element('span', 'bars');
  bars.append(element('i', ''), element('i', ''), element('i', ''));
  number.append(element('span', '', index + 1), bars);
  return number;
}

function trackRow(track, index) {
  const li = element('li', '');
  li.dataset.id = track.id;

  const cover = element('span', 'cover small');
  cover.style.setProperty('--hue', hue(track.name));
  cover.append(icon('note'));

  const row = button('row', undefined, () => playTrack(track, viewId));
  row.append(rowNumber(index), cover, element('span', 'name', track.name),
    element('span', 'length', track.duration ? format(track.duration) : ''));

  const more = button('icon', undefined, () => trackMenu(track));
  more.setAttribute('aria-label', `Options for ${track.name}`);
  more.append(icon('more'));

  li.append(row, more);
  return li;
}

function renderList() {
  const all = viewTracks();
  const query = $('search').value.trim().toLowerCase();
  const rows = all.map(trackRow).filter((_, i) => all[i].name.toLowerCase().includes(query));
  $('list').replaceChildren(...rows);
  $('empty').hidden = rows.length > 0;
  $('empty').textContent = all.length ? 'No matching songs.'
    : viewId === null ? (shownMode === 'youtube' ? 'Add YouTube links to build your list.' : 'Add MP3, FLAC, WAV or OGG files or a folder, or drop them here.')
    : 'This playlist is empty. Add songs here, or use ⋯ on a song in All songs.';
  highlight();
}

function stationRow(station, index) {
  const li = element('li', '');
  li.dataset.id = station.id;
  const cover = element('span', 'cover small');
  cover.style.setProperty('--hue', hue(station.name));
  cover.append(icon('note'));
  const text = element('span', 'playlist-text station-text');
  text.append(element('span', 'name', station.name), element('span', 'length name', station.info));
  const row = button('row', undefined, () => playStation(station));
  row.title = station.name;
  row.append(rowNumber(index), cover, text);
  li.append(row);
  return li;
}

function playStation(station) {
  $('error').textContent = '';
  send('radio', { station, stations: stations.map(({ id, name, url }) => ({ id, name, url })) });
}

const filters = { language: '', countrycode: '', ...JSON.parse(localStorage.getItem('radio-filters') || '{}') };

async function loadStations() {
  const number = ++searchNumber;
  stations = [];
  $('stations').replaceChildren();
  $('station-status').textContent = 'Loading stations…';
  let found;
  try {
    found = await searchStations({ ...filters, name: $('station-search').value.trim() });
  } catch {
    if (number !== searchNumber) return;
    $('station-status').textContent = 'Could not reach Radio Browser. Check your connection. ';
    $('station-status').append(button('pill', 'Retry', openRadio));
    return;
  }
  if (number !== searchNumber) return;
  stations = found;
  $('stations').replaceChildren(...stations.map(stationRow));
  $('station-status').textContent = stations.length ? '' : 'No stations match these filters.';
  highlight();
}

// The two searchable filters. "choices" holds [value, label] pairs once loaded.
const pickers = {
  language: { key: 'language', title: 'Language', any: 'Any language', choices: [] },
  country: { key: 'countrycode', title: 'Country', any: 'Any country', choices: [] },
};

function labelFilters() {
  for (const [id, { key, title, any, choices }] of Object.entries(pickers)) {
    const label = choices.find(([value]) => value === filters[key])?.[1] ?? (filters[key] || any);
    $(id).textContent = label;
    $(id).setAttribute('aria-label', `${title}: ${label}`);
  }
}

let choicesLoading = null;

function loadChoices() {
  choicesLoading ??= Promise.all([getLanguages(), getCountries()]).then(([languages, countries]) => {
    // Rare language tags are mostly typos.
    pickers.language.choices = languages
      .filter((l) => l.stationcount >= 5 && l.name)
      .map((l) => [l.name, l.name.replace(/(^|\s)\p{L}/gu, (c) => c.toUpperCase())]);
    const byCode = new Map(countries.filter((c) => c.iso_3166_1 && c.name).map((c) => [c.iso_3166_1, c.name]));
    pickers.country.choices = [...byCode].sort((a, b) => a[1].localeCompare(b[1]));
    labelFilters();
  }).catch(() => (choicesLoading = null)); // try again next time
  return choicesLoading;
}

function choose(key, value) {
  filters[key] = value;
  localStorage.setItem('radio-filters', JSON.stringify(filters));
  labelFilters();
  loadStations();
}

async function filterPicker(id) {
  const { key, title, any, choices: before } = pickers[id];
  if (!before.length) {
    openDialog(title, element('p', 'muted', 'Loading…'));
    await loadChoices();
    if (!$('dialog').open) return; // cancelled while loading
  }
  const { choices } = pickers[id];
  if (!choices.length) return openDialog(title, element('p', 'muted', 'Could not load the list. Check your connection.'));

  const rows = [['', any], ...choices].map(([value, label]) => {
    const row = option(label, () => choose(key, value), value === filters[key] ? 'chosen' : '');
    if (value === filters[key]) row.setAttribute('aria-current', 'true');
    return row;
  });
  const search = element('input', '');
  search.type = 'search';
  search.placeholder = `Search ${title.toLowerCase()}`;
  search.setAttribute('aria-label', search.placeholder);
  const none = element('p', 'muted', 'No matches.');
  none.hidden = true;
  search.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase();
    for (const row of rows) row.hidden = !row.textContent.toLowerCase().includes(query);
    none.hidden = rows.some((row) => !row.hidden);
  });
  // Enter picks the first match.
  search.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (search.value.trim()) rows.find((row) => !row.hidden)?.click();
  });
  openDialog(title, search, ...rows, none);
  search.focus();
  $('dialog-body').querySelector('.chosen')?.scrollIntoView({ block: 'center' });
}

function openRadio() {
  labelFilters();
  loadChoices();
  loadStations();
}

// Nothing is requested from the internet until online mode is opened.
function showMode(mode) {
  if (shownMode !== 'online') views[shownMode] = viewId;
  shownMode = mode;
  const online = mode === 'online';
  const youtube = mode === 'youtube';
  $('add').hidden = youtube;
  $('add-link').hidden = !youtube;
  if ($('dialog').open) $('dialog').close();
  document.body.classList.toggle('online', online);
  $('offline').hidden = online;
  $('tabs').hidden = online;
  $('station-search').hidden = !online;
  $('online').hidden = !online;
  $('mode-online').setAttribute('aria-pressed', online);
  $('mode-offline').setAttribute('aria-pressed', mode === 'offline');
  $('mode-youtube').setAttribute('aria-pressed', youtube);
  $('error').textContent = '';
  if (online) {
    openRadio();
    return highlight();
  }
  viewId = views[mode] ?? null;
  $('search').value = '';
  refresh().then(() => render(player)); // song lengths come from the list just loaded
}

// Reloads the library and playlists, then redraws everything.
async function refresh() {
  const [allTracks, allPlaylists, allFolders] = await Promise.all([getTracks(), getPlaylists(), getFolders()]);
  folders = allFolders;
  const youtube = shownMode === 'youtube';
  tracks = allTracks.filter((t) => Boolean(t.youtubeId) === youtube);
  playlists = allPlaylists.filter((p) => Boolean(p.youtube) === youtube);
  if (viewId !== null && !viewPlaylist()) viewId = null;

  const all = button(`tab${viewId === null ? ' active' : ''}`, 'All', () => show(null));
  all.title = 'All songs';
  all.setAttribute('aria-pressed', viewId === null);
  // Names the playlist on screen, so the button says where you are.
  const picker = button(`tab picker${viewId === null ? '' : ' active'}`, undefined, playlistPicker);
  picker.append(element('span', '', viewPlaylist()?.name ?? 'Playlists'), icon('down'));
  picker.setAttribute('aria-haspopup', 'dialog');
  picker.title = `${playlists.length} ${playlists.length === 1 ? 'playlist' : 'playlists'}`;
  const add = button('tab new', '＋', newPlaylist);
  add.title = 'New playlist';
  add.setAttribute('aria-label', add.title);
  $('tabs').replaceChildren(all, picker, add);

  const name = viewPlaylist()?.name ?? 'All songs';
  const list = viewTracks();
  const minutes = Math.round(list.reduce((sum, t) => sum + (t.duration || 0), 0) / 60);
  $('view-name').textContent = name;
  // The folder keeps its own name even if the playlist is renamed. Chrome does not reveal the full path.
  const mounted = folders.find((f) => f.id === viewPlaylist()?.folder);
  $('hero-cover').querySelector('use').setAttribute('href', mounted ? '#i-folder' : '#i-note');
  $('view-meta').textContent = `${mounted ? `Mounted folder “${mounted.handle.name}” · ` : ''}${list.length} ${list.length === 1 ? 'song' : 'songs'} · ${minutes} min`;
  document.body.style.setProperty('--hue', viewId === null ? 260 : hue(name));
  renderList();
}

async function show(id) {
  viewId = id;
  $('search').value = '';
  $('error').textContent = '';
  await refresh();
}

const newPlaylist = () => askName('New playlist', '', createPlaylist);

// A vertical list of every playlist, with a filter once there are more than a few.
function playlistPicker() {
  if (!playlists.length) return newPlaylist();
  const rows = playlists.map((p) => {
    const count = p.trackIds.filter((id) => tracks.some((t) => t.id === id)).length;
    const cover = element('span', 'cover small');
    cover.style.setProperty('--hue', hue(p.name));
    cover.append(icon(p.folder ? 'folder' : 'note'));
    const text = element('span', 'playlist-text');
    const playing = player.playing && player.playlistId === p.id;
    text.append(element('span', 'name', p.name),
      element('span', 'length', `${p.folder ? 'Mounted folder · ' : ''}${count} ${count === 1 ? 'song' : 'songs'}${playing ? ' · Playing' : ''}`));
    const open = option('', () => show(p.id), 'playlist');
    open.append(cover, text);
    const action = (name, label, onClick) => {
      const el = button('icon', undefined, onClick);
      el.title = label;
      el.setAttribute('aria-label', `${label} ${p.name}`);
      el.append(icon(name));
      return el;
    };
    const row = element('div', `playlist-row${p.id === viewId ? ' selected' : ''}`);
    row.append(open, action('edit', 'Rename', () => renameFromList(p)), action('trash', 'Delete', () => deleteFromList(p)));
    return row;
  });
  const filter = element('input', '');
  filter.type = 'search';
  filter.placeholder = 'Find a playlist';
  filter.setAttribute('aria-label', 'Find a playlist');
  filter.addEventListener('input', () => {
    const query = filter.value.trim().toLowerCase();
    rows.forEach((row, i) => (row.hidden = !playlists[i].name.toLowerCase().includes(query)));
  });
  // Enter must not submit the dialog's form, which would close it.
  filter.addEventListener('keydown', (e) => e.key === 'Enter' && e.preventDefault());
  openDialog('Your playlists', ...(playlists.length > 6 ? [filter] : []), ...rows);
  $('dialog-body').querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
}

// Both return to the list afterwards, so several playlists can be tidied in a row.
function renameFromList(playlist) {
  askName('Rename playlist', playlist.name, async (name) => {
    await savePlaylist({ ...(await getPlaylist(playlist.id)), name });
    await refresh();
    playlistPicker();
  });
}

function confirmDeletePlaylist(playlist, then) {
  if (playlist.folder) return confirmUnmount(playlist, then);
  confirmDelete('Delete playlist?', `“${playlist.name}” will be removed. Its songs stay in All songs.`, 'Delete', async () => {
    await removePlaylist(playlist.id);
    await then();
  });
}

function deleteFromList(playlist) {
  confirmDeletePlaylist(playlist, async () => {
    await refresh();
    if (playlists.length) playlistPicker();
  });
}

// "confirm" is the dialog's main button, shown beside Cancel.
function showDialog(title, content, confirm) {
  $('dialog-title').textContent = title;
  $('dialog-body').replaceChildren(...content);
  $('dialog-footer').replaceChildren($('dialog-cancel'), ...(confirm ? [confirm] : []));
  if (!$('dialog').open) $('dialog').showModal();
}

const openDialog = (title, ...content) => showDialog(title, content);

function confirmDelete(title, message, label, action) {
  const confirm = button('pill danger', label, async () => {
    $('dialog').close();
    await action();
  });
  showDialog(title, [element('p', 'muted', message)], confirm);
  $('dialog-cancel').focus(); // Enter should not delete by accident.
}

function menuItem(name, text, onClick, extra = '') {
  const el = button(`option menu ${extra}`, undefined, onClick);
  el.append(icon(name), element('span', '', text));
  return el;
}

function option(text, action, extra = '') {
  return button(`option ${extra}`, text, async () => {
    $('dialog').close();
    await action();
  });
}

// A menu row that closes the dialog before doing its work.
function closingItem(name, text, action) {
  return menuItem(name, text, async () => {
    $('dialog').close();
    await action();
  });
}

function askName(title, value, onSave) {
  const input = element('input', '');
  input.value = value;
  input.placeholder = 'Playlist name';
  input.maxLength = 80;
  const submit = async () => {
    const name = input.value.trim();
    if (!name) return input.focus();
    $('dialog').close();
    await onSave(name);
  };
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    submit();
  });
  showDialog(title, [input], button('pill accent', 'Save', submit));
  input.select();
}

async function createPlaylist(name, trackIds = []) {
  const id = await savePlaylist({ name, trackIds, youtube: shownMode === 'youtube' });
  await show(id);
}

async function addToPlaylist(playlistId, ids) {
  const playlist = await getPlaylist(playlistId);
  if (!playlist) return;
  await savePlaylist({ ...playlist, trackIds: [...new Set([...playlist.trackIds, ...ids])] });
}

function trackMenu(track) {
  const options = playlists
    .filter((p) => p.id !== viewId && !p.trackIds.includes(track.id))
    .map((p) => closingItem('plus', `Add to ${p.name}`, async () => {
      await addToPlaylist(p.id, [track.id]);
      await refresh();
    }));
  options.push(closingItem('plus', 'Add to new playlist…', () => askName('New playlist', '', (n) => createPlaylist(n, [track.id]))));
  if (viewId !== null) {
    options.push(closingItem('minus', 'Remove from this playlist', async () => {
      const playlist = viewPlaylist();
      await savePlaylist({ ...playlist, trackIds: playlist.trackIds.filter((id) => id !== track.id) });
      await refresh();
    }));
  }
  options.push(element('hr', ''), menuItem('trash', 'Delete from library', () => {
    confirmDelete('Delete song?', `“${track.name}” will be removed from every playlist.${track.youtubeId ? '' : track.folder ? ' The file stays on your computer, and Rescan folder brings the song back.' : ' The file on your computer is not touched.'}`, 'Delete', async () => {
      await send('remove', { ids: [track.id] });
      await refresh();
    });
  }, 'danger'));
  openDialog(track.name, ...options);
}

function viewMenu() {
  const playlist = viewPlaylist();
  if (!playlist) {
    return openDialog('All songs', menuItem('trash', 'Delete all songs and playlists', () => {
      confirmDelete('Delete everything?', shownMode === 'youtube' ? 'All YouTube links and their playlists will be removed. My Music is not affected.' : 'All songs and playlists will be removed from My Music. Files on your computer are not touched.', 'Delete all', async () => {
        await send('clear');
        await refresh();
      });
    }, 'danger'));
  }
  openDialog(
    playlist.name,
    ...(playlist.folder ? [closingItem('repeat', 'Rescan folder', () => rescan(playlist))] : []),
    closingItem('edit', 'Rename playlist', () => askName('Rename playlist', playlist.name, async (name) => {
      await savePlaylist({ ...playlist, name });
      await refresh();
    })),
    element('hr', ''),
    menuItem('trash', playlist.folder ? 'Unmount folder' : 'Delete playlist', () => confirmDeletePlaylist(playlist, () => show(null)), 'danger'),
  );
}

function readDuration(file) {
  return new Promise((resolve) => {
    const probe = new Audio();
    const url = URL.createObjectURL(file);
    const done = (value) => {
      URL.revokeObjectURL(url);
      resolve(value);
    };
    probe.onloadedmetadata = () => done(Number.isFinite(probe.duration) ? probe.duration : 0);
    probe.onerror = () => done(null);
    probe.src = url;
  });
}

// Files go into the playlist on screen. A folder added from All songs becomes its own playlist.
async function addFiles(files, folderName) {
  const target = viewId;
  const library = await getTracks();
  const skipped = [];
  const ids = [];
  $('error').textContent = '';
  for (const file of files) {
    const name = file.name.replace(AUDIO_FILE, '');
    const existing = library.find((t) => t.name === name && t.blob?.size === file.size);
    if (existing) {
      ids.push(existing.id);
      continue;
    }
    const duration = await readDuration(file);
    if (duration === null) {
      skipped.push(file.name);
      continue;
    }
    try {
      const track = { name, duration, blob: file };
      const id = await addTrack(track);
      library.push({ ...track, id });
      ids.push(id);
    } catch {
      skipped.push(file.name);
    }
  }
  if (target !== null) await addToPlaylist(target, ids);
  else if (folderName && ids.length) {
    const existing = (await getPlaylists()).find((p) => !p.youtube && p.name === folderName);
    if (existing) await addToPlaylist(existing.id, ids);
    viewId = existing?.id ?? (await savePlaylist({ name: folderName, trackIds: [...new Set(ids)] }));
  }
  await refresh();
  if (skipped.length) $('error').textContent = `Could not add: ${skipped.join(', ')}`;
}

// The video id in a youtube.com or youtu.be address, or null.
function videoId(text) {
  let url;
  try {
    url = new URL(/^https?:/i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  const id = host === 'youtu.be' ? url.pathname.slice(1)
    : host !== 'youtube.com' ? null
    : url.searchParams.get('v') ?? url.pathname.match(/^\/(?:shorts|live|embed)\/([^/]+)/)?.[1];
  return /^[\w-]{11}$/.test(id ?? '') ? id : null;
}

async function videoTitle(id) {
  try {
    const url = encodeURIComponent(`https://www.youtube.com/watch?v=${id}`);
    const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${url}`, { signal: AbortSignal.timeout(8000) });
    return (await res.json()).title || `YouTube video ${id}`;
  } catch {
    return `YouTube video ${id}`;
  }
}

async function addLinks(text) {
  const target = viewId;
  const words = text.split(/[\s,]+/).filter(Boolean);
  const found = [...new Set(words.map(videoId).filter(Boolean))];
  const skipped = words.filter((w) => !videoId(w));
  $('error').textContent = found.length ? 'Adding…' : '';
  const library = await getTracks();
  const ids = [];
  for (const youtubeId of found) {
    ids.push(library.find((t) => t.youtubeId === youtubeId)?.id
      ?? (await addTrack({ name: await videoTitle(youtubeId), duration: 0, youtubeId })));
  }
  if (target !== null) await addToPlaylist(target, ids);
  await refresh();
  $('error').textContent = skipped.length ? `Not a YouTube video link: ${skipped.join(', ')}` : '';
}

function askLinks() {
  const input = element('input', '');
  input.placeholder = 'Paste one or more video links';
  input.setAttribute('aria-label', input.placeholder);
  const submit = async () => {
    const text = input.value.trim();
    if (!text) return input.focus();
    $('dialog').close();
    await addLinks(text);
  };
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    submit();
  });
  showDialog('Add YouTube links', [input], button('pill accent', 'Add', submit));
  input.focus();
}

// Chrome may drop folder access after a restart. Asking again only works straight after a click.
async function allowed(track) {
  const handle = folders.find((f) => f.id === track?.folder)?.handle;
  if (!handle) return true;
  if ((await handle.queryPermission({ mode: 'read' })) === 'granted') return true;
  if ((await handle.requestPermission({ mode: 'read' })) === 'granted') return true;
  $('error').textContent = 'Access to the folder is needed to play its songs.';
  return false;
}

async function playTrack(track, playlistId) {
  if (!(await allowed(track))) return;
  $('error').textContent = '';
  await send('play', { id: track.id, playlistId });
}

// The audio files in a folder and its subfolders, as [path, file handle] pairs in path order.
async function audioIn(dir, prefix = '') {
  const found = [];
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind === 'directory') found.push(...(await audioIn(handle, `${prefix}${name}/`)));
    else if (AUDIO_FILE.test(name) && !name.startsWith('._')) found.push([prefix + name, handle]);
  }
  return found.sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
}

// Brings a mounted folder's songs and playlist in line with what is on disk.
async function scan(folder) {
  $('error').textContent = 'Reading folder…';
  const files = await audioIn(folder.handle);
  const known = new Map((await getTracks()).filter((t) => t.folder === folder.id).map((t) => [t.path, t.id]));
  const ids = [];
  const skipped = [];
  for (const [path, handle] of files) {
    let id = known.get(path);
    if (id === undefined) {
      const file = await handle.getFile();
      const duration = await readDuration(file);
      if (duration === null) {
        skipped.push(file.name);
        continue;
      }
      id = await addTrack({ name: file.name.replace(AUDIO_FILE, ''), duration, folder: folder.id, path });
    }
    ids.push(id);
  }
  const gone = [...known.values()].filter((id) => !ids.includes(id));
  if (gone.length) await send('remove', { ids: gone });

  const playlist = (await getPlaylists()).find((p) => p.folder === folder.id);
  // Songs the user added by hand from elsewhere stay in the playlist.
  const others = (await getTracks()).filter((t) => t.folder !== folder.id).map((t) => t.id);
  const trackIds = [...ids, ...(playlist?.trackIds.filter((id) => others.includes(id)) ?? [])];
  const playlistId = await savePlaylist({ ...playlist, name: playlist?.name ?? folder.handle.name, folder: folder.id, trackIds });
  await show(playlistId);
  if (skipped.length) $('error').textContent = `Could not add: ${skipped.join(', ')}`;
  else if (!ids.length) $('error').textContent = 'No MP3, FLAC, WAV or OGG files found.';
}

async function mountFolder() {
  let handle;
  try {
    handle = await showDirectoryPicker({ id: 'music', mode: 'read' });
  } catch (err) {
    if (err.name !== 'AbortError') $('error').textContent = `Could not open the folder: ${err.message}`;
    return;
  }
  // Picking a folder that is already mounted rescans it.
  for (const folder of await getFolders()) {
    if (await folder.handle.isSameEntry(handle)) return scan(folder);
  }
  const id = Date.now();
  await saveFolder({ id, handle });
  await scan({ id, handle });
}

async function rescan(playlist) {
  const folder = folders.find((f) => f.id === playlist.folder);
  if (!folder || !(await allowed({ folder: folder.id }))) return;
  try {
    await scan(folder);
  } catch {
    $('error').textContent = 'Could not read the folder. Has it been moved or deleted?';
  }
}

function confirmUnmount(playlist, then) {
  confirmDelete('Unmount folder?', `“${playlist.name}” and its songs will be removed from this player. The files on your computer are not touched.`, 'Unmount', async () => {
    const ids = (await getTracks()).filter((t) => t.folder === playlist.folder).map((t) => t.id);
    await send('remove', { ids });
    await removePlaylist(playlist.id);
    await removeFolder(playlist.folder);
    await then();
  });
}

// Folders can hold cover art and other files, so keep only audio files, in path order.
function addFolderFiles(files, folderName) {
  const path = (f) => f.webkitRelativePath || f.name;
  const mp3s = files
    .filter((f) => AUDIO_FILE.test(f.name) && !f.name.startsWith('._'))
    .sort((a, b) => path(a).localeCompare(path(b), undefined, { numeric: true }));
  if (!mp3s.length) return void ($('error').textContent = 'No MP3, FLAC, WAV or OGG files found.');
  return addFiles(mp3s, folderName);
}

// Expands a dropped file or folder, including subfolders.
async function filesIn(entry) {
  if (entry.isFile) return [await new Promise((resolve, reject) => entry.file(resolve, reject))];
  const reader = entry.createReader();
  const found = [];
  // readEntries returns results in batches until it returns an empty one.
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) return found;
    for (const child of batch.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) {
      found.push(...(await filesIn(child)));
    }
  }
}

$('add-link').addEventListener('click', askLinks);
$('add').addEventListener('click', () => openDialog(
  'Add music',
  closingItem('note', 'Songs', () => $('files').click()),
  closingItem('folder', 'Folder (copies the songs)', () => $('folder').click()),
  closingItem('folder', 'Mount folder (no copying)', mountFolder),
));
$('files').addEventListener('change', async (e) => {
  await addFiles([...e.target.files]);
  e.target.value = '';
});
$('folder').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  await addFolderFiles(files, files[0]?.webkitRelativePath.split('/')[0]);
  e.target.value = '';
});

// The saved choice wins; otherwise the CSS follows the system setting.
const systemDark = matchMedia('(prefers-color-scheme: dark)');
const isDark = () => (localStorage.getItem('theme') ?? (systemDark.matches ? 'dark' : 'light')) === 'dark';

function applyTheme() {
  const chosen = localStorage.getItem('theme');
  if (chosen) document.documentElement.dataset.theme = chosen;
  const label = `Switch to ${isDark() ? 'light' : 'dark'} theme`;
  setIcon($('theme'), isDark() ? 'sun' : 'moon');
  $('theme').title = label;
  $('theme').setAttribute('aria-label', label);
}

$('theme').addEventListener('click', () => {
  localStorage.setItem('theme', isDark() ? 'light' : 'dark');
  applyTheme();
});
systemDark.addEventListener('change', applyTheme);
applyTheme();

for (const mode of ['offline', 'online', 'youtube']) {
  $(`mode-${mode}`).addEventListener('click', () => send('mode', { mode }));
}
for (const id of Object.keys(pickers)) $(id).addEventListener('click', () => filterPicker(id));
let typing;
$('station-search').addEventListener('input', () => {
  clearTimeout(typing);
  typing = setTimeout(loadStations, 400);
});

$('view-menu').addEventListener('click', viewMenu);
$('search').addEventListener('input', renderList);
$('play-all').addEventListener('click', () => {
  if (player.playlistId === viewId && player.currentId !== null) return toggle();
  const list = viewTracks();
  if (!list.length) return;
  const start = player.shuffle ? list[Math.floor(Math.random() * list.length)] : list[0];
  playTrack(start, viewId);
});

$('toggle').addEventListener('click', () => {
  if (shownMode === 'online' && !player.station) return void (stations.length && playStation(stations[0]));
  toggle();
});
// These can start a song, so folder access is checked while there is still a click to ask with.
const currentTrack = () => tracks.find((t) => t.id === player.currentId) ?? viewTracks()[0];
async function toggle() {
  if (player.playing || shownMode === 'online' || (await allowed(currentTrack()))) await send('toggle');
}
for (const cmd of ['next', 'prev']) {
  $(cmd).addEventListener('click', async () => (shownMode === 'online' || (await allowed(currentTrack()))) && send(cmd));
}
for (const cmd of ['shuffle', 'repeat']) {
  $(cmd).addEventListener('click', () => send(cmd));
}
$('volume').addEventListener('input', (e) => {
  fill(e.target);
  $('volume-number').value = Math.round(e.target.value * 100);
  showLevel(e.target.value);
  send('volume', { value: Number(e.target.value) });
});
$('volume-number').addEventListener('input', (e) => {
  if (e.target.value === '') return; // still typing
  const value = Math.min(Math.max(Number(e.target.value), 0), 100) / 100;
  $('volume').value = value;
  fill($('volume'));
  showLevel(value);
  send('volume', { value });
});
// Leaving the box shows the value actually in use.
$('volume-number').addEventListener('change', (e) => (e.target.value = Math.round($('volume').value * 100)));
$('seek').addEventListener('input', (e) => {
  seeking = true;
  fill(e.target);
  $('elapsed').textContent = format(Number(e.target.value));
});
$('seek').addEventListener('change', async (e) => {
  await send('seek', { time: Number(e.target.value) });
  seeking = false;
});

addEventListener('dragover', (e) => {
  e.preventDefault();
  if (shownMode === 'offline') document.body.classList.add('dragging');
});
addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) document.body.classList.remove('dragging');
});
addEventListener('drop', async (e) => {
  e.preventDefault();
  document.body.classList.remove('dragging');
  if (shownMode !== 'offline') return;
  // Entries must be read before the first await, while the drop data is still available.
  const entries = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry()).filter(Boolean);
  const files = [];
  for (const entry of entries) {
    const found = await filesIn(entry);
    // A file dropped on its own is kept, so an unplayable one gets reported.
    files.push(...(entry.isFile ? found : found.filter((f) => AUDIO_FILE.test(f.name) && !f.name.startsWith('._'))));
  }
  const folderName = entries.length === 1 && entries[0].isDirectory ? entries[0].name : undefined;
  if (files.length) await addFiles(files, folderName);
  else $('error').textContent = 'No MP3, FLAC, WAV or OGG files found.';
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'state') render(msg.state);
});

await refresh();
await send('get');
// Open on the playlist that was last played.
if (player.playlistId !== null) await show(player.playlistId);
