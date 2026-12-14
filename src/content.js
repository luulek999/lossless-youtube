/* Bootstrap: picks the player's <video>, runs one Engine on it, and wires settings, hotkeys and the HUD.
 *
 * Hotkeys (YouTube pages only):
 *   Ctrl+F           stats panel (only while a video is playing, otherwise Firefox's find bar opens)
 *   Alt+Shift+G      frame generation on/off
 *   Alt+Shift+C      compare with original on/off
 */
(() => {
  'use strict';

  if (window.__ytFrameGenLoaded) return;
  window.__ytFrameGenLoaded = true;

  const ext = typeof browser !== 'undefined' ? browser : chrome;
  const { Settings, Engine, Hud } = YTFG;
  const settings = YTFG.settings;
  const hud = new Hud();
  let engine = null;

  // Remove leftovers of an older instance (e.g. the add-on was reloaded without refreshing the tab).
  document.querySelectorAll('canvas[data-ytfg], div[data-ytfg-stats], div[data-ytfg-badge], div[data-ytfg-cmp]')
    .forEach((n) => n.remove());

  /* ---------- video lifecycle ---------- */

  function pickVideo() {
    let best = null, bestScore = 0;
    for (const v of document.querySelectorAll('video')) {
      if (!v.isConnected) continue;
      if (v.closest && v.closest('ytd-video-preview, ytd-thumbnail, #inline-preview-player, ytd-moving-thumbnail-renderer')) continue;
      if (v.offsetWidth < 320 || v.offsetHeight < 180 || !v.videoWidth || v.readyState < 2) continue;
      let score = v.offsetWidth * v.offsetHeight;
      if (!v.paused) score *= 4;
      if (engine && engine.video === v) score *= 1.5;
      if (score > bestScore) { bestScore = score; best = v; }
    }
    return best;
  }

  function manage() {
    if (!settings.enabled) {
      if (engine) { engine.destroy(); engine = null; }
      return;
    }
    const v = pickVideo();
    if (engine && (engine.video !== v || !engine.video.isConnected)) {
      engine.destroy();
      engine = null;
    }
    if (!engine && v) engine = new Engine(v);
    else if (engine) engine.housekeeping();
  }

  function refreshHud() {
    if (!hud.wants()) { hud.clear(); return; }
    hud.update(engine, engine ? engine.video : pickVideo());
  }

  /* ---------- settings ---------- */

  function reload() {
    return Settings.load().then((s) => {
      Settings.apply(s);
      if (engine) engine.settingsChanged();
      manage();
      refreshHud();
    }, manage);
  }

  /* ---------- hotkeys ---------- */

  function isTyping(t) {
    return !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''));
  }

  window.addEventListener('keydown', (e) => {
    if (e.metaKey || isTyping(e.target)) return;

    if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.code === 'KeyF' || String(e.key).toLowerCase() === 'f')) {
      const v = engine ? engine.video : pickVideo();
      if (!v || v.paused || v.ended) return;           // not playing: let Firefox open its find bar
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) { hud.toggleStats(); refreshHud(); }
      return;
    }

    if (e.altKey && e.shiftKey && !e.ctrlKey && (e.code === 'KeyG' || e.code === 'KeyC')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat) return;
      if (e.code === 'KeyG') Settings.save({ enabled: !settings.enabled });
      else Settings.save({ compare: !settings.compare });
    }
  }, true);

  /* ---------- start ---------- */

  ext.storage.onChanged.addListener((changes, area) => { if (area === 'local') reload(); });
  document.addEventListener('yt-navigate-finish', manage);
  setInterval(manage, 1000);
  setInterval(refreshHud, 250);
  reload();
})();
