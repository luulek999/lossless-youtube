/* On-player HUD: the detailed stats panel (Ctrl+F) and the small FPS counter. */
(() => {
  'use strict';

  const settings = YTFG.settings;

  const RULE = '------------------------------------';
  const pad = (label) => (label + '               ').slice(0, 14);

  function styled(el, css) {
    Object.assign(el.style, css);
    return el;
  }

  function statsText(engine) {
    const head = 'FRAME GEN v' + YTFG.Settings.VERSION;
    if (!settings.enabled) return head + '  OFF\n' + RULE + '\nTurn it on from the extension popup.';
    if (!engine) return head + '  WAITING\n' + RULE + '\nNo playing video found yet.';

    const s = engine.getStats();
    let status = s.active ? 'ACTIVE' : 'IDLE (paused / seeking / buffering)';
    if (s.skipped) status = 'SKIPPED (video above the max source fps)';
    if (s.degrade >= 2) status = 'BYPASSED (showing native video)';
    if (s.broken) status = 'UNAVAILABLE';
    const lines = [head + '  ' + status, RULE];
    if (s.broken) {
      lines.push(s.error || 'Unknown error');
      return lines.join('\n');
    }

    const N = s.effN;
    const hz = Math.round(s.hz);
    const custom = settings.mode === 'adaptive' && !settings.matchDisplay;
    const target = custom ? settings.targetFps : s.srcFps * N;
    let targetText;
    if (settings.mode === 'fixed') targetText = 'x' + settings.multiplier + ' fixed -> ' + target.toFixed(0) + ' fps';
    else if (custom) targetText = target.toFixed(0) + ' fps  (x' + N.toFixed(2) + ')';
    else targetText = 'match display -> ' + target.toFixed(0) + ' fps  (x' + N.toFixed(2) + ')';

    const motion = s.modeEff === 'motion' && s.motionOk;
    lines.push(pad('Video') + (s.nativeFps > 0 ? s.nativeFps.toFixed(0) + ' fps native' : '? fps') + '   ' + s.res);
    lines.push(pad('Processed') + s.srcFps.toFixed(0) + ' fps   (callbacks ' + s.cbFps + '/s)');
    lines.push(pad('Frame source') + (s.srcMode === 'poll' ? 'poll (' + s.counter + ')' : 'video callbacks'));
    lines.push(pad('Video->GPU') + s.uploadMs.toFixed(1) + ' ms   total/frame ' + s.procMs.toFixed(1) + ' ms');
    lines.push(pad('Target') + targetText);
    lines.push(pad('Output') + s.outFps + ' fps   (generated ' + s.genFps + '/s)');
    lines.push(pad('Display') + hz + ' Hz' + (s.active && target > hz * 1.02 ? '   CAPPED by display' : ''));
    lines.push(pad('Pacing') + s.paced);
    lines.push(pad('Type') + (motion ? 'Motion-compensated' : 'Blend'));
    if (motion) lines.push(pad('Flow scale') + settings.flowScale + '%' + (settings.performance ? ' (performance)' : '') + '   ' + s.analysis);
    lines.push(pad('Render cost') + s.renderMs.toFixed(2) + ' ms CPU / frame');
    lines.push(pad('Added delay') + '~1 source frame (' + s.interval.toFixed(1) + ' ms)');
    lines.push(pad('Late frames') + s.late);
    if (s.note) lines.push('! ' + s.note);
    if (s.error) lines.push('! ' + s.error);
    return lines.join('\n');
  }

  class Hud {
    constructor() {
      this.statsOn = false;
      this.panel = null;
      this.badge = null;
    }

    toggleStats() { this.statsOn = !this.statsOn; }

    // Nothing to draw (and nothing to look up) unless one of the two displays is on.
    wants() { return this.statsOn || settings.showFps; }

    update(engine, video) {
      const host = video ? (video.closest('.html5-video-player') || video.parentElement) : null;
      const s = engine ? engine.getStats() : null;
      this.syncPanel(host, engine);
      this.syncBadge(host, s);
    }

    clear() {
      this.detach(this.panel);
      this.detach(this.badge);
    }

    detach(el) {
      if (el && el.parentNode) el.parentNode.removeChild(el);
    }

    mount(el, host) {
      if (el.parentNode !== host) host.appendChild(el);
    }

    syncPanel(host, engine) {
      if (!this.statsOn || !host) { this.detach(this.panel); return; }
      if (!this.panel) {
        this.panel = styled(document.createElement('div'), {
          position: 'absolute', top: '12px', left: '12px', zIndex: '2147483647', background: 'rgba(0,0,0,0.75)',
          color: '#9cf0b4', font: '12px/1.4 ui-monospace, Consolas, "Courier New", monospace', padding: '8px 10px',
          borderRadius: '6px', pointerEvents: 'none', whiteSpace: 'pre', userSelect: 'none'
        });
        this.panel.setAttribute('data-ytfg-stats', '1');
      }
      this.mount(this.panel, host);
      this.panel.textContent = statsText(engine);
    }

    syncBadge(host, s) {
      if (!settings.showFps || !host || !s || !s.active) { this.detach(this.badge); return; }
      if (!this.badge) {
        this.badge = styled(document.createElement('div'), {
          position: 'absolute', top: '12px', right: '12px', zIndex: '2147483646', background: 'rgba(0,0,0,0.6)',
          color: '#fff', font: '600 13px/1 system-ui, "Segoe UI", sans-serif', padding: '6px 9px', borderRadius: '6px',
          pointerEvents: 'none', userSelect: 'none', fontVariantNumeric: 'tabular-nums'
        });
        this.badge.setAttribute('data-ytfg-badge', '1');
      }
      this.mount(this.badge, host);
      const src = s.nativeFps > 0 ? s.nativeFps : s.srcFps;
      this.badge.textContent = Math.round(src) + ' \u2192 ' + s.outFps + ' FPS';
    }
  }

  YTFG.Hud = Hud;
})();
