/* Popup: renders the settings form and writes changes straight to storage. */
(() => {
  'use strict';

  const ext = typeof browser !== 'undefined' ? browser : chrome;
  const S = YTFG.Settings;
  const $ = (id) => document.getElementById(id);

  let state = S.normalize({});

  function render() {
    $('enabled').checked = state.enabled;
    $('type').value = state.type;
    $('mode').value = state.mode;
    $('targetFps').value = state.targetFps;
    $('matchDisplay').checked = state.matchDisplay;
    $('multiplier').value = String(state.multiplier);
    $('flowScale').value = state.flowScale;
    $('flowVal').textContent = state.flowScale + '%';
    $('performance').checked = state.performance;
    $('maxSourceFps').value = state.maxSourceFps > 0 ? state.maxSourceFps : '';
    $('showFps').checked = state.showFps;
    $('compare').checked = state.compare;

    const adaptive = state.mode === 'adaptive';
    const motion = state.type === 'motion';
    $('rowTarget').hidden = !adaptive;
    $('rowMatch').hidden = !adaptive;
    $('rowMult').hidden = adaptive;
    $('rowFlow').hidden = !motion;
    $('rowPerf').hidden = !motion;
    // while "match display" is on the target is only a stored fallback: shown dimmed, editing it switches match off
    $('targetFps').closest('.spin').classList.toggle('dim', adaptive && state.matchDisplay);

    for (const sw of document.querySelectorAll('.switch')) {
      sw.querySelector('.swtxt').textContent = sw.querySelector('input').checked ? 'On' : 'Off';
    }
    // keep the slider's filled part in sync (Firefox draws it with ::-moz-range-progress)
    document.body.classList.toggle('off', !state.enabled);
  }

  function commit(patch) {
    S.save(patch);
    state = S.normalize(Object.assign({}, state, patch));
    render();
  }

  // ---- bindings ----
  for (const id of ['enabled', 'matchDisplay', 'performance', 'showFps', 'compare']) {
    $(id).addEventListener('change', (e) => commit({ [id]: e.target.checked }));
  }
  for (const id of ['type', 'mode']) {
    $(id).addEventListener('change', (e) => commit({ [id]: e.target.value }));
  }
  $('multiplier').addEventListener('change', (e) => commit({ multiplier: parseInt(e.target.value, 10) }));

  $('flowScale').addEventListener('input', (e) => { $('flowVal').textContent = e.target.value + '%'; });
  $('flowScale').addEventListener('change', (e) => commit({ flowScale: parseInt(e.target.value, 10) }));

  $('targetFps').addEventListener('change', (e) => {
    const v = parseInt(e.target.value, 10);
    if (Number.isFinite(v)) commit({ targetFps: v, matchDisplay: false });
    else render();                                   // not a number: restore the shown value
  });
  $('maxSourceFps').addEventListener('change', (e) => {
    const v = parseInt(e.target.value, 10);
    commit({ maxSourceFps: Number.isFinite(v) && v > 0 ? v : 0 });   // empty / invalid = Off
  });

  for (const btn of document.querySelectorAll('[data-spin]')) {
    btn.addEventListener('click', () => {
      const key = btn.dataset.spin;
      const dir = parseInt(btn.dataset.dir, 10);
      const cur = state[key];
      if (key === 'maxSourceFps') {
        // 0 means "Off": stepping up from Off starts at 30, stepping down below 10 turns it off again
        const next = cur === 0 ? (dir > 0 ? 30 : 0) : (cur + dir < 10 ? 0 : cur + dir);
        commit({ maxSourceFps: next });
      } else {
        commit(key === 'targetFps' ? { targetFps: cur + dir, matchDisplay: false } : { [key]: cur + dir });
      }
    });
  }

  $('reset').addEventListener('click', () => {
    S.reset().then(() => { state = S.normalize({}); render(); });
  });

  // reflect changes made elsewhere (hotkeys, another popup)
  ext.storage.onChanged.addListener((_, area) => {
    if (area === 'local') S.load().then((s) => { state = s; render(); });
  });

  $('version').textContent = 'Version ' + S.VERSION;
  S.load().then((s) => { state = s; render(); });
})();
