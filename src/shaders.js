/* GLSL ES 3.00 sources.
 *
 * Pipeline, per new source frame:
 *   ME_FS    block matching on an image pyramid, coarsest level first. Each finer level searches a window
 *            around the vector inherited from the level above (the coarsest level searches +-8 px exhaustively).
 *   PROP_FS  neighbour propagation: a block also tries its neighbours' vectors (distance 1 and 3), so a block
 *            that found the true motion of thin, fast detail (text) can pass it on to the ones that missed it.
 *   DENSE_FS per-pixel choice between the vectors of the surrounding blocks (and "no motion"), picked by
 *            how well each one makes previous and current frame agree. Gives clean edges around text.
 * Per display refresh:
 *   WARP_FS  builds the in-between frame by sampling both source frames along the chosen vector.
 *
 * Vector textures are RGBA16F: xy = vector in the finest analysis level's pixels, z = confidence.
 */
(() => {
  'use strict';

  const VS = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

  // Shared by ME_FS and PROP_FS: SAD of a 4x4-pixel block (sampled as a 4x4 grid, stride 2) between frames.
  const BLOCK_SAD = `
float cs[16];
vec2 gUv;
vec2 gC0;
float gBestCost;
float gBestSad;
vec2 gBestD;

float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }

void loadCurrentBlock() {
  gUv = gl_FragCoord.xy * 4.0 / uA;
  for (int k = 0; k < 16; k++) {
    vec2 o = (vec2(float(k & 3), float(k >> 2)) - 1.5) * 2.0;
    cs[k] = luma(textureLod(uCur, gUv + o / uA, uLod).rgb);
  }
  gBestCost = 1e9;
  gBestSad = 0.0;
  gBestD = vec2(0.0);
}

float sadAt(vec2 d) {
  float s = 0.0;
  for (int k = 0; k < 16; k++) {
    vec2 o = (vec2(float(k & 3), float(k >> 2)) - 1.5) * 2.0;
    s += abs(cs[k] - luma(textureLod(uPrev, gUv + (o - d) / uA, uLod).rgb));
  }
  return s;
}

// candidate cost = SAD + a small pull towards the predicted vector gC0 (breaks ties in flat areas)
void tryD(vec2 d) {
  float s = sadAt(d);
  float c = s + 0.003 * (abs(d.x - gC0.x) + abs(d.y - gC0.y));
  if (c < gBestCost) { gBestCost = c; gBestSad = s; gBestD = d; }
}

float confidence() {
  return 1.0 - smoothstep(0.05, 0.16, gBestSad / 16.0);
}
`;

  const ME_FS = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uPrev;
uniform sampler2D uCur;
uniform sampler2D uInit;   // vectors of the next coarser level
uniform vec2 uA;           // analysis size of this level
uniform float uLod;        // mip level matching that size (fractional is fine)
uniform int uUseInit;
uniform vec2 uInitScale;   // this level's uv -> coarser level's vector-texture coordinates
uniform vec2 uInitMul;     // vector scale between the two levels
uniform int uRad;          // search radius around the inherited vector
out vec4 oColor;
${BLOCK_SAD}
void main() {
  loadCurrentBlock();
  gC0 = vec2(0.0);
  if (uUseInit == 1) {
    vec4 f = texture(uInit, gUv * uInitScale);
    gC0 = floor(f.xy * uInitMul + 0.5);
  }
  // exhaustive search in a (2*uRad+1)^2 window around the inherited vector (around zero on the coarsest level)
  int m = 2 * uRad + 1;
  for (int n = 0; n < 289; n++) {
    if (n >= m * m) break;
    tryD(gC0 + vec2(float(n % m - uRad), float(n / m - uRad)));
  }
  tryD(vec2(0.0));
  oColor = vec4(gBestD, confidence(), 1.0);
}`;

  const PROP_FS = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uPrev;
uniform sampler2D uCur;
uniform sampler2D uSelf;   // this level's vectors from the previous pass
uniform vec2 uA;
uniform float uLod;
uniform int uSub;          // 1: finish with half-pixel refinement
out vec4 oColor;
${BLOCK_SAD}
void main() {
  loadCurrentBlock();
  ivec2 g = ivec2(gl_FragCoord.xy);
  ivec2 sz = textureSize(uSelf, 0);
  vec2 own = texelFetch(uSelf, g, 0).xy;
  gC0 = own;
  tryD(own);
  for (int r = 1; r <= 3; r += 2) {
    for (int n = 0; n < 9; n++) {
      if (n == 4) continue;
      ivec2 o = ivec2(n % 3 - 1, n / 3 - 1) * r;
      tryD(texelFetch(uSelf, clamp(g + o, ivec2(0), sz - 1), 0).xy);
    }
  }
  vec2 ctr = gBestD;
  for (int n = 0; n < 9; n++) {
    tryD(ctr + vec2(float(n % 3 - 1), float(n / 3 - 1)));
  }
  if (uSub == 1) {
    vec2 c2 = gBestD;
    for (int n = 0; n < 9; n++) {
      tryD(c2 + 0.5 * vec2(float(n % 3 - 1), float(n / 3 - 1)));
    }
  }
  oColor = vec4(gBestD, confidence(), 1.0);
}`;

  const DENSE_FS = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uPrev;
uniform sampler2D uCur;
uniform sampler2D uBlk;    // finest level's block vectors
uniform vec2 uA;           // finest analysis size
uniform vec2 uDenseSize;   // size of the dense output
uniform float uLodD;       // mip level matching the dense output
out vec4 oColor;

vec3 blk(ivec2 b) {
  ivec2 sz = textureSize(uBlk, 0);
  return texelFetch(uBlk, clamp(b, ivec2(0), sz - 1), 0).xyz;
}

// how badly vector v (in analysis px) makes the two frames disagree around uv, at the middle time
float mismatch(vec2 uv, vec2 v) {
  vec2 vu = v / uA;
  float e = 0.0;
  for (int k = 0; k < 4; k++) {
    vec2 o = (vec2(float(k & 1), float(k >> 1)) - 0.5) / uDenseSize;
    vec3 p = textureLod(uPrev, uv + o - 0.5 * vu, uLodD).rgb;
    vec3 c = textureLod(uCur, uv + o + 0.5 * vu, uLodD).rgb;
    e += dot(abs(p - c), vec3(1.0));
  }
  return e * 0.25;
}

void main() {
  vec2 uv = gl_FragCoord.xy / uDenseSize;
  ivec2 b0 = ivec2(floor(uv * uA / 4.0));
  vec3 own = blk(b0);
  vec3 best = own;
  float bestE = mismatch(uv, own.xy);
  for (int n = 0; n < 4; n++) {
    ivec2 o = (n == 0) ? ivec2(-1, 0) : ((n == 1) ? ivec2(1, 0) : ((n == 2) ? ivec2(0, -1) : ivec2(0, 1)));
    vec3 c = blk(b0 + o);
    float e = mismatch(uv, c.xy) + 0.004 * (abs(c.x - own.x) + abs(c.y - own.y)) + 0.01;
    if (e < bestE) { bestE = e; best = c; }
  }
  float ez = mismatch(uv, vec2(0.0)) + 0.004 * (abs(own.x) + abs(own.y)) + 0.02;
  if (ez < bestE) { best = vec3(0.0, 0.0, 1.0); }
  oColor = vec4(best, 1.0);
}`;

  const WARP_FS = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uPrev;
uniform sampler2D uCur;
uniform sampler2D uFlow;   // dense vectors (NEAREST), defined at the middle time between the two frames
uniform float uT;
uniform int uMode;         // 0 = blend, 1 = motion
uniform vec2 uA;
in vec2 vUv;
out vec4 oColor;

void main() {
  vec3 p0 = textureLod(uPrev, vUv, 0.0).rgb;
  vec3 c0 = textureLod(uCur, vUv, 0.0).rgb;

  if (uT >= 0.999) { oColor = vec4(c0, 1.0); return; }
  if (uMode == 0) { oColor = vec4(mix(p0, c0, uT), 1.0); return; }

  // The vector field lives at the middle time: look it up where this pixel's content is at t = 0.5
  vec4 d1 = texture(uFlow, vUv);
  vec2 v1 = d1.xy / uA;
  vec4 d2 = texture(uFlow, vUv + (0.5 - uT) * v1);
  vec2 v2 = d2.xy / uA;

  vec3 pw1 = textureLod(uPrev, vUv - uT * v1, 0.0).rgb;
  vec3 cw1 = textureLod(uCur, vUv + (1.0 - uT) * v1, 0.0).rgb;
  vec3 pw2 = textureLod(uPrev, vUv - uT * v2, 0.0).rgb;
  vec3 cw2 = textureLod(uCur, vUv + (1.0 - uT) * v2, 0.0).rgb;
  float e1 = dot(abs(pw1 - cw1), vec3(1.0));
  float e2 = dot(abs(pw2 - cw2), vec3(1.0));

  vec3 cand;
  float err;
  float conf;
  if (e2 < e1) { cand = mix(pw2, cw2, uT); err = e2; conf = d2.z; }
  else         { cand = mix(pw1, cw1, uT); err = e1; conf = d1.z; }

  // zero-motion candidate, slightly penalised
  float eZ = dot(abs(p0 - c0), vec3(1.0)) + 0.03;
  if (eZ < err) { cand = mix(p0, c0, uT); err = eZ; conf = 1.0; }

  // where nothing matches well, show the nearest real frame instead of a ghosted blend
  vec3 nearest = (uT < 0.5) ? p0 : c0;
  float w = (1.0 - smoothstep(0.2, 0.7, err)) * (0.5 + 0.5 * smoothstep(0.05, 0.3, conf));
  oColor = vec4(mix(nearest, cand, w), 1.0);
}`;

  YTFG.Shaders = { VS, ME_FS, PROP_FS, DENSE_FS, WARP_FS };
})();
