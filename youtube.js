// Runs on youtube.com but does nothing unless the service worker says this tab is the player's.
(() => {
  let job = null; // { videoId, position, volume }
  let started = false;
  let timer = null;
  let lastReport = 0;

  const player = () => document.querySelector('#movie_player video');
  const inAd = () => document.querySelector('#movie_player')?.classList.contains('ad-showing');
  const onVideo = () => new URL(location.href).searchParams.get('v') === job.videoId;

  function report(event, extra = {}) {
    const video = player();
    const data = {
      event,
      videoId: job.videoId,
      position: video?.currentTime ?? 0,
      duration: Number.isFinite(video?.duration) ? video.duration : 0,
      ...extra,
    };
    // Fails once the extension has been reloaded, which leaves this script orphaned.
    try {
      chrome.runtime.sendMessage({ type: 'youtube-event', data })?.catch(() => {});
    } catch {}
  }

  function start() {
    started = false;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (started || inAd()) return;
      try {
        await player().play();
      } catch {
        report('error', { message: 'YouTube did not start. Click play once in its tab.' });
      }
    }, 8000);
    const video = player();
    if (video && !video.paused) playing(video);
  }

  function playing(video) {
    if (inAd()) return void (video.volume = job.volume);
    video.volume = job.volume;
    if (!started && Math.abs(video.currentTime - job.position) > 3) video.currentTime = job.position;
    started = true;
    clearTimeout(timer);
    report('play');
  }

  // Media events do not bubble, so listen on the way down. This skips hover previews.
  for (const type of ['playing', 'pause', 'timeupdate', 'ended']) {
    document.addEventListener(type, (e) => {
      const video = e.target;
      if (!job || video !== player()) return;
      if (!onVideo()) {
        // YouTube moved on by itself after our video ended: the player decides what is next.
        if (type === 'playing' && job.done) video.pause();
        return;
      }
      if (type === 'playing') return playing(video);
      if (inAd() || !started) return;
      if (type === 'ended') {
        job.done = true;
        return report('ended');
      }
      if (type === 'timeupdate') {
        if (video.paused || Date.now() - lastReport < 1000) return;
        lastReport = Date.now();
        return report('time');
      }
      if (!video.ended) report('pause');
    }, true);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    reply(true);
    const video = player();
    if (msg.volume !== undefined && job) job.volume = msg.volume;
    if (msg.action === 'play') {
      job = { ...job, position: msg.position, videoId: new URL(location.href).searchParams.get('v'), volume: msg.volume, done: false };
      if (!video) return start();
      if (video.ended || Math.abs(video.currentTime - msg.position) > 3) video.currentTime = msg.position;
      started = true;
      video.volume = job.volume;
      video.play().then(() => report('play'), () => report('error', { message: 'YouTube did not start. Click play once in its tab.' }));
    } else if (!video) return;
    else if (msg.action === 'pause') video.pause();
    else if (msg.action === 'seek' && !inAd()) video.currentTime = msg.position;
    else if (msg.action === 'volume') video.volume = msg.volume;
  });

  chrome.runtime.sendMessage({ type: 'youtube-hello' }).then((current) => {
    if (!current) return;
    job = current;
    if (onVideo()) start();
  }).catch(() => {});
})();
