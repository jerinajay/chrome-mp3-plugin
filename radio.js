// Station lookups on the Radio Browser community API (https://api.radio-browser.info). No key needed.
const ENTRY = 'all.api.radio-browser.info';
let servers = null;

// The API asks apps to pick among its mirrors, so one being down does not matter.
async function mirrors() {
  if (servers) return servers;
  try {
    const list = await (await fetch(`https://${ENTRY}/json/servers`, { signal: AbortSignal.timeout(8000) })).json();
    const names = [...new Set(list.map((s) => s.name))].sort(() => Math.random() - 0.5);
    if (names.length) return (servers = [...names, ENTRY]);
  } catch {
    // Fall back to the shared address, and ask for the list again next time.
  }
  return [ENTRY];
}

async function get(path, params = {}) {
  let failure;
  for (const host of await mirrors()) {
    try {
      const res = await fetch(`https://${host}/json/${path}?${new URLSearchParams(params)}`, { signal: AbortSignal.timeout(10000) });
      if (res.ok) return await res.json();
      failure = new Error(`Radio Browser answered ${res.status}`);
    } catch (err) {
      failure = err;
    }
  }
  throw failure;
}

// Most played first. Only HTTPS, non-HLS streams, which the audio element can play reliably.
export async function searchStations({ name, language, countrycode }) {
  const params = { hidebroken: true, is_https: true, order: 'clickcount', reverse: true, limit: 100 };
  if (name) params.name = name;
  if (language) Object.assign(params, { language, languageExact: true });
  if (countrycode) params.countrycode = countrycode;
  const found = await get('stations/search', params);
  return found
    .filter((s) => !s.hls && s.url_resolved.startsWith('https://'))
    .map((s) => ({
      id: s.stationuuid,
      name: s.name.trim() || 'Unnamed station',
      url: s.url_resolved,
      info: [s.country, s.codec, s.bitrate ? `${s.bitrate} kbps` : ''].filter(Boolean).join(' · '),
    }));
}

export const getLanguages = () => get('languages', { hidebroken: true });
export const getCountries = () => get('countries', { hidebroken: true });

// Tells the directory a station was played, which is how its popularity order works.
export const countClick = (id) => get(`url/${encodeURIComponent(id)}`).catch(() => {});
