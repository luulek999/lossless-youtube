/* Split-screen comparison: the canvas is clipped at the mouse position so the untouched video
 * underneath shows on the left and the frame-gen output on the right.
 */
(() => {
  'use strict';

  const settings = YTFG.settings;

  const PILL = {
    position: 'absolute', top: '10px', whiteSpace: 'nowrap', padding: '3px 8px', borderRadius: '4px',
    background: 'rgba(0,0,0,0.65)', color: '#fff', font: '600 12px/1.3 system-ui, sans-serif'
  };

  function box(css) {
    const e = document.createElement('div');
    Object.assign(e.style, css);
    return e;
  }

  class CompareView {
    constructor(canvas) {
      this.canvas = canvas;
      this.split = 0.5;      // 0..1, position of the divider
      this.shown = false;    // is the frame-gen canvas visible?
      this.onMouse = this.onMouse.bind(this);

      this.root = box({ position: 'absolute', pointerEvents: 'none', display: 'none', overflow: 'hidden', margin: '0', padding: '0' });
      this.root.setAttribute('data-ytfg-cmp', '1');
      this.line = box({
        position: 'absolute', top: '0', bottom: '0', left: '50%', width: '2px', marginLeft: '-1px',
        background: '#fff', boxShadow: '0 0 6px rgba(0,0,0,0.8)'
      });
      const knob = box({
        position: 'absolute', left: '50%', top: '50%', width: '30px', height: '30px', marginLeft: '-15px',
        marginTop: '-15px', borderRadius: '50%', background: '#fff', color: '#111', textAlign: 'center',
        font: '700 14px/30px system-ui, sans-serif', boxShadow: '0 1px 6px rgba(0,0,0,0.6)'
      });
      knob.textContent = '\u2194';
      this.labelL = box(Object.assign({}, PILL, { right: '10px' }));
      this.labelR = box(Object.assign({}, PILL, { left: '10px' }));
      this.labelL.textContent = 'Original';
      this.labelR.textContent = 'Frame gen';
      this.line.appendChild(knob);
      this.line.appendChild(this.labelL);
      this.line.appendChild(this.labelR);
      this.root.appendChild(this.line);

      document.addEventListener('mousemove', this.onMouse, true);
    }

    mount(parent, before) {
      parent.insertBefore(this.root, before);
    }

    layout(left, top, width, height) {
      const s = this.root.style;
      s.left = left; s.top = top; s.width = width; s.height = height;
    }

    // Call whenever the canvas is shown/hidden or the compare setting changes.
    refresh(shown) {
      this.shown = shown;
      this.root.style.display = settings.compare && shown ? 'block' : 'none';
      this.apply();
    }

    apply() {
      const pct = (this.split * 100).toFixed(2);
      this.line.style.left = pct + '%';
      this.canvas.style.clipPath = settings.compare ? 'inset(0 0 0 ' + pct + '%)' : '';
    }

    setLabels(nativeFps, outFps) {
      this.labelL.textContent = 'Original' + (nativeFps > 0 ? ' \u00b7 ' + Math.round(nativeFps) + ' fps' : '');
      this.labelR.textContent = 'Frame gen \u00b7 ' + outFps + ' fps';
    }

    onMouse(e) {
      if (!settings.compare || !this.shown) return;
      const r = this.canvas.getBoundingClientRect();
      if (!r.width || e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
      this.split = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
      this.apply();
    }

    destroy() {
      document.removeEventListener('mousemove', this.onMouse, true);
      if (this.root.parentNode) this.root.parentNode.removeChild(this.root);
      this.canvas.style.clipPath = '';
    }
  }

  YTFG.CompareView = CompareView;
})();
