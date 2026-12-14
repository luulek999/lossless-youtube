/* Frame-generation engine: one instance per <video>.
 *  - detects new video frames (requestVideoFrameCallback, or polling a frame counter when Firefox
 *    delivers too few callbacks), uploads them to the GPU,
 *  - estimates motion and draws in-between frames onto a canvas laid over the video,
 *  - watches its own performance and falls back (Blend, then plain video) if it cannot keep up.
 */
(() => {
  'use strict';

  const settings = YTFG.settings;
  const { VS, ME_FS, PROP_FS, DENSE_FS, WARP_FS } = YTFG.Shaders;
  const CompareView = YTFG.CompareView;

  class Engine {
    constructor(video) {
      this.video = video;
      this.alive = true;
      this.glOk = false;
      this.motionOk = false;
      this.broken = false;
      this.error = '';

      this.active = false;
      this.shown = false;
      this.haveFrame = false;
      this.haveTwo = false;
      this.flowValid = false;
      this.needsRedraw = true;

      this.ci = 0; // index of the texture holding the CURRENT frame
      this.texSize = [[0, 0], [0, 0]];
      this.tex = [null, null];
      this.levels = null; this.levelKey = ''; this.dense = null; this.dummy = null;
      this.aw = 1; this.ah = 1;    // analysis size of the finest level
      this.vw = 0; this.vh = 0;
      this.tPred = 0; this.lastDraw = 0;
      this.autoN = 0; this.autoCand = 0; this.autoCount = 0; this.curN = 2;
      this.paced = 'stepped';
      this.uploadMs = 0; this.procMs = 0; this.cbTimes = [];
      this.texMip = [false, false];
      this.degrade = 0; this.starve = 0; this.lastCheck = 0; this.warmUntil = 0; this.bypassUntil = 0;
      this.nativeFps = 0; this.nTotal = 0; this.nT = 0; this.lastPF = -1; this.lastNow = 0; this.note = '';
      // Frame source: 'rvfc' (requestVideoFrameCallback) or 'poll' (frame counter checked every display refresh).
      // Firefox can deliver far fewer rVFC callbacks than the video has frames, so we switch automatically.
      this.srcMode = 'rvfc'; this.counterIdx = 0; this.lastCount = null; this.cbStarve = 0;
      this.counters = this.buildCounters();

      this.lastMT = null;
      this.interval = 1000 / 30;
      this.intervalN = 0;
      this.tCur = 0;
      this.frameId = 0;
      this.lastFrameId = -1; this.lastT = -1; this.lastGrid = -2; this.lastMode = -1;

      this.srcTimes = []; this.outTimes = []; this.genTimes = [];
      this.tickDt = 1000 / 60; this.lastTick = 0;
      this.late = 0; this.lateFlag = false;
      this.renderMs = 0;
      this.rvfcId = null; this.raf = null;

      this.onFrame = this.onFrame.bind(this);
      this.tick = this.tick.bind(this);
      this.onVideoStop = this.onVideoStop.bind(this);
      this.syncLayout = this.syncLayout.bind(this);
      this.onLost = this.onLost.bind(this);
      this.onRestored = this.onRestored.bind(this);

      if (typeof video.requestVideoFrameCallback !== 'function') {
        this.broken = true;
        this.error = 'requestVideoFrameCallback missing (need Firefox 132+)';
      }

      this.canvas = document.createElement('canvas');
      this.canvas.setAttribute('data-ytfg', '1');
      const st = this.canvas.style;
      st.position = 'absolute';
      st.pointerEvents = 'none';
      st.display = 'none';
      st.margin = '0';
      st.padding = '0';
      st.border = '0';
      st.background = 'transparent';
      (video.parentElement || document.body).insertBefore(this.canvas, video.nextSibling);

      this.compare = new CompareView(this.canvas);
      this.compare.mount(video.parentElement || document.body, this.canvas.nextSibling);

      this.canvas.addEventListener('webglcontextlost', this.onLost, false);
      this.canvas.addEventListener('webglcontextrestored', this.onRestored, false);

      this.initGL();
      this.syncLayout();

      for (const ev of ['pause', 'seeking', 'waiting', 'emptied', 'ended', 'loadstart', 'stalled']) {
        video.addEventListener(ev, this.onVideoStop);
      }
      window.addEventListener('resize', this.syncLayout);
      document.addEventListener('fullscreenchange', this.syncLayout);
      this.ro = new ResizeObserver(this.syncLayout);
      this.ro.observe(video);
      this.mo = new MutationObserver(this.syncLayout);
      this.mo.observe(video, { attributes: true, attributeFilter: ['style', 'class'] });

      if (!this.broken) {
        this.rvfcId = video.requestVideoFrameCallback(this.onFrame);
      }
      this.raf = requestAnimationFrame(this.tick);
    }

    /* ---------- GL setup ---------- */

    initGL() {
      this.glOk = false;
      const gl = this.canvas.getContext('webgl2', {
        alpha: false, antialias: false, depth: false, stencil: false,
        powerPreference: 'high-performance', preserveDrawingBuffer: false
      });
      if (!gl) { this.error = 'WebGL2 not available'; this.broken = true; return; }
      this.gl = gl;

      try {
        this.warp = this.makeProgram(VS, WARP_FS, ['uPrev', 'uCur', 'uFlow', 'uT', 'uMode', 'uA']);
      } catch (e) {
        this.error = 'Shader error: ' + (e && e.message ? e.message : e);
        this.broken = true;
        return;
      }
      try {
        if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('float render targets unavailable');
        this.me = this.makeProgram(VS, ME_FS, ['uPrev', 'uCur', 'uInit', 'uA', 'uLod', 'uUseInit', 'uInitScale', 'uInitMul', 'uRad']);
        this.prop = this.makeProgram(VS, PROP_FS, ['uPrev', 'uCur', 'uSelf', 'uA', 'uLod', 'uSub']);
        this.denseProg = this.makeProgram(VS, DENSE_FS, ['uPrev', 'uCur', 'uBlk', 'uA', 'uDenseSize', 'uLodD']);
        this.motionOk = true;
      } catch (e) {
        this.me = this.prop = this.denseProg = null;
        this.motionOk = false;
        this.error = 'Motion unavailable, using Blend: ' + (e && e.message ? e.message : e);
      }

      this.vao = gl.createVertexArray();
      gl.bindVertexArray(this.vao);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);

      this.tex = [this.makeTexture(), this.makeTexture()];
      this.texSize = [[0, 0], [0, 0]];
      this.dummy = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.dummy);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      this.levels = null; this.levelKey = ''; this.dense = null;
      this.glOk = true;
    }

    makeShader(type, src) {
      const gl = this.gl;
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(s);
        gl.deleteShader(s);
        throw new Error(String(log).slice(0, 300));
      }
      return s;
    }

    makeProgram(vsSrc, fsSrc, uniforms) {
      const gl = this.gl;
      const vs = this.makeShader(gl.VERTEX_SHADER, vsSrc);
      const fs = this.makeShader(gl.FRAGMENT_SHADER, fsSrc);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.bindAttribLocation(prog, 0, 'aPos');
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error('Link: ' + String(gl.getProgramInfoLog(prog)).slice(0, 300));
      }
      const u = {};
      for (const name of uniforms) u[name] = gl.getUniformLocation(prog, name);
      gl.useProgram(prog);
      if (u.uPrev) gl.uniform1i(u.uPrev, 0);
      if (u.uCur) gl.uniform1i(u.uCur, 1);
      if (u.uFlow) gl.uniform1i(u.uFlow, 2);
      if (u.uInit) gl.uniform1i(u.uInit, 3);
      if (u.uSelf) gl.uniform1i(u.uSelf, 3);
      if (u.uBlk) gl.uniform1i(u.uBlk, 3);
      return { prog, u };
    }

    makeTexture() {
      const gl = this.gl;
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    }

    bindTex(unit, tex) {
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
    }

    onLost(e) {
      e.preventDefault();
      this.glOk = false;
      this.deactivate();
    }

    onRestored() {
      this.broken = false;
      this.error = '';
      this.initGL();
      this.needsRedraw = true;
    }

    /* ---------- sizing ---------- */

    syncLayout() {
      if (!this.alive) return;
      const v = this.video, c = this.canvas;
      const w = v.offsetWidth, h = v.offsetHeight;
      if (!w || !h) return;
      const st = c.style;
      const l = v.offsetLeft + 'px', t = v.offsetTop + 'px';
      if (st.left !== l) st.left = l;
      if (st.top !== t) st.top = t;
      if (st.width !== w + 'px') st.width = w + 'px';
      if (st.height !== h + 'px') st.height = h + 'px';
      this.compare.layout(l, t, w + 'px', h + 'px');
      const dpr = window.devicePixelRatio || 1;
      let pw = Math.round(w * dpr), ph = Math.round(h * dpr);
      const sc = Math.min(1, 3840 / pw, 2160 / ph);
      if (sc < 1) { pw = Math.round(pw * sc); ph = Math.round(ph * sc); }
      pw = Math.max(1, pw); ph = Math.max(1, ph);
      if (c.width !== pw || c.height !== ph) {
        c.width = pw; c.height = ph;
        this.needsRedraw = true;
      }
    }

    housekeeping() {
      if (!this.alive) return;
      if (!this.canvas.isConnected && this.video.parentElement) {
        this.video.parentElement.insertBefore(this.canvas, this.video.nextSibling);
        this.needsRedraw = true;
      }
      if (!this.compare.root.isConnected && this.video.parentElement) {
        this.compare.mount(this.video.parentElement, this.canvas.nextSibling);
      }
      this.syncLayout();
    }

    // Analysis pyramid: the finest level's width follows Flow scale (100% = 960 px, Performance halves it);
    // each coarser level is 4x smaller until <= 160 px, then one ~40 px level gives the long range.
    levelWidths() {
      const aw = Math.max(64, Math.min(this.vw, Math.round(960 * (settings.flowScale / 100) * (settings.performance ? 0.5 : 1))));
      const ws = [aw];
      while (ws[ws.length - 1] > 160 && ws.length < 4) ws.push(Math.round(ws[ws.length - 1] / 4));
      if (ws[ws.length - 1] / 40 > 1.2) ws.push(40);
      return ws.reverse();   // coarsest first
    }

    ensureTargets() {
      if (!this.motionOk || this.effMode() !== 'motion') return;   // Blend needs no vector targets
      const ws = this.levelWidths();
      const aw = ws[ws.length - 1];
      const dw = Math.min(this.vw, 2 * aw);
      const dh = Math.max(2, Math.round(dw * this.vh / this.vw));
      const key = ws.join(',') + '|' + this.vw + 'x' + this.vh;
      if (key === this.levelKey && this.levels) return;

      this.freeTargets();
      this.levels = ws.map((w) => {
        const h = Math.max(2, Math.round(w * this.vh / this.vw));
        const fw = Math.ceil(w / 4), fh = Math.ceil(h / 4);
        return { aw: w, ah: h, lod: Math.log2(this.vw / w), fw, fh,
                 targets: [this.makeVectorTarget(fw, fh, false), this.makeVectorTarget(fw, fh, false)], fin: 0 };
      });
      this.dense = this.makeVectorTarget(dw, dh, true);
      this.denseLod = Math.max(0, Math.log2(this.vw / dw));
      const fine = this.levels[this.levels.length - 1];
      this.aw = fine.aw; this.ah = fine.ah;
      this.levelKey = key;
      this.flowValid = false;
    }

    freeTargets() {
      const gl = this.gl;
      const kill = (t) => { if (t) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fbo); } };
      if (this.levels) for (const lv of this.levels) lv.targets.forEach(kill);
      kill(this.dense);
      this.levels = null; this.dense = null; this.levelKey = '';
    }

    // RGBA16F render target holding vectors (xy) and confidence (z).
    makeVectorTarget(w, h, nearest) {
      const gl = this.gl;
      const tex = gl.createTexture();
      this.bindTex(2, tex);
      const filter = nearest ? gl.NEAREST : gl.LINEAR;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (status !== gl.FRAMEBUFFER_COMPLETE) {
        this.motionOk = false;
        this.error = 'Float render targets unsupported, using Blend';
      }
      return { tex, fbo, w, h };
    }

    /* ---------- per-frame work ---------- */

    buildCounters() {
      const v = this.video, out = [];
      for (const name of ['mozPaintedFrames', 'mozPresentedFrames']) {
        try { if (typeof v[name] === 'number') out.push({ name, read: () => v[name] }); } catch (e) { /* ignore */ }
      }
      if (typeof v.getVideoPlaybackQuality === 'function') {
        out.push({ name: 'totalVideoFrames', read: () => v.getVideoPlaybackQuality().totalVideoFrames });
      }
      return out;
    }

    // Adaptive fallback ladder: 0 = as configured, 1 = Blend (cheapest effect), 2 = bypass (native video)
    effMode() { return this.degrade >= 1 ? 'blend' : settings.type; }

    // Width of the image the motion search runs on: flow scale 100% = 960 px, Performance halves it.
    flowTargetWidth() { return Math.max(120, 960 * (settings.flowScale / 100) * (settings.performance ? 0.5 : 1)); }

    skipSource() { return settings.maxSourceFps > 0 && this.nativeFps > settings.maxSourceFps; }

    // Once a second: measure the video's native frame rate and compare with what we actually process.
    // If we cannot keep up, step down the ladder so the result is never worse than the plain video.
    checkPerf(now) {
      if (now - this.lastCheck < 1000) return;
      this.lastCheck = now;
      const v = this.video;
      let total = -1;
      try {
        if (typeof v.getVideoPlaybackQuality === 'function') total = v.getVideoPlaybackQuality().totalVideoFrames;
      } catch (e) { total = -1; }
      if (total >= 0 && this.nT) this.nativeFps = ((total - this.nTotal) * 1000) / (now - this.nT);
      if (total >= 0) { this.nTotal = total; this.nT = now; }
      if (settings.compare) {
        while (this.outTimes.length && this.outTimes[0] < now - 1000) this.outTimes.shift();
        this.compare.setLabels(this.nativeFps, this.outTimes.length);
      }

      if (this.degrade >= 2 && now > this.bypassUntil) {
        this.degrade = 1; this.warmUntil = now + 1500; this.starve = 0;
        this.note = 'Retrying after bypass (Blend mode)';
      }
      if (!this.active || now < this.warmUntil || this.nativeFps < 20) { this.starve = 0; this.cbStarve = 0; return; }

      const cbs = this.cbTimes;
      while (cbs.length && cbs[0] < now - 1000) cbs.shift();
      if (this.srcMode === 'rvfc' && this.counters.length) {
        if (cbs.length < this.nativeFps * 0.8) this.cbStarve++; else this.cbStarve = 0;
        if (this.cbStarve >= 2) {
          this.srcMode = 'poll'; this.lastCount = null; this.cbStarve = 0; this.starve = 0;
          this.warmUntil = now + 1500;
          this.note = 'Firefox sent only ' + cbs.length + ' frame callbacks/s for a ' + this.nativeFps.toFixed(0) + ' fps video: polling the frame counter instead';
          return;
        }
      }

      const s = this.srcTimes;
      while (s.length && s[0] < now - 1000) s.shift();
      if (s.length < this.nativeFps * 0.85) this.starve++; else this.starve = 0;
      if (this.starve >= 2) {
        this.starve = 0;
        if (this.srcMode === 'poll' && this.counterIdx < this.counters.length - 1) {
          this.counterIdx++; this.lastCount = null; this.warmUntil = now + 1500;
          this.note = 'Frame counter did not move; trying ' + this.counters[this.counterIdx].name;
          return;
        }
        this.degrade++;
        this.warmUntil = now + 1500;
        if (this.degrade === 1) this.note = 'Could not keep up: switched to Blend (cheapest)';
        else {
          this.note = 'BYPASSED: processing is slower than the video (' + s.length + ' of ' + this.nativeFps.toFixed(0) + ' fps). Retrying in 20 s';
          this.bypassUntil = now + 20000;
          this.deactivate();
        }
        this.needsRedraw = true;
      }
    }

    canRun() {
      const v = this.video;
      return !!(settings.enabled && this.glOk && !this.broken && this.alive && this.degrade < 2 && !this.skipSource() &&
        !v.paused && !v.seeking && !v.ended && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0);
    }

    onVideoStop() {
      this.deactivate();
    }

    deactivate() {
      if (this.shown) {
        this.canvas.style.display = 'none';
        this.shown = false;
        this.compare.refresh(false);
      }
      this.active = false;
      this.haveFrame = false;
      this.haveTwo = false;
      this.flowValid = false;
      this.lastMT = null;
      this.intervalN = 0;
      this.tPred = 0;
      this.lastPF = -1;
      this.lastCount = null;
    }

    upload(i) {
      const gl = this.gl;
      this.bindTex(0, this.tex[i]);
      const mip = this.effMode() === 'motion' && this.motionOk;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
      const sz = this.texSize[i];
      if (sz[0] !== this.vw || sz[1] !== this.vh) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.video);
        sz[0] = this.vw; sz[1] = this.vh;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.video);
      }
      if (mip) gl.generateMipmap(gl.TEXTURE_2D);
      this.texMip[i] = mip;
    }

    onFrame(now, meta) {
      if (!this.alive) return;
      try { this.rvfcId = this.video.requestVideoFrameCallback(this.onFrame); } catch (e) { /* ignore */ }
      const tNow = performance.now();
      this.cbTimes.push(tNow);
      if (this.cbTimes.length > 600) this.cbTimes.shift();
      if (this.srcMode === 'poll') return;
      const mt = meta && typeof meta.mediaTime === 'number' ? meta.mediaTime : this.video.currentTime;
      const pf = meta && typeof meta.presentedFrames === 'number' ? meta.presentedFrames : -1;
      this.handleFrame(tNow, mt, pf, false, 1);
    }

    // Poll mode: look at the video's frame counter on every display refresh (about 180x/s here).
    pollFrames(now) {
      const c = this.counters[this.counterIdx];
      if (!c) return;
      let n;
      try { n = c.read(); } catch (e) { return; }
      if (typeof n !== 'number') return;
      if (this.lastCount === null) {
        this.lastCount = n;
        this.handleFrame(now, this.video.currentTime, -1, true, 1);
        return;
      }
      if (n === this.lastCount) return;
      const d = Math.max(1, n - this.lastCount);
      this.lastCount = n;
      this.handleFrame(now, this.video.currentTime, -1, true, d);
    }

    handleFrame(tNow, mt, pf, poll, d) {
      const v = this.video;
      if (!this.canRun()) {
        if (this.active || this.shown) this.deactivate();
        return;
      }

      if (!poll) {
        const advanced = (mt !== this.lastMT) || (pf >= 0 && pf !== this.lastPF);
        if (!advanced) return;
        this.lastPF = pf;
      }

      const sameSize = this.vw === v.videoWidth && this.vh === v.videoHeight;
      let cont = false;
      if (this.lastMT !== null && sameSize) {
        let wall = -1;
        if (poll) {
          if (this.lastNow) wall = (tNow - this.lastNow) / d;
        } else {
          const dm = mt - this.lastMT;
          if (dm > 0) wall = (dm / (v.playbackRate || 1)) * 1000;
          else if (this.lastNow) wall = tNow - this.lastNow; // media time not advancing per frame
        }
        if (wall > 1 && wall < 250) {
          cont = true;
          let w = Math.max(2, wall);
          // display-tick-quantised deltas are noisy; the 1 s native frame rate is a steadier interval
          if (poll && this.nativeFps >= 20) w = 1000 / this.nativeFps;
          this.interval = this.intervalN < 3 ? w : this.interval * 0.85 + w * 0.15;
          this.intervalN++;
        } else {
          this.intervalN = 0;
        }
      } else {
        this.intervalN = 0;
      }
      this.lastNow = tNow;
      this.vw = v.videoWidth; this.vh = v.videoHeight;

      const tu = performance.now();
      try {
        this.ensureTargets();
        this.ci = 1 - this.ci;
        this.upload(this.ci);
        if (!cont) this.upload(1 - this.ci);
      } catch (e) {
        this.broken = true;
        this.error = 'Cannot read video frames (' + (e && e.name ? e.name : 'error') + ') - DRM or protected video?';
        this.deactivate();
        return;
      }
      this.uploadMs = this.uploadMs * 0.9 + (performance.now() - tu) * 0.1;

      // Smooth the frame-arrival phase so callback jitter does not become visible judder.
      let T = tNow;
      if (cont && this.tPred) {
        const err = tNow - this.tPred;
        if (Math.abs(err) < this.interval * 0.5) T = this.tPred + err * 0.25;
      }

      this.lastMT = mt;
      this.haveFrame = true;
      this.haveTwo = cont;
      this.frameId++;
      this.tCur = T;
      this.tPred = T + this.interval;
      this.lateFlag = false;
      this.srcTimes.push(tNow);
      this.flowValid = false;
      this.updateN(cont);

      if (cont && this.effMode() === 'motion' && this.motionOk && this.texMip[0] && this.texMip[1]) {
        try { this.runFlow(); } catch (e) { this.motionOk = false; this.error = 'Motion pass failed, using Blend'; }
      }

      this.active = true;
      this.render();
      this.procMs = this.procMs * 0.9 + (performance.now() - tNow) * 0.1;
    }

    // Effective multiplier (float). Fixed: the chosen multiplier. Adaptive: target fps / source fps,
    // or (match display) an integer chosen from the display refresh rate.
    effN() {
      if (settings.mode === 'fixed') return settings.multiplier;
      if (settings.matchDisplay) return this.curN;
      return Math.max(1, settings.targetFps * this.interval / 1000);
    }

    // Match-display mode: pick N so that source fps * N is closest to the display refresh rate.
    updateN(cont) {
      if (settings.mode !== 'adaptive' || !settings.matchDisplay) return;
      if (!cont) { this.curN = this.autoN || 2; return; }
      const src = 1000 / this.interval, hz = 1000 / this.tickDt;
      const want = Math.max(2, Math.min(6, Math.round(hz / src)));
      if (!this.autoN) {
        this.autoN = want; this.autoCount = 0;
      } else if (want !== this.autoN) {
        if (want === this.autoCand) this.autoCount++; else { this.autoCand = want; this.autoCount = 1; }
        if (this.autoCount >= 20) { this.autoN = want; this.autoCount = 0; this.needsRedraw = true; }
      } else {
        this.autoCount = 0;
      }
      this.curN = this.autoN;
    }

    // Motion estimation for the (prev, cur) pair. Passes: for every pyramid level a search (coarsest first),
    // then neighbour propagation (1x on middle levels, 2x on the finest), and finally the dense per-pixel pass.
    runFlow() {
      const gl = this.gl, me = this.me, prop = this.prop;
      const L = this.levels, last = L.length - 1;
      gl.disable(gl.BLEND);

      this.bindTex(0, this.tex[1 - this.ci]);
      this.bindTex(1, this.tex[this.ci]);
      this.bindTex(2, this.dummy);

      for (let k = 0; k <= last; k++) {
        const lv = L[k], up = k > 0 ? L[k - 1] : null;

        gl.useProgram(me.prog);
        this.bindTex(3, up ? up.targets[up.fin].tex : this.dummy);
        gl.bindFramebuffer(gl.FRAMEBUFFER, lv.targets[0].fbo);
        gl.viewport(0, 0, lv.fw, lv.fh);
        gl.uniform2f(me.u.uA, lv.aw, lv.ah);
        gl.uniform1f(me.u.uLod, lv.lod);
        gl.uniform1i(me.u.uUseInit, up ? 1 : 0);
        gl.uniform1i(me.u.uRad, k === last ? 4 : 8);
        if (up) {
          gl.uniform2f(me.u.uInitScale, up.aw / (4 * up.fw), up.ah / (4 * up.fh));
          gl.uniform2f(me.u.uInitMul, lv.aw / up.aw, lv.ah / up.ah);
        }
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        lv.fin = 0;

        const passes = k === 0 ? 0 : (k === last ? 2 : 1);
        for (let it = 0; it < passes; it++) {
          gl.useProgram(prop.prog);
          const src = lv.fin, dst = 1 - lv.fin;
          this.bindTex(3, lv.targets[src].tex);
          gl.bindFramebuffer(gl.FRAMEBUFFER, lv.targets[dst].fbo);
          gl.viewport(0, 0, lv.fw, lv.fh);
          gl.uniform2f(prop.u.uA, lv.aw, lv.ah);
          gl.uniform1f(prop.u.uLod, lv.lod);
          gl.uniform1i(prop.u.uSub, (k === last && it === passes - 1) ? 1 : 0);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          lv.fin = dst;
        }
      }

      // dense pass
      const fine = L[last], d = this.dense, dp = this.denseProg;
      gl.useProgram(dp.prog);
      this.bindTex(3, fine.targets[fine.fin].tex);
      gl.bindFramebuffer(gl.FRAMEBUFFER, d.fbo);
      gl.viewport(0, 0, d.w, d.h);
      gl.uniform2f(dp.u.uA, fine.aw, fine.ah);
      gl.uniform2f(dp.u.uDenseSize, d.w, d.h);
      gl.uniform1f(dp.u.uLodD, this.denseLod);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.flowValid = true;
    }

    render() {
      if (!this.alive || !this.active || !this.haveFrame || !this.glOk) return;
      const N = this.effN();
      const now = performance.now();
      let t = 1;
      let grid = -1;
      let paced = 'stepped';
      if (this.haveTwo) {
        const frac = Math.max(0, (now - this.tCur) / this.interval);
        if (frac > 1.5 && !this.lateFlag) { this.late++; this.lateFlag = true; }
        const srcFps = 1000 / this.interval;
        const hz = 1000 / this.tickDt;
        if (N < 1.05) {
          t = 1; paced = 'off (target <= source)';
        } else if (N * srcFps >= hz * 0.95) {
          // target is at/above what the display can show: continuous time -> even pacing
          t = Math.min(1, frac);
          paced = 'continuous';
        } else {
          // Output frames sit on a fixed time grid of 1/target seconds, so the rate is exactly the
          // target whatever the source fps. The small offset keeps display ticks off grid boundaries.
          const target = N * srcFps;
          grid = Math.floor((now * target) / 1000 + 0.5 * Math.min(1, target / hz));
          const fr = ((grid * 1000) / target - this.tCur) / this.interval;
          t = Math.min(1, Math.max(0, fr));
        }
      }
      const modeEff = (this.effMode() === 'motion' && this.motionOk && this.flowValid) ? 1 : 0;
      const same = this.lastFrameId === this.frameId;
      if (!this.needsRedraw && this.lastMode === modeEff) {
        if (grid >= 0 && grid === this.lastGrid) return;               // same output instant -> same image
        if (same && Math.abs(t - this.lastT) < 1e-4) return;
      }
      if (!this.needsRedraw && same && paced === 'continuous' && now - this.lastDraw < this.tickDt * 0.5) return;

      const t0 = performance.now();
      const gl = this.gl, p = this.warp;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.useProgram(p.prog);
      this.bindTex(0, this.tex[1 - this.ci]);
      this.bindTex(1, this.tex[this.ci]);
      this.bindTex(2, this.dense ? this.dense.tex : this.dummy);
      gl.uniform1f(p.u.uT, t);
      gl.uniform1i(p.u.uMode, modeEff);
      gl.uniform2f(p.u.uA, this.aw, this.ah);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      this.lastFrameId = this.frameId; this.lastT = t; this.lastGrid = grid; this.lastMode = modeEff;
      this.lastDraw = now;
      this.paced = paced;
      this.needsRedraw = false;
      if (!this.shown) { this.canvas.style.display = 'block'; this.shown = true; this.compare.refresh(true); }

      this.outTimes.push(now);
      if (t < 0.999) this.genTimes.push(now);
      this.renderMs = this.renderMs * 0.9 + (performance.now() - t0) * 0.1;
    }

    tick() {
      if (!this.alive) return;
      this.raf = requestAnimationFrame(this.tick);
      const now = performance.now();
      if (this.lastTick) {
        const dt = now - this.lastTick;
        if (dt < 100) this.tickDt = this.tickDt * 0.95 + dt * 0.05;
      }
      this.lastTick = now;
      this.checkPerf(now);
      if (this.canRun()) {
        if (this.srcMode === 'poll') this.pollFrames(now);
        if (this.active) this.render();
      } else if (this.active || this.shown) {
        this.deactivate();
      }
    }

    settingsChanged() {
      this.needsRedraw = true;
      this.compare.refresh(this.shown);
      this.degrade = 0; this.starve = 0; this.note = ''; this.warmUntil = performance.now() + 1500;
    }

    /* ---------- stats ---------- */

    getStats() {
      const now = performance.now();
      const cut = now - 1000;
      for (const a of [this.srcTimes, this.outTimes, this.genTimes, this.cbTimes]) {
        while (a.length && a[0] < cut) a.shift();
      }
      const s = this.srcTimes;
      let srcFps = s.length;
      if (s.length >= 2) srcFps = ((s.length - 1) * 1000) / (s[s.length - 1] - s[0]);
      return {
        srcFps,
        outFps: this.outTimes.length,
        genFps: this.genTimes.length,
        hz: 1000 / this.tickDt,
        interval: this.interval,
        renderMs: this.renderMs,
        late: this.late,
        active: this.active,
        error: this.error,
        broken: this.broken,
        motionOk: this.motionOk,
        res: this.vw + 'x' + this.vh,
        analysis: this.aw + 'x' + this.ah,
        curN: this.curN,
        nativeFps: this.nativeFps,
        srcMode: this.srcMode,
        counter: this.counters[this.counterIdx] ? this.counters[this.counterIdx].name : '-',
        cbFps: this.cbTimes.length,
        uploadMs: this.uploadMs,
        procMs: this.procMs,
        note: this.note,
        degrade: this.degrade,
        modeEff: this.effMode(),
        skipped: this.skipSource(),
        effN: this.effN(),
        paced: this.paced
      };
    }

    destroy() {
      this.alive = false;
      const v = this.video;
      try { if (this.rvfcId !== null && typeof v.cancelVideoFrameCallback === 'function') v.cancelVideoFrameCallback(this.rvfcId); } catch (e) { /* ignore */ }
      if (this.raf !== null) cancelAnimationFrame(this.raf);
      for (const ev of ['pause', 'seeking', 'waiting', 'emptied', 'ended', 'loadstart', 'stalled']) {
        v.removeEventListener(ev, this.onVideoStop);
      }
      window.removeEventListener('resize', this.syncLayout);
      document.removeEventListener('fullscreenchange', this.syncLayout);
      if (this.ro) this.ro.disconnect();
      if (this.mo) this.mo.disconnect();
      this.compare.destroy();
      this.canvas.removeEventListener('webglcontextlost', this.onLost, false);
      this.canvas.removeEventListener('webglcontextrestored', this.onRestored, false);
      try {
        const lose = this.gl && this.gl.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
      } catch (e) { /* ignore */ }
      if (this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    }
  }

  YTFG.Engine = Engine;
})();
