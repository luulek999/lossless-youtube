/* Settings schema shared by the content script and the popup.
 * Everything that reads or writes settings goes through here, so defaults, limits and the
 * migration of settings saved by older versions live in exactly one place.
 */
var YTFG = globalThis.YTFG || (globalThis.YTFG = {});

(() => {
  'use strict';

  const ext = typeof browser !== 'undefined' ? browser : chrome;

  const DEFAULTS = Object.freeze({
    enabled: true,
    type: 'motion',      // 'motion' (motion-compensated) | 'blend'
    mode: 'adaptive',    // 'adaptive' (aim for a frame rate) | 'fixed' (fixed multiplier)
    targetFps: 144,      // adaptive target, 30..1000
    matchDisplay: true,  // adaptive: aim for the monitor's refresh rate instead of targetFps
    multiplier: 2,       // fixed mode, 2..6
    flowScale: 50,       // motion-analysis resolution in %, 25..100 (lower = faster)
    performance: false,  // halves the analysis resolution again
    maxSourceFps: 0,     // skip videos whose fps is above this (0 = never skip)
    showFps: false,      // small "60 -> 180 FPS" counter on the player
    compare: false       // split-screen: original | frame gen
  });

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const toInt = (v, fallback) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : fallback;
  };

  // Turns whatever is stored (including values written by versions <= 1.5) into a valid settings object.
  function normalize(raw) {
    raw = raw || {};
    const s = Object.assign({}, DEFAULTS);

    s.enabled = raw.enabled !== false;

    // <= 1.5 stored the algorithm in `mode` (motion|blend); `type` supersedes it.
    const legacyType = raw.mode === 'motion' || raw.mode === 'blend' ? raw.mode : null;
    s.type = (raw.type !== undefined ? raw.type : legacyType) === 'blend' ? 'blend' : 'motion';
    s.mode = raw.mode === 'fixed' ? 'fixed' : 'adaptive';

    // <= 1.5: targetFps 0 meant "match the display"
    const tf = toInt(raw.targetFps, 0);
    s.targetFps = tf > 0 ? clamp(tf, 30, 1000) : DEFAULTS.targetFps;
    s.matchDisplay = raw.matchDisplay !== undefined ? raw.matchDisplay !== false : !(tf > 0);

    s.multiplier = clamp(toInt(raw.multiplier, DEFAULTS.multiplier), 2, 6);

    // <= 1.5: quality fast|balanced|high
    const legacyFlow = { fast: 25, balanced: 50, high: 100 }[raw.quality];
    const flow = raw.flowScale !== undefined ? toInt(raw.flowScale, DEFAULTS.flowScale) : (legacyFlow || DEFAULTS.flowScale);
    s.flowScale = clamp(Math.round(flow / 5) * 5, 25, 100);

    s.performance = raw.performance === true;

    const max = toInt(raw.maxSourceFps, 0);
    s.maxSourceFps = max > 0 ? clamp(max, 10, 1000) : 0;

    s.showFps = raw.showFps === true;
    s.compare = raw.compare === true;
    return s;
  }

  YTFG.settings = Object.assign({}, DEFAULTS);   // live object; modules keep a reference to it
  YTFG.Settings = {
    DEFAULTS,
    normalize,
    VERSION: (() => { try { return ext.runtime.getManifest().version; } catch (e) { return '?'; } })(),
    load: () => ext.storage.local.get(null).then(normalize),
    apply: (s) => Object.assign(YTFG.settings, s),
    save: (patch) => ext.storage.local.set(patch),
    reset: () => ext.storage.local.clear()
  };
})();
