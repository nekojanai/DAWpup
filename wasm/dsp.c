// DAWpup WASM SIMD DSP Core
// Compiled with: clang --target=wasm32 -O3 -msimd128 -ffast-math -nostdlib -Wl,--no-entry -Wl,--export-all

#include <stdint.h>
#include <wasm_simd128.h>

extern unsigned char __heap_base;
static uintptr_t heap_ptr = 0;

static void* bump_alloc(uint32_t bytes) {
  if (heap_ptr == 0) {
    heap_ptr = ((uintptr_t)&__heap_base + 15u) & ~15u;
  }
  uint32_t aligned = (bytes + 15u) & ~15u;
  uintptr_t ptr = heap_ptr;
  uintptr_t next = ptr + aligned;
  uint32_t cur_pages = __builtin_wasm_memory_size(0);
  uint32_t cur_bytes = cur_pages << 16;
  if (next > cur_bytes) {
    uint32_t need_pages = (uint32_t)((next - cur_bytes + 65535u) >> 16);
    if (__builtin_wasm_memory_grow(0, need_pages) == -1) {
      return 0;
    }
  }
  heap_ptr = next;
  // Zero-initialize allocated memory.
  uint32_t* p32 = (uint32_t*)ptr;
  uint32_t words = aligned >> 2;
  for (uint32_t i = 0; i < words; i++) p32[i] = 0;
  return (void*)ptr;
}

// Shared 128-sample I/O buffers for zero-allocation JS <-> WASM transfer.
static float io_in_l[128];
static float io_in_r[128];
static float io_out_l[128];
static float io_out_r[128];

float* dsp_in_l(void) { return io_in_l; }
float* dsp_in_r(void) { return io_in_r; }
float* dsp_out_l(void) { return io_out_l; }
float* dsp_out_r(void) { return io_out_r; }

// ============================================================================
// Reverb 2 (Freeverb 8-comb + 4-allpass + predelay + early reflections)
// ============================================================================

typedef struct {
  float* comb_buf_l[8];
  float* comb_buf_r[8];
  int32_t comb_len_l[8];
  int32_t comb_len_r[8];
  int32_t comb_idx_l[8];
  int32_t comb_idx_r[8];
  float comb_store_l[8];
  float comb_store_r[8];

  float* ap_buf_l[4];
  float* ap_buf_r[4];
  int32_t ap_len_l[4];
  int32_t ap_len_r[4];
  int32_t ap_idx_l[4];
  int32_t ap_idx_r[4];

  float* pre_buf_l;
  float* pre_buf_r;
  int32_t pre_len;
  int32_t pre_idx;

  float* early_buf_l;
  float* early_buf_r;
  int32_t early_len;
  int32_t early_idx;
  int32_t tap_a[4];
  int32_t tap_b[5];

  float hp_l, hp_r, hp_in_l, hp_in_r;
  float lp_l, lp_r;

  float send_l[128];
  float send_r[128];
  float wet_l[128];
  float wet_r[128];
  float early_out_l[128];
  float early_out_r[128];
} Reverb2State;

static int32_t round_i32(float x) {
  return (int32_t)(x + 0.5f);
}

Reverb2State* reverb2_create(float sample_rate) {
  Reverb2State* s = (Reverb2State*)bump_alloc(sizeof(Reverb2State));
  if (!s) return 0;

  const float scale = sample_rate / 44100.0f;
  const int32_t comb_tunings[8] = {1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617};
  const int32_t ap_tunings[4] = {556, 441, 341, 225};
  const int32_t spread = round_i32(23.0f * scale);

  for (int c = 0; c < 8; c++) {
    int32_t len_l = round_i32((float)comb_tunings[c] * scale);
    if (len_l < 8) len_l = 8;
    int32_t len_r = len_l + spread;
    s->comb_len_l[c] = len_l;
    s->comb_len_r[c] = len_r;
    s->comb_buf_l[c] = (float*)bump_alloc((uint32_t)len_l * sizeof(float));
    s->comb_buf_r[c] = (float*)bump_alloc((uint32_t)len_r * sizeof(float));
  }

  for (int a = 0; a < 4; a++) {
    int32_t len_l = round_i32((float)ap_tunings[a] * scale);
    if (len_l < 8) len_l = 8;
    int32_t len_r = len_l + spread;
    s->ap_len_l[a] = len_l;
    s->ap_len_r[a] = len_r;
    s->ap_buf_l[a] = (float*)bump_alloc((uint32_t)len_l * sizeof(float));
    s->ap_buf_r[a] = (float*)bump_alloc((uint32_t)len_r * sizeof(float));
  }

  const float taps_a[4] = {0.007f, 0.013f, 0.021f, 0.029f};
  const float taps_b[5] = {0.011f, 0.019f, 0.031f, 0.043f, 0.059f};
  for (int t = 0; t < 4; t++) {
    int32_t v = round_i32(taps_a[t] * sample_rate);
    s->tap_a[t] = v < 1 ? 1 : v;
  }
  for (int t = 0; t < 5; t++) {
    int32_t v = round_i32(taps_b[t] * sample_rate);
    s->tap_b[t] = v < 1 ? 1 : v;
  }

  int32_t pre_len = (int32_t)(sample_rate * 0.25f) + 1;
  if (pre_len < 256) pre_len = 256;
  s->pre_len = pre_len;
  s->pre_buf_l = (float*)bump_alloc((uint32_t)pre_len * sizeof(float));
  s->pre_buf_r = (float*)bump_alloc((uint32_t)pre_len * sizeof(float));

  int32_t early_len = (int32_t)(sample_rate * 0.06f) + 1;
  if (early_len < 128) early_len = 128;
  s->early_len = early_len;
  s->early_buf_l = (float*)bump_alloc((uint32_t)early_len * sizeof(float));
  s->early_buf_r = (float*)bump_alloc((uint32_t)early_len * sizeof(float));

  return s;
}

float reverb2_process(
  Reverb2State* s,
  int32_t frames,
  int32_t pre_samples,
  float hp_coef,
  float lp_coef,
  float send_scale,
  float feedback,
  float damp_coef,
  float ap_feedback,
  float width,
  float dry_gain,
  float early_scale,
  float wet_scale,
  int32_t mode
) {
  if (frames > 128) frames = 128;
  const float one_minus_lp = 1.0f - lp_coef;
  const float one_minus_damp = 1.0f - damp_coef;

  // Pass 1: pre-delay, input HP/LP, early reflections.
  int32_t pre_idx = s->pre_idx;
  const int32_t pre_len = s->pre_len;
  float* pre_l = s->pre_buf_l;
  float* pre_r = s->pre_buf_r;
  float hp_l = s->hp_l, hp_r = s->hp_r;
  float hp_in_l = s->hp_in_l, hp_in_r = s->hp_in_r;
  float lp_l = s->lp_l, lp_r = s->lp_r;
  int32_t e_idx = s->early_idx;
  const int32_t early_len = s->early_len;
  float* eb_l = s->early_buf_l;
  float* eb_r = s->early_buf_r;
  const int32_t* taps = mode ? s->tap_b : s->tap_a;
  const int32_t tap_count = mode ? 5 : 4;
  const int has_early = early_scale > 1e-5f;

  for (int32_t i = 0; i < frames; i++) {
    const float dry_l = io_in_l[i];
    const float dry_r = io_in_r[i];

    int32_t read_pre = pre_idx - pre_samples;
    if (read_pre < 0) read_pre += pre_len;
    const float pl = pre_l[read_pre];
    const float pr = pre_r[read_pre];
    pre_l[pre_idx] = dry_l;
    pre_r[pre_idx] = dry_r;
    pre_idx += 1;
    if (pre_idx >= pre_len) pre_idx = 0;

    hp_l = hp_coef * (hp_l + pl - hp_in_l);
    hp_in_l = pl;
    hp_r = hp_coef * (hp_r + pr - hp_in_r);
    hp_in_r = pr;
    lp_l = lp_coef * lp_l + one_minus_lp * hp_l;
    lp_r = lp_coef * lp_r + one_minus_lp * hp_r;
    s->send_l[i] = lp_l * send_scale;
    s->send_r[i] = lp_r * send_scale;

    eb_l[e_idx] = dry_l;
    eb_r[e_idx] = dry_r;
    if (has_early) {
      float el = 0.0f, er = 0.0f;
      for (int32_t t = 0; t < tap_count; t++) {
        int32_t idx = e_idx - taps[t];
        if (idx < 0) idx += early_len;
        float w = ((t & 1) == 0 ? 1.0f : -1.0f) * (1.0f - (float)t * 0.15f);
        el += eb_l[idx] * w;
        er += eb_r[idx] * w;
      }
      s->early_out_l[i] = el * early_scale;
      s->early_out_r[i] = er * early_scale;
    } else {
      s->early_out_l[i] = 0.0f;
      s->early_out_r[i] = 0.0f;
    }
    e_idx += 1;
    if (e_idx >= early_len) e_idx = 0;
  }

  s->pre_idx = pre_idx;
  s->hp_l = hp_l; s->hp_r = hp_r;
  s->hp_in_l = hp_in_l; s->hp_in_r = hp_in_r;
  s->lp_l = lp_l; s->lp_r = lp_r;
  s->early_idx = e_idx;

  // Pass 2: 8 parallel comb filters (L & R).
  float* wl = s->wet_l;
  float* wr = s->wet_r;
  for (int32_t i = 0; i < frames; i++) {
    wl[i] = 0.0f;
    wr[i] = 0.0f;
  }

  for (int c = 0; c < 8; c++) {
    float* bL = s->comb_buf_l[c];
    int32_t iL = s->comb_idx_l[c];
    const int32_t lenL = s->comb_len_l[c];
    float stL = s->comb_store_l[c];
    for (int32_t i = 0; i < frames; i++) {
      float outL = bL[iL];
      stL = outL * one_minus_damp + stL * damp_coef;
      bL[iL] = s->send_l[i] + stL * feedback;
      iL += 1;
      if (iL >= lenL) iL = 0;
      wl[i] += outL;
    }
    s->comb_idx_l[c] = iL;
    s->comb_store_l[c] = stL;

    float* bR = s->comb_buf_r[c];
    int32_t iR = s->comb_idx_r[c];
    const int32_t lenR = s->comb_len_r[c];
    float stR = s->comb_store_r[c];
    for (int32_t i = 0; i < frames; i++) {
      float outR = bR[iR];
      stR = outR * one_minus_damp + stR * damp_coef;
      bR[iR] = s->send_r[i] + stR * feedback;
      iR += 1;
      if (iR >= lenR) iR = 0;
      wr[i] += outR;
    }
    s->comb_idx_r[c] = iR;
    s->comb_store_r[c] = stR;
  }

  // Pass 3: 4 series allpass diffusers (L & R).
  for (int a = 0; a < 4; a++) {
    float* bL = s->ap_buf_l[a];
    int32_t iL = s->ap_idx_l[a];
    const int32_t lenL = s->ap_len_l[a];
    for (int32_t i = 0; i < frames; i++) {
      float w = wl[i];
      float bufOut = bL[iL];
      float y = -ap_feedback * w + bufOut;
      bL[iL] = w + ap_feedback * y;
      iL += 1;
      if (iL >= lenL) iL = 0;
      wl[i] = y;
    }
    s->ap_idx_l[a] = iL;

    float* bR = s->ap_buf_r[a];
    int32_t iR = s->ap_idx_r[a];
    const int32_t lenR = s->ap_len_r[a];
    for (int32_t i = 0; i < frames; i++) {
      float w = wr[i];
      float bufOut = bR[iR];
      float y = -ap_feedback * w + bufOut;
      bR[iR] = w + ap_feedback * y;
      iR += 1;
      if (iR >= lenR) iR = 0;
      wr[i] = y;
    }
    s->ap_idx_r[a] = iR;
  }

  // Pass 4: stereo width + dry/wet mix + tailPeak.
  const float half_width = 0.5f * width;
  float tail_peak = 0.0f;
  for (int32_t i = 0; i < frames; i++) {
    float wL = wl[i];
    float wR = wr[i];
    float aw = (wL < 0.0f ? -wL : wL) + (wR < 0.0f ? -wR : wR);
    if (aw > tail_peak) tail_peak = aw;
    float mid = (wL + wR) * 0.5f;
    float side = (wL - wR) * half_width;
    io_out_l[i] = io_in_l[i] * dry_gain + (s->early_out_l[i] + (mid + side) * wet_scale);
    io_out_r[i] = io_in_r[i] * dry_gain + (s->early_out_r[i] + (mid - side) * wet_scale);
  }
  return tail_peak;
}

// ============================================================================
// Delay 3 (mono / stereo / ping-pong / off, with SVF feedback filter,
// allpass diffusion, saturation, bitcrush, decimation, tone shaping)
// ============================================================================

typedef struct {
  float* buf_l;
  float* buf_r;
  int32_t buf_len;
  int32_t write_idx;

  float sm_l, sm_r;
  int32_t smoothed_init;
  float kp_xfade;
  float kp_prev_l, kp_prev_r;

  float fb_b0, fb_b1, fb_b2, fb_a1, fb_a2;
  float fb_s1_l, fb_s2_l, fb_s1_r, fb_s2_r;

  float* ap_l0; int32_t ap_l0_len; int32_t ap_l0_idx;
  float* ap_l1; int32_t ap_l1_len; int32_t ap_l1_idx;
  float* ap_r0; int32_t ap_r0_len; int32_t ap_r0_idx;
  float* ap_r1; int32_t ap_r1_len; int32_t ap_r1_idx;

  float out_lp_l_z, out_lp_r_z, out_hp_l_z, out_hp_r_z;
  float sr_phase, sr_hold_l, sr_hold_r;
  float tail_peak;
} Delay3State;

Delay3State* delay3_create(float sample_rate) {
  Delay3State* s = (Delay3State*)bump_alloc(sizeof(Delay3State));
  if (!s) return 0;
  int32_t max_frames = (int32_t)(sample_rate * 2.2f);
  if (max_frames < 2048) max_frames = 2048;
  s->buf_len = max_frames;
  s->buf_l = (float*)bump_alloc((uint32_t)max_frames * sizeof(float));
  s->buf_r = (float*)bump_alloc((uint32_t)max_frames * sizeof(float));
  if (!s->buf_l || !s->buf_r) return 0;

  const int32_t base_l = (int32_t)(sample_rate * 0.007f + 0.5f);
  const int32_t base_r = (int32_t)(sample_rate * 0.009f + 0.5f);
  const int32_t offs[4] = {11, 23, 37, 53};
  int32_t lens_l[4]; int32_t lens_r[4];
  for (int i = 0; i < 4; i++) {
    int32_t a = base_l + offs[i];
    int32_t b = base_r + offs[i];
    if (a < 8) a = 8;
    if (b < 8) b = 8;
    lens_l[i] = a;
    lens_r[i] = b;
  }
  s->ap_l0 = (float*)bump_alloc((uint32_t)lens_l[0] * sizeof(float)); s->ap_l0_len = lens_l[0];
  s->ap_l1 = (float*)bump_alloc((uint32_t)lens_l[1] * sizeof(float)); s->ap_l1_len = lens_l[1];
  s->ap_r0 = (float*)bump_alloc((uint32_t)lens_r[0] * sizeof(float)); s->ap_r0_len = lens_r[0];
  s->ap_r1 = (float*)bump_alloc((uint32_t)lens_r[1] * sizeof(float)); s->ap_r1_len = lens_r[1];
  return s;
}

static inline float delay_read(const float* buf, int32_t buf_len, float pos) {
  float p = pos;
  if (p < 0.0f) p += (float)buf_len;
  if (p < 0.0f) p += (float)buf_len;
  else if (p >= (float)buf_len) p -= (float)buf_len;
  int32_t i0 = (int32_t)p;
  float frac = p - (float)i0;
  int32_t i1 = (i0 + 1 >= buf_len) ? 0 : (i0 + 1);
  float a = buf[i0];
  float b = buf[i1];
  return a + (b - a) * frac;
}

static inline float d3_sat(float x, float sat_thresh, float sym_bias, float inv_knee, int32_t sat_type) {
  float shifted = x + sym_bias;
  float out;
  if (sat_type == 0) {
    out = shifted < -sat_thresh ? -sat_thresh : (shifted > sat_thresh ? sat_thresh : shifted);
  } else {
    float driven = shifted * inv_knee;
    float d2 = driven * driven;
    float t = (driven * (27.0f + d2)) / (27.0f + 9.0f * d2);
    out = (t < -1.0f ? -1.0f : (t > 1.0f ? 1.0f : t)) * sat_thresh;
  }
  return out - sym_bias;
}

float delay3_process(
  Delay3State* s,
  int32_t frames,
  int32_t model,
  int32_t keep_pitch,
  float target_l,
  float target_r,
  float slew,
  float kp_xfade_inc,
  int32_t use_diff,
  float ap_gain,
  int32_t use_filter,
  float fb0, float fb1, float fb2, float fa1, float fa2,
  int32_t sat_type, float sat_thresh, float sym_bias, float inv_knee,
  int32_t use_decim, float sr_step, float bit_steps, int32_t use_decim_or_bits,
  float spread, int32_t spread_on,
  int32_t tone_mode, float tone_lp_coef, float tone_hp_coef,
  float wet_in, float wet_out, float dry_gain, float feedback,
  float mono_l_gain, float mono_r_gain
) {
  if (frames > 128) frames = 128;

  float sm_l = s->sm_l;
  float sm_r = s->sm_r;
  float kp_xfade = s->kp_xfade;
  float kp_prev_l = s->kp_prev_l;
  float kp_prev_r = s->kp_prev_r;

  if (!s->smoothed_init) {
    sm_l = target_l;
    sm_r = target_r;
    s->smoothed_init = 1;
  }
  if (keep_pitch) {
    float dl = target_l - sm_l; if (dl < 0.0f) dl = -dl;
    float dr = target_r - sm_r; if (dr < 0.0f) dr = -dr;
    if (dl > 0.5f || dr > 0.5f) {
      kp_prev_l = sm_l;
      kp_prev_r = sm_r;
      sm_l = target_l;
      sm_r = target_r;
      kp_xfade = 0.0f;
    }
  }

  float* buf_l = s->buf_l;
  float* buf_r = s->buf_r;
  const int32_t buf_len = s->buf_len;
  int32_t write_idx = s->write_idx;

  float fs1_l = s->fb_s1_l, fs2_l = s->fb_s2_l;
  float fs1_r = s->fb_s1_r, fs2_r = s->fb_s2_r;

  int32_t ap_l0_idx = s->ap_l0_idx;
  int32_t ap_l1_idx = s->ap_l1_idx;
  int32_t ap_r0_idx = s->ap_r0_idx;
  int32_t ap_r1_idx = s->ap_r1_idx;

  float out_lp_l_z = s->out_lp_l_z, out_lp_r_z = s->out_lp_r_z;
  float out_hp_l_z = s->out_hp_l_z, out_hp_r_z = s->out_hp_r_z;
  float sr_phase = s->sr_phase, sr_hold_l = s->sr_hold_l, sr_hold_r = s->sr_hold_r;
  float tail_peak = 0.0f;

  const float one_minus_lp = 1.0f - tone_lp_coef;

  for (int32_t i = 0; i < frames; i++) {
    const float dry_l = io_in_l[i];
    const float dry_r = io_in_r[i];

    if (!keep_pitch) {
      sm_l += (target_l - sm_l) * slew;
      sm_r += (target_r - sm_r) * slew;
    }

    const float in_wet_l = dry_l * wet_in;
    const float in_wet_r = dry_r * wet_in;
    float wet_l = 0.0f;
    float wet_r = 0.0f;

    if (model == 3) {
      wet_l = in_wet_l;
      wet_r = in_wet_r;
    } else if (model == 0) {
      float tap_now = delay_read(buf_l, buf_len, (float)write_idx - sm_l);
      float tapped = tap_now;
      if (kp_xfade < 1.0f) {
        tapped = delay_read(buf_l, buf_len, (float)write_idx - kp_prev_l) * (1.0f - kp_xfade) + tap_now * kp_xfade;
      }
      float fb = tapped;
      if (use_diff) {
        float o = s->ap_l0[ap_l0_idx];
        float y = -ap_gain * fb + o;
        s->ap_l0[ap_l0_idx] = fb + ap_gain * y;
        ap_l0_idx += 1;
        if (ap_l0_idx >= s->ap_l0_len) ap_l0_idx = 0;
        fb = y;
      }
      fb = d3_sat(fb, sat_thresh, sym_bias, inv_knee, sat_type);
      if (use_decim_or_bits) {
        if (use_decim) {
          sr_phase += sr_step;
          if (sr_phase >= 1.0f) { sr_phase -= 1.0f; sr_hold_l = fb; }
          fb = sr_hold_l;
        }
        if (bit_steps < 65535.0f) {
          float v = fb * bit_steps;
          fb = (v < 0.0f ? -(float)(int32_t)(-v + 0.5f) : (float)(int32_t)(v + 0.5f)) / bit_steps;
        }
      }
      buf_l[write_idx] = in_wet_l + in_wet_r + fb * feedback;
      buf_r[write_idx] = 0.0f;
      wet_l = tapped * mono_l_gain * 1.414f;
      wet_r = tapped * mono_r_gain * 1.414f;
    } else if (model == 2) {
      const float mono_in = (in_wet_l + in_wet_r) * 0.5f;
      float tap_now_l = delay_read(buf_l, buf_len, (float)write_idx - sm_l);
      float tap_now_r = delay_read(buf_r, buf_len, (float)write_idx - sm_r);
      float tap_l = tap_now_l;
      float tap_r = tap_now_r;
      if (kp_xfade < 1.0f) {
        tap_l = delay_read(buf_l, buf_len, (float)write_idx - kp_prev_l) * (1.0f - kp_xfade) + tap_now_l * kp_xfade;
        tap_r = delay_read(buf_r, buf_len, (float)write_idx - kp_prev_r) * (1.0f - kp_xfade) + tap_now_r * kp_xfade;
      }
      float fb_l = tap_l;
      float fb_r = tap_r;
      if (use_diff) {
        float o = s->ap_l0[ap_l0_idx];
        float y = -ap_gain * fb_l + o;
        s->ap_l0[ap_l0_idx] = fb_l + ap_gain * y;
        ap_l0_idx += 1; if (ap_l0_idx >= s->ap_l0_len) ap_l0_idx = 0;
        fb_l = y;
        o = s->ap_r0[ap_r0_idx];
        y = -ap_gain * fb_r + o;
        s->ap_r0[ap_r0_idx] = fb_r + ap_gain * y;
        ap_r0_idx += 1; if (ap_r0_idx >= s->ap_r0_len) ap_r0_idx = 0;
        fb_r = y;
      }
      if (use_filter) {
        float y = fb0 * fb_l + fs1_l;
        fs1_l = fb1 * fb_l - fa1 * y + fs2_l;
        fs2_l = fb2 * fb_l - fa2 * y;
        fb_l = y;
        y = fb0 * fb_r + fs1_r;
        fs1_r = fb1 * fb_r - fa1 * y + fs2_r;
        fs2_r = fb2 * fb_r - fa2 * y;
        fb_r = y;
      }
      fb_l = d3_sat(fb_l, sat_thresh, sym_bias, inv_knee, sat_type);
      fb_r = d3_sat(fb_r, sat_thresh, sym_bias, inv_knee, sat_type);
      if (use_decim_or_bits) {
        if (use_decim) {
          sr_phase += sr_step;
          if (sr_phase >= 1.0f) { sr_phase -= 1.0f; sr_hold_l = fb_l; }
          fb_l = sr_hold_l;
          sr_phase += sr_step;
          if (sr_phase >= 1.0f) { sr_phase -= 1.0f; sr_hold_r = fb_r; }
          fb_r = sr_hold_r;
        }
        if (bit_steps < 65535.0f) {
          float v = fb_l * bit_steps;
          fb_l = (v < 0.0f ? -(float)(int32_t)(-v + 0.5f) : (float)(int32_t)(v + 0.5f)) / bit_steps;
          v = fb_r * bit_steps;
          fb_r = (v < 0.0f ? -(float)(int32_t)(-v + 0.5f) : (float)(int32_t)(v + 0.5f)) / bit_steps;
        }
      }
      buf_l[write_idx] = mono_in + fb_r * feedback;
      buf_r[write_idx] = fb_l * feedback;
      wet_l = tap_l;
      wet_r = tap_r;
    } else {
      float tap_now_l = delay_read(buf_l, buf_len, (float)write_idx - sm_l);
      float tap_now_r = delay_read(buf_r, buf_len, (float)write_idx - sm_r);
      float tap_l = tap_now_l;
      float tap_r = tap_now_r;
      if (kp_xfade < 1.0f) {
        tap_l = delay_read(buf_l, buf_len, (float)write_idx - kp_prev_l) * (1.0f - kp_xfade) + tap_now_l * kp_xfade;
        tap_r = delay_read(buf_r, buf_len, (float)write_idx - kp_prev_r) * (1.0f - kp_xfade) + tap_now_r * kp_xfade;
      }
      float fb_l = tap_l;
      float fb_r = tap_r;
      if (use_diff) {
        float o = s->ap_l0[ap_l0_idx];
        float y = -ap_gain * fb_l + o;
        s->ap_l0[ap_l0_idx] = fb_l + ap_gain * y;
        ap_l0_idx += 1; if (ap_l0_idx >= s->ap_l0_len) ap_l0_idx = 0;
        fb_l = y;
        o = s->ap_l1[ap_l1_idx];
        y = -ap_gain * fb_l + o;
        s->ap_l1[ap_l1_idx] = fb_l + ap_gain * y;
        ap_l1_idx += 1; if (ap_l1_idx >= s->ap_l1_len) ap_l1_idx = 0;
        fb_l = y;
        o = s->ap_r0[ap_r0_idx];
        y = -ap_gain * fb_r + o;
        s->ap_r0[ap_r0_idx] = fb_r + ap_gain * y;
        ap_r0_idx += 1; if (ap_r0_idx >= s->ap_r0_len) ap_r0_idx = 0;
        fb_r = y;
        o = s->ap_r1[ap_r1_idx];
        y = -ap_gain * fb_r + o;
        s->ap_r1[ap_r1_idx] = fb_r + ap_gain * y;
        ap_r1_idx += 1; if (ap_r1_idx >= s->ap_r1_len) ap_r1_idx = 0;
        fb_r = y;
      }
      if (use_filter) {
        float y = fb0 * fb_l + fs1_l;
        fs1_l = fb1 * fb_l - fa1 * y + fs2_l;
        fs2_l = fb2 * fb_l - fa2 * y;
        fb_l = y;
        y = fb0 * fb_r + fs1_r;
        fs1_r = fb1 * fb_r - fa1 * y + fs2_r;
        fs2_r = fb2 * fb_r - fa2 * y;
        fb_r = y;
      }
      fb_l = d3_sat(fb_l, sat_thresh, sym_bias, inv_knee, sat_type);
      fb_r = d3_sat(fb_r, sat_thresh, sym_bias, inv_knee, sat_type);
      if (use_decim_or_bits) {
        if (use_decim) {
          sr_phase += sr_step;
          if (sr_phase >= 1.0f) { sr_phase -= 1.0f; sr_hold_l = fb_l; }
          fb_l = sr_hold_l;
          sr_phase += sr_step;
          if (sr_phase >= 1.0f) { sr_phase -= 1.0f; sr_hold_r = fb_r; }
          fb_r = sr_hold_r;
        }
        if (bit_steps < 65535.0f) {
          float v = fb_l * bit_steps;
          fb_l = (v < 0.0f ? -(float)(int32_t)(-v + 0.5f) : (float)(int32_t)(v + 0.5f)) / bit_steps;
          v = fb_r * bit_steps;
          fb_r = (v < 0.0f ? -(float)(int32_t)(-v + 0.5f) : (float)(int32_t)(v + 0.5f)) / bit_steps;
        }
      }
      buf_l[write_idx] = in_wet_l + fb_l * feedback;
      buf_r[write_idx] = in_wet_r + fb_r * feedback;
      wet_l = tap_l;
      wet_r = tap_r;
    }

    if (spread_on) {
      float mid = (wet_l + wet_r) * 0.5f;
      float side = (wet_l - wet_r) * 0.5f * spread;
      wet_l = mid + side;
      wet_r = mid - side;
    }

    if (tone_mode < 0) {
      out_lp_l_z = tone_lp_coef * out_lp_l_z + one_minus_lp * wet_l;
      out_lp_r_z = tone_lp_coef * out_lp_r_z + one_minus_lp * wet_r;
      wet_l = out_lp_l_z;
      wet_r = out_lp_r_z;
    } else if (tone_mode > 0) {
      float yl = tone_hp_coef * (out_hp_l_z + wet_l);
      out_hp_l_z = wet_l;
      wet_l = yl;
      float yr = tone_hp_coef * (out_hp_r_z + wet_r);
      out_hp_r_z = wet_r;
      wet_r = yr;
    }

    float aw = (wet_l < 0.0f ? -wet_l : wet_l) + (wet_r < 0.0f ? -wet_r : wet_r);
    if (aw > tail_peak) tail_peak = aw;
    io_out_l[i] = dry_l * dry_gain + wet_l * wet_out;
    io_out_r[i] = dry_r * dry_gain + wet_r * wet_out;

    write_idx += 1;
    if (write_idx >= buf_len) write_idx = 0;
    if (kp_xfade < 1.0f) {
      kp_xfade += kp_xfade_inc;
      if (kp_xfade >= 1.0f) kp_xfade = 1.0f;
    }
  }

  s->write_idx = write_idx;
  s->sm_l = sm_l;
  s->sm_r = sm_r;
  s->kp_xfade = kp_xfade;
  s->kp_prev_l = kp_prev_l;
  s->kp_prev_r = kp_prev_r;
  s->fb_s1_l = fs1_l; s->fb_s2_l = fs2_l;
  s->fb_s1_r = fs1_r; s->fb_s2_r = fs2_r;
  s->ap_l0_idx = ap_l0_idx;
  s->ap_l1_idx = ap_l1_idx;
  s->ap_r0_idx = ap_r0_idx;
  s->ap_r1_idx = ap_r1_idx;
  s->out_lp_l_z = out_lp_l_z; s->out_lp_r_z = out_lp_r_z;
  s->out_hp_l_z = out_hp_l_z; s->out_hp_r_z = out_hp_r_z;
  s->sr_phase = sr_phase; s->sr_hold_l = sr_hold_l; s->sr_hold_r = sr_hold_r;
  s->tail_peak = tail_peak;
  return tail_peak;
}

void delay3_set_filter(Delay3State* s, float b0, float b1, float b2, float a1, float a2) {
  s->fb_b0 = b0; s->fb_b1 = b1; s->fb_b2 = b2; s->fb_a1 = a1; s->fb_a2 = a2;
}

// ============================================================================
// OTT (3-band upward + downward multiband compressor)
// ============================================================================

__attribute__((import_module("env"), import_name("exp"))) float js_exp(float);
__attribute__((import_module("env"), import_name("log10"))) float js_log10(float);
__attribute__((import_module("env"), import_name("sin"))) float js_sin(float);
__attribute__((import_module("env"), import_name("cos"))) float js_cos(float);
__attribute__((import_module("env"), import_name("tan"))) float js_tan(float);
__attribute__((import_module("env"), import_name("pow"))) float js_pow(float, float);

#define OTT_XO_LOW 88.3f
#define OTT_XO_HIGH 2500.0f
#define OTT_ATTACK_S 0.005f
#define OTT_RELEASE_S 0.05f
#define OTT_RMS_S 0.0025f
#define OTT_KNEE_DB 6.0f
#define OTT_UP_RATIO 4.0f
#define OTT_DOWN_RATIO_LM 66.7f
#define OTT_DB_FLOOR 1e-10f
#define OTT_DENORMAL_OFFSET 1e-20f
#define OTT_GR_MIN -36.0f
#define OTT_GR_MAX 60.0f
#define OTT_GAIN_MIN 1e-6f
#define OTT_GAIN_MAX 100.0f
#define OTT_INTERNAL_DRIVE_DB 5.2f
#define OTT_CHUNK 16

typedef struct {
  float b0, b1, b2, a1, a2;
  float x1, x2, y1, y2;
} Biquad;

typedef struct {
  float rms_down_l, rms_down_r;
  float env_down_ac, env_down_ra;
  float rms_up_l, rms_up_r;
  float env_up_ac, env_up_ra;
  float meter_gr, level_db, out_db;
} OttBand;

typedef struct {
  float fs;
  Biquad lp_low;
  Biquad hp_high;
  Biquad fl0[2], fl1[2];
  Biquad fr0[2], fr1[2];
  OttBand bands[3];
  float scratch_l[48];
  float scratch_r[48];
  float gain_total[3];
  float band_gain_lin[3];
  float thresholds[3];
  float silent_peak;
} OttState;

static void biquad_coef(Biquad* bq, float fc, float fs, int32_t highpass) {
  const float omega = (2.0f * 3.14159265358979323846f * fc) / fs;
  const float c = js_cos(omega);
  const float s = js_sin(omega);
  const float alpha = s / (2.0f * 0.7071067811865476f);
  const float a0 = 1.0f + alpha;
  if (highpass) {
    bq->b0 = ((1.0f + c) * 0.5f) / a0;
    bq->b1 = -(1.0f + c) / a0;
    bq->b2 = ((1.0f + c) * 0.5f) / a0;
  } else {
    bq->b0 = ((1.0f - c) * 0.5f) / a0;
    bq->b1 = (1.0f - c) / a0;
    bq->b2 = ((1.0f - c) * 0.5f) / a0;
  }
  bq->a1 = (-2.0f * c) / a0;
  bq->a2 = (1.0f - alpha) / a0;
  bq->x1 = 0.0f; bq->x2 = 0.0f; bq->y1 = 0.0f; bq->y2 = 0.0f;
}

OttState* ott_create(float sample_rate) {
  OttState* s = (OttState*)bump_alloc(sizeof(OttState));
  if (!s) return 0;
  s->fs = sample_rate;
  biquad_coef(&s->lp_low, OTT_XO_LOW, sample_rate, 0);
  biquad_coef(&s->hp_high, OTT_XO_HIGH, sample_rate, 1);
  // Fresh band state starts at 0 dB (unity) like the JS idle reset.
  const float fresh = 1.0f;
  for (int b = 0; b < 3; b++) {
    OttBand* band = &s->bands[b];
    band->rms_down_l = fresh; band->rms_down_r = fresh;
    band->rms_up_l = fresh; band->rms_up_r = fresh;
    band->env_down_ac = 0; band->env_down_ra = 0;
    band->env_up_ac = 0; band->env_up_ra = 0;
    band->meter_gr = 0; band->level_db = -36.0f; band->out_db = -36.0f;
  }
  return s;
}

static inline float ott_flush(float x) {
  return (x < OTT_DENORMAL_OFFSET && x > -OTT_DENORMAL_OFFSET) ? 0.0f : x;
}

static inline float ott_clamp(float v, float lo, float hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

static inline float biquad_step(const Biquad* c, Biquad* st, float x) {
  const float y = c->b0 * x + c->b1 * st->x1 + c->b2 * st->x2 - c->a1 * st->y1 - c->a2 * st->y2;
  st->x2 = st->x1; st->x1 = x;
  st->y2 = st->y1; st->y1 = y;
  return y;
}

/** 4th-order (two cascaded biquads) stage, matching the JS LR4 crossover. */
static inline float lr4_step(const Biquad* c, Biquad* pair, float x) {
  return biquad_step(c, &pair[1], biquad_step(c, &pair[0], x));
}

static inline float gain_computer_down(float level_db, float threshold, float slope, float knee) {
  const float overshoot = level_db - threshold;
  const float knee_half = knee * 0.5f;
  if (overshoot <= -knee_half) return 0.0f;
  if (overshoot < knee_half) {
    const float t = overshoot + knee_half;
    return (0.5f * slope * t * t) / knee;
  }
  return slope * overshoot;
}

static inline float gain_computer_up(float level_db, float threshold, float slope, float knee) {
  const float undershoot = threshold - level_db;
  if (undershoot <= 0.0f) return 0.0f;
  if (undershoot > 60.0f) return 0.0f;
  const float knee_half = knee * 0.5f;
  if (undershoot < knee_half) {
    const float t = undershoot + knee_half;
    return (-0.5f * slope * t * t) / knee;
  }
  return -slope * undershoot;
}

static inline float clamp_gr(float gr) {
  return ott_clamp(gr, OTT_GR_MIN, OTT_GR_MAX);
}

static inline float clamp_gain(float g) {
  return ott_clamp(g, OTT_GAIN_MIN, OTT_GAIN_MAX);
}

float ott_process(
  OttState* s,
  int32_t frames,
  float depth,
  float time_scale,
  float upward,
  float downward,
  float in_gain_lin,
  float out_gain_lin,
  float low_gain_lin,
  float mid_gain_lin,
  float high_gain_lin,
  float low_thresh,
  float mid_thresh,
  float high_thresh
) {
  if (frames > 128) frames = 128;
  const float fs = s->fs;
  const float dry_mix = 1.0f - depth;
  const float up_slope = (1.0f - 1.0f / OTT_UP_RATIO) * upward < 0.999f
                           ? (1.0f - 1.0f / OTT_UP_RATIO) * upward : 0.999f;
  const float down_slope_lm_raw = (1.0f - 1.0f / OTT_DOWN_RATIO_LM) * downward;
  const float down_slope_lm = down_slope_lm_raw < 0.999f ? down_slope_lm_raw : 0.999f;
  const float down_slope_hi = downward < 0.999f ? downward : 0.999f;
  float down_slopes[3];
  down_slopes[0] = down_slope_lm;
  down_slopes[1] = down_slope_lm;
  down_slopes[2] = down_slope_hi;
  s->band_gain_lin[0] = low_gain_lin;
  s->band_gain_lin[1] = mid_gain_lin;
  s->band_gain_lin[2] = high_gain_lin;
  s->thresholds[0] = low_thresh;
  s->thresholds[1] = mid_thresh;
  s->thresholds[2] = high_thresh;
  const float ln10_over_20 = 0.11512925464970229f;

  for (int32_t i = 0; i < frames; i += OTT_CHUNK) {
    const int32_t n = (frames - i) < OTT_CHUNK ? (frames - i) : OTT_CHUNK;
    float sum_l[3] = {0.0f, 0.0f, 0.0f};
    float sum_r[3] = {0.0f, 0.0f, 0.0f};

    for (int32_t k = 0; k < n; k++) {
      const float dry_l = io_in_l[i + k];
      const float dry_r = io_in_r[i + k];
      const float xl = ott_flush(dry_l) * in_gain_lin;
      const float xr = ott_flush(dry_r) * in_gain_lin;

      const float low_l = lr4_step(&s->lp_low, s->fl0, xl);
      const float rest_l = xl - low_l;
      const float high_l = lr4_step(&s->hp_high, s->fl1, rest_l);
      const float mid_l = rest_l - high_l;

      const float low_r = lr4_step(&s->lp_low, s->fr0, xr);
      const float rest_r = xr - low_r;
      const float high_r = lr4_step(&s->hp_high, s->fr1, rest_r);
      const float mid_r = rest_r - high_r;

      s->scratch_l[k] = low_l;
      s->scratch_l[16 + k] = mid_l;
      s->scratch_l[32 + k] = high_l;
      s->scratch_r[k] = low_r;
      s->scratch_r[16 + k] = mid_r;
      s->scratch_r[32 + k] = high_r;

      sum_l[0] += low_l * low_l;
      sum_l[1] += mid_l * mid_l;
      sum_l[2] += high_l * high_l;
      sum_r[0] += low_r * low_r;
      sum_r[1] += mid_r * mid_r;
      sum_r[2] += high_r * high_r;
    }

    const float inv_n = 1.0f / (float)n;
    const float alpha_rms = js_exp(-(float)n / (OTT_RMS_S * fs));
    const float one_minus_rms = 1.0f - alpha_rms;
    const float alpha_a = js_exp(-(float)n / (OTT_ATTACK_S * time_scale * fs));
    const float alpha_r = js_exp(-(float)n / (OTT_RELEASE_S * time_scale * fs));

    for (int b = 0; b < 3; b++) {
      OttBand* band = &s->bands[b];
      const float mean_down_l = sum_l[b] * inv_n;
      const float mean_down_r = sum_r[b] * inv_n;
      band->rms_down_l = alpha_rms * band->rms_down_l + one_minus_rms * mean_down_l;
      band->rms_down_r = alpha_rms * band->rms_down_r + one_minus_rms * mean_down_r;

      const float max_down = band->rms_down_l > band->rms_down_r ? band->rms_down_l : band->rms_down_r;
      const float level_down = __builtin_sqrtf(max_down);
      const float level_down_db = 20.0f * js_log10(level_down + OTT_DB_FLOOR);

      const float gr_down_raw = gain_computer_down(level_down_db, s->thresholds[b], down_slopes[b], OTT_KNEE_DB);
      {
        const float released = alpha_r * band->env_down_ra + (1.0f - alpha_r) * gr_down_raw;
        band->env_down_ra = gr_down_raw > released ? gr_down_raw : released;
        band->env_down_ac = alpha_a * band->env_down_ac + (1.0f - alpha_a) * band->env_down_ra;
      }
      const float gr_down = clamp_gr(band->env_down_ac);
      const float gain_down = clamp_gain(js_exp(-gr_down * ln10_over_20));

      const float g_down2 = gain_down * gain_down;
      const float mean_up_l = mean_down_l * g_down2;
      const float mean_up_r = mean_down_r * g_down2;
      band->rms_up_l = alpha_rms * band->rms_up_l + one_minus_rms * mean_up_l;
      band->rms_up_r = alpha_rms * band->rms_up_r + one_minus_rms * mean_up_r;

      const float max_up = band->rms_up_l > band->rms_up_r ? band->rms_up_l : band->rms_up_r;
      const float level_up = __builtin_sqrtf(max_up);
      const float level_up_db = 20.0f * js_log10(level_up + OTT_DB_FLOOR);

      const float gr_up_raw = gain_computer_up(level_up_db, s->thresholds[b], up_slope, OTT_KNEE_DB);
      {
        const float released = alpha_r * band->env_up_ra + (1.0f - alpha_r) * gr_up_raw;
        band->env_up_ra = gr_up_raw > released ? gr_up_raw : released;
        band->env_up_ac = alpha_a * band->env_up_ac + (1.0f - alpha_a) * band->env_up_ra;
      }
      const float gr_up = clamp_gr(band->env_up_ac);
      const float gain_up = clamp_gain(js_exp(-gr_up * ln10_over_20));

      band->meter_gr = gr_down + gr_up;
      band->level_db = level_down_db;
      band->out_db = level_down_db - band->meter_gr;
      s->gain_total[b] = gain_down * gain_up * s->band_gain_lin[b] * out_gain_lin;
    }

    const float g0 = s->gain_total[0];
    const float g1 = s->gain_total[1];
    const float g2 = s->gain_total[2];

    // SIMD-friendly band mix: 4 samples per vector.
    int32_t k = 0;
    for (; k + 4 <= n; k += 4) {
      v128_t l0 = wasm_v128_load(&s->scratch_l[k]);
      v128_t l1 = wasm_v128_load(&s->scratch_l[16 + k]);
      v128_t l2 = wasm_v128_load(&s->scratch_l[32 + k]);
      v128_t wet_l = wasm_f32x4_mul(
        wasm_f32x4_add(
          wasm_f32x4_add(wasm_f32x4_mul(l0, wasm_f32x4_splat(g0)), wasm_f32x4_mul(l1, wasm_f32x4_splat(g1))),
          wasm_f32x4_mul(l2, wasm_f32x4_splat(g2))),
        wasm_f32x4_splat(out_gain_lin));

      v128_t r0 = wasm_v128_load(&s->scratch_r[k]);
      v128_t r1 = wasm_v128_load(&s->scratch_r[16 + k]);
      v128_t r2 = wasm_v128_load(&s->scratch_r[32 + k]);
      v128_t wet_r = wasm_f32x4_mul(
        wasm_f32x4_add(
          wasm_f32x4_add(wasm_f32x4_mul(r0, wasm_f32x4_splat(g0)), wasm_f32x4_mul(r1, wasm_f32x4_splat(g1))),
          wasm_f32x4_mul(r2, wasm_f32x4_splat(g2))),
        wasm_f32x4_splat(out_gain_lin));

      v128_t dry_l = wasm_v128_load(&io_in_l[i + k]);
      v128_t dry_r = wasm_v128_load(&io_in_r[i + k]);
      v128_t outl = wasm_f32x4_add(
        wasm_f32x4_mul(dry_l, wasm_f32x4_splat(dry_mix)),
        wasm_f32x4_mul(wet_l, wasm_f32x4_splat(depth)));
      v128_t outr = wasm_f32x4_add(
        wasm_f32x4_mul(dry_r, wasm_f32x4_splat(dry_mix)),
        wasm_f32x4_mul(wet_r, wasm_f32x4_splat(depth)));
      wasm_v128_store(&io_out_l[i + k], outl);
      wasm_v128_store(&io_out_r[i + k], outr);
    }
    for (; k < n; k++) {
      const float wet_l = (s->scratch_l[k] * g0 + s->scratch_l[16 + k] * g1 + s->scratch_l[32 + k] * g2) * out_gain_lin;
      const float wet_r = (s->scratch_r[k] * g0 + s->scratch_r[16 + k] * g1 + s->scratch_r[32 + k] * g2) * out_gain_lin;
      io_out_l[i + k] = io_in_l[i + k] * dry_mix + wet_l * depth;
      io_out_r[i + k] = io_in_r[i + k] * dry_mix + wet_r * depth;
    }
  }
  return 0.0f;
}

float ott_band_metric(OttState* s, int32_t band, int32_t which) {
  if (!s || band < 0 || band > 2) return 0.0f;
  const OttBand* b = &s->bands[band];
  if (which == 0) return b->meter_gr;
  if (which == 1) return b->level_db;
  return b->out_db;
}


// ============================================================================
// Synth voice renderer (analog / fm / supersaw / wavetable / acid / pluck)
// ============================================================================

#define SYN_MAX_VOICES 16
#define SYN_SIN_SIZE 4096
#define SYN_SIN_MASK 4095
#define SYN_WT_SIZE 2048
#define SYN_WT_MASK 2047
#define SYN_WT_MAX_FRAMES 16
#define SYN_KS_MAX 2048

#define SYN_STAGE_IDLE 0
#define SYN_STAGE_ATTACK 1
#define SYN_STAGE_HOLD 2
#define SYN_STAGE_DECAY 3
#define SYN_STAGE_SUSTAIN 4
#define SYN_STAGE_RELEASE 5

typedef struct {
  int32_t active;
  int32_t note;
  float velocity;
  float pan;
  int32_t start_frame;
  int32_t release_frame;
  float phase_l, phase_r, phase_l2, phase_l3, phase_r2, phase_r3;
  float inc_l, inc_r, inc_l2, inc_l3, inc_r2, inc_r3;
  float env;
  int32_t stage;
  float hold_left;
  float ic1_l, ic2_l, ic1_r, ic2_r;
  float sub_phase, sub_inc;
  float* ks_buf;
  int32_t ks_len, ks_idx;
  float ks_prev;
  int32_t ks_primed;
  float wt_scan;
  int32_t wt_scan_primed;
} SynthVoice;

typedef struct {
  float fs;
  SynthVoice voices[SYN_MAX_VOICES];
  int32_t active_voices;
  float* sin_table;
  float* wt_data;
  int32_t wt_frames;
  uint32_t noise_state;
} SynthState;

SynthState* synth_create(float sample_rate) {
  SynthState* s = (SynthState*)bump_alloc(sizeof(SynthState));
  if (!s) return 0;
  s->fs = sample_rate;
  s->sin_table = (float*)bump_alloc(SYN_SIN_SIZE * sizeof(float));
  s->wt_data = (float*)bump_alloc(SYN_WT_SIZE * SYN_WT_MAX_FRAMES * sizeof(float));
  s->wt_frames = 1;
  s->noise_state = 0x1234567u;
  if (!s->sin_table || !s->wt_data) return 0;
  for (int32_t i = 0; i < SYN_SIN_SIZE; i++) {
    s->sin_table[i] = js_sin((6.283185307179586f * (float)i) / (float)SYN_SIN_SIZE);
  }
  for (int32_t i = 0; i < SYN_MAX_VOICES; i++) {
    SynthVoice* v = &s->voices[i];
    v->ks_buf = (float*)bump_alloc(SYN_KS_MAX * sizeof(float));
    if (!v->ks_buf) return 0;
    v->active = 0;
    v->stage = SYN_STAGE_IDLE;
    v->release_frame = 0x7fffffff;
  }
  return s;
}

float* synth_wt_buffer(SynthState* s) { return s->wt_data; }
void synth_set_wt_frames(SynthState* s, int32_t frames) {
  if (frames < 1) frames = 1;
  if (frames > SYN_WT_MAX_FRAMES) frames = SYN_WT_MAX_FRAMES;
  s->wt_frames = frames;
}
int32_t synth_active_count(SynthState* s) { return s->active_voices; }
void synth_set_active_count(SynthState* s, int32_t n) { s->active_voices = n; }
int32_t synth_voice_active(SynthState* s, int32_t idx) { return s->voices[idx].active; }
int32_t synth_voice_note(SynthState* s, int32_t idx) { return s->voices[idx].note; }
int32_t synth_voice_stage(SynthState* s, int32_t idx) { return s->voices[idx].stage; }
float synth_voice_env(SynthState* s, int32_t idx) { return s->voices[idx].env; }
int32_t synth_voice_start_frame(SynthState* s, int32_t idx) { return s->voices[idx].start_frame; }
int32_t synth_voice_release_frame(SynthState* s, int32_t idx) { return s->voices[idx].release_frame; }
void synth_voice_set_release_frame(SynthState* s, int32_t idx, int32_t frame) { s->voices[idx].release_frame = frame; }
void synth_voice_start_release(SynthState* s, int32_t idx) {
  SynthVoice* v = &s->voices[idx];
  if (!v->active || v->stage == SYN_STAGE_RELEASE || v->stage == SYN_STAGE_IDLE) return;
  v->stage = SYN_STAGE_RELEASE;
}
void synth_voice_reset(SynthState* s, int32_t idx) {
  s->voices[idx].active = 0;
  s->voices[idx].stage = SYN_STAGE_IDLE;
}

void synth_voice_note_on(
  SynthState* s, int32_t idx, int32_t note, float velocity, int32_t start_frame, float pan, float phase_seed
) {
  SynthVoice* v = &s->voices[idx];
  v->active = 1;
  v->note = note;
  v->velocity = velocity;
  v->pan = pan < -1.0f ? -1.0f : (pan > 1.0f ? 1.0f : pan);
  v->start_frame = start_frame;
  v->release_frame = 0x7fffffff;
  v->stage = SYN_STAGE_ATTACK;
  v->env = 0.0f;
  v->hold_left = 0.0f;
  v->phase_l = phase_seed * 0.01f;
  v->phase_r = v->phase_l + 0.5f;
  v->phase_l2 = v->phase_l + 0.17f;
  if (v->phase_l2 >= 1.0f) v->phase_l2 -= 1.0f;
  v->phase_l3 = v->phase_l + 0.41f;
  if (v->phase_l3 >= 1.0f) v->phase_l3 -= 1.0f;
  v->phase_r2 = v->phase_r + 0.23f;
  if (v->phase_r2 >= 1.0f) v->phase_r2 -= 1.0f;
  v->phase_r3 = v->phase_r + 0.67f;
  if (v->phase_r3 >= 1.0f) v->phase_r3 -= 1.0f;
  v->sub_phase = 0.0f;
  v->ks_primed = 0;
  v->ks_idx = 0;
  v->ks_prev = 0.0f;
  v->ic1_l = 0.0f; v->ic2_l = 0.0f;
  v->ic1_r = 0.0f; v->ic2_r = 0.0f;
  v->wt_scan = 0.0f;
  v->wt_scan_primed = 0;
}

void synth_voice_update_oscillator(SynthState* s, int32_t idx, float base_over_sr, float detune_cents) {
  SynthVoice* v = &s->voices[idx];
  v->sub_inc = base_over_sr * 0.5f;
  if (detune_cents == 0.0f) {
    v->inc_l = base_over_sr; v->inc_r = base_over_sr;
    v->inc_l2 = base_over_sr; v->inc_l3 = base_over_sr;
    v->inc_r2 = base_over_sr; v->inc_r3 = base_over_sr;
    return;
  }
  const float step = js_pow(2.0f, detune_cents / 1200.0f);
  const float inv_step = 1.0f / step;
  v->inc_l = base_over_sr * inv_step;
  v->inc_r = base_over_sr * step;
  const float half = __builtin_sqrtf(step);
  const float inv_half = 1.0f / half;
  v->inc_l2 = base_over_sr * inv_half;
  v->inc_l3 = base_over_sr * half;
  v->inc_r2 = base_over_sr * inv_step * inv_half;
  v->inc_r3 = base_over_sr * step * half;
}

static inline float syn_fast_sin(const SynthState* s, float cycles) {
  float fl = (float)(int32_t)cycles;
  if (fl > cycles) fl -= 1.0f;
  const float x = (cycles - fl) * (float)SYN_SIN_SIZE;
  const int32_t i0 = (int32_t)x & SYN_SIN_MASK;
  const int32_t i1 = (i0 + 1) & SYN_SIN_MASK;
  const float a = s->sin_table[i0];
  return a + (s->sin_table[i1] - a) * (x - (float)(int32_t)x);
}

static inline float syn_noise(SynthState* s) {
  uint32_t x = s->noise_state;
  x ^= x << 13;
  x ^= x >> 17;
  x ^= x << 5;
  s->noise_state = x;
  return ((float)x / 4294967296.0f) * 2.0f - 1.0f;
}

static inline float syn_poly_blep(float t, float dt) {
  if (t < dt) {
    const float x = t / dt;
    return x + x - x * x - 1.0f;
  }
  if (t > 1.0f - dt) {
    const float x = (t - 1.0f) / dt;
    return x * x + x + x + 1.0f;
  }
  return 0.0f;
}

static inline float syn_shape(const SynthState* s, int32_t code, float phase, float dt) {
  if (code == 0) return syn_fast_sin(s, phase);
  if (code == 1) {
    float d = phase - 0.5f;
    if (d < 0.0f) d = -d;
    return 1.0f - 4.0f * d;
  }
  if (code == 2) {
    float p2 = phase + 0.5f;
    if (p2 >= 1.0f) p2 -= 1.0f;
    const float base = phase < 0.5f ? 0.6f : -0.6f;
    return base + syn_poly_blep(phase, dt) - syn_poly_blep(p2, dt);
  }
  return (2.0f * phase - 1.0f) * 0.7f - syn_poly_blep(phase, dt);
}

static inline float syn_wt_sample(const SynthState* s, const float* frame_a, const float* frame_b, float ffrac, float phase) {
  const float x = phase * (float)SYN_WT_SIZE;
  const int32_t j0 = (int32_t)x & SYN_WT_MASK;
  const int32_t j1 = (j0 + 1) & SYN_WT_MASK;
  const float frac = x - (float)(int32_t)x;
  const float a0 = frame_a[j0] + (frame_a[j1] - frame_a[j0]) * frac;
  if (ffrac == 0.0f) return a0;
  const float b0 = frame_b[j0] + (frame_b[j1] - frame_b[j0]) * frac;
  return a0 + (b0 - a0) * ffrac;
}

static inline float syn_warp(float p, int32_t mode, float amount) {
  if (amount <= 0.0f) return p;
  if (mode == 1) {
    float q = p + amount * 0.5f;
    if (q >= 1.0f) q -= 1.0f;
    return q;
  }
  if (mode == 2) {
    const float q = p * (1.0f + amount * 7.0f);
    float fl = (float)(int32_t)q;
    if (fl > q) fl -= 1.0f;
    return q - fl;
  }
  if (mode == 3) {
    const float m = p < 0.5f ? p * 2.0f : (1.0f - p) * 2.0f;
    return p + (m - p) * amount;
  }
  const float two_pi = 6.283185307179586f;
  float q = p - (amount * js_sin(two_pi * p)) / two_pi;
  if (q < 0.0f) q += 1.0f;
  else if (q >= 1.0f) q -= 1.0f;
  return q;
}

int32_t synth_voice_render(
  SynthState* s,
  int32_t idx,
  int32_t frames,
  int32_t from,
  int32_t model,
  int32_t wave_code,
  float fm_ratio_in,
  float fm_depth_in,
  float cutoff,
  float resonance,
  float env_amount,
  float attack,
  float hold,
  float decay,
  float sustain,
  float release,
  float gain,
  int32_t wt_warp_mode,
  float wt_warp,
  int32_t wt_unison_in,
  float wt_sub,
  float wt_noise,
  float wt_pos_in,
  int32_t wt_sweep,
  float wt_sweep_rate
) {
  SynthVoice* v = &s->voices[idx];
  if (!v->active) return 0;
  if (frames > 128) frames = 128;
  const float sr = s->fs;
  const float attack_inc = 1.0f / ((attack < 0.001f ? 0.001f : attack) * sr);
  const float decay_coef = js_exp(-1.0f / ((decay < 0.001f ? 0.001f : decay) * sr * 0.35f));
  const float release_coef = js_exp(-1.0f / ((release < 0.001f ? 0.001f : release) * sr * 0.35f));
  const float g = gain * 0.5f;
  const float pan_angle = ((v->pan + 1.0f) * 3.141592653589793f) / 4.0f;
  const float out_gain_l = v->velocity * g * js_cos(pan_angle) * 1.4142f;
  const float out_gain_r = v->velocity * g * js_sin(pan_angle) * 1.4142f;

  const int32_t is_fm = model == 1;
  const int32_t is_supersaw = model == 2;
  const int32_t is_wavetable = model == 3;
  const int32_t is_acid = model == 4;
  const int32_t is_pluck = model == 5;
  const int32_t shape_code = wave_code == 4 ? 0 : wave_code;
  const float two_pi = 6.283185307179586f;
  const float fm_ratio = is_fm ? (fm_ratio_in < 0.25f ? 0.25f : fm_ratio_in) : 1.0f;
  const float fm_depth = is_fm ? (fm_depth_in < 0.0f ? 0.0f : fm_depth_in) : 0.0f;
  int32_t wt_unison = wt_unison_in;
  if (wt_unison < 1) wt_unison = 1;
  if (wt_unison > 3) wt_unison = 3;
  const float wt_norm = 1.0f / (float)wt_unison;
  const float wt_sub_level = wt_sub < 0.0f ? 0.0f : (wt_sub > 1.0f ? 1.0f : wt_sub);
  const float wt_noise_level = wt_noise < 0.0f ? 0.0f : (wt_noise > 1.0f ? 1.0f : wt_noise);
  const float wt_warp_amt = wt_warp < 0.0f ? 0.0f : (wt_warp > 1.0f ? 1.0f : wt_warp);
  const int32_t has_wt_warp = wt_warp_amt > 0.0f;
  const float wt_pos = wt_pos_in < 0.0f ? 0.0f : (wt_pos_in > 1.0f ? 1.0f : wt_pos_in);
  const int32_t sweep_on = is_wavetable && wt_sweep != 0;
  const float sweep_inc = sweep_on ? ((wt_sweep_rate < 0.01f ? 0.01f : wt_sweep_rate) / sr) : 0.0f;
  if (sweep_on) {
    if (!v->wt_scan_primed) {
      v->wt_scan = wt_pos;
      v->wt_scan_primed = 1;
    }
  } else {
    v->wt_scan_primed = 0;
  }

  // Pluck string excitation (once per note).
  if (is_pluck && !v->ks_primed) {
    const float inv_inc = 1.0f / (v->inc_l > 1e-5f ? v->inc_l : 1e-5f);
    int32_t period = (int32_t)(inv_inc + 0.5f);
    if (period < 8) period = 8;
    if (period > SYN_KS_MAX - 1) period = SYN_KS_MAX - 1;
    v->ks_len = period;
    v->ks_idx = 0;
    v->ks_prev = 0.0f;
    float dc = 0.0f;
    for (int32_t k = 0; k < period; k++) {
      const float phase = (float)k / (float)period;
      float sample;
      if (wave_code == 4) {
        sample = syn_noise(s) * 0.85f;
      } else {
        sample = syn_shape(s, shape_code, phase, 1.0f / (float)period) * 0.82f + syn_noise(s) * 0.18f;
      }
      v->ks_buf[k] = sample;
      dc += sample;
    }
    dc /= (float)period;
    for (int32_t k = 0; k < period; k++) v->ks_buf[k] -= dc;
    v->ks_primed = 1;
  }
  float ks_damp = 0.0f;
  if (is_pluck) {
    const float sus = sustain < 0.0f ? 0.0f : (sustain > 1.0f ? 1.0f : sustain);
    ks_damp = (wave_code == 4 ? 0.985f : 0.992f) + sus * 0.007f;
  }

  // Wavetable frame pointers for the non-sweep path.
  const int32_t wt_frames = s->wt_frames;
  const float* wt_frame_a = 0;
  const float* wt_frame_b = 0;
  float wt_ffrac = 0.0f;
  if (is_wavetable) {
    const float fpos = wt_pos * (float)(wt_frames - 1);
    int32_t i0 = (int32_t)fpos;
    if (i0 < 0) i0 = 0;
    if (i0 >= wt_frames) i0 = wt_frames - 1;
    const int32_t i1 = (i0 + 1 < wt_frames) ? (i0 + 1) : i0;
    wt_ffrac = fpos - (float)i0;
    wt_frame_a = s->wt_data + i0 * SYN_WT_SIZE;
    wt_frame_b = s->wt_data + i1 * SYN_WT_SIZE;
  }

  // SVF coefficients for this block.
  const float open = 1.0f - 0.75f * env_amount + 0.75f * env_amount * v->env;
  const float q = 0.55f + resonance * resonance * 17.0f;
  float fc = cutoff * open;
  const float nyq = sr * 0.49f;
  if (fc < 20.0f) fc = 20.0f;
  if (fc > nyq) fc = nyq;
  const float gtan = js_tan((3.141592653589793f * fc) / sr);
  const float k = 1.0f / (q < 0.5f ? 0.5f : q);
  const float a1 = 1.0f / (1.0f + gtan * (gtan + k));
  const float a2 = gtan * a1;
  const float a3 = gtan * a2;

  float phase_l = v->phase_l;
  float phase_r = v->phase_r;
  float env = v->env;
  int32_t stage = v->stage;
  float hold_left = v->hold_left;
  float ic1_l = v->ic1_l, ic2_l = v->ic2_l;
  float ic1_r = v->ic1_r, ic2_r = v->ic2_r;
  float wt_scan = v->wt_scan;
  int32_t start = from > 0 ? from : 0;

  for (int32_t i = start; i < frames; i++) {
    if (stage == SYN_STAGE_ATTACK) {
      env += attack_inc;
      if (env >= 1.0f) {
        env = 1.0f;
        hold_left = (hold > 0.0f ? hold : 0.0f) * sr;
        stage = hold_left > 0.0f ? SYN_STAGE_HOLD : SYN_STAGE_DECAY;
      }
    } else if (stage == SYN_STAGE_DECAY) {
      env = sustain + (env - sustain) * decay_coef;
      if (env - sustain < 0.001f) {
        env = sustain;
        stage = SYN_STAGE_SUSTAIN;
      }
    } else if (stage == SYN_STAGE_SUSTAIN) {
      env = sustain;
    } else if (stage == SYN_STAGE_RELEASE) {
      env *= release_coef;
      if (env < 0.0002f) {
        v->active = 0;
        v->stage = SYN_STAGE_RELEASE;
        v->env = env;
        v->phase_l = phase_l;
        v->phase_r = phase_r;
        v->wt_scan = wt_scan;
        v->ic1_l = ic1_l; v->ic2_l = ic2_l;
        v->ic1_r = ic1_r; v->ic2_r = ic2_r;
        return 0;
      }
    } else if (stage == SYN_STAGE_HOLD) {
      hold_left -= 1.0f;
      if (hold_left <= 0.0f) stage = SYN_STAGE_DECAY;
    }

    phase_l += v->inc_l;
    phase_r += v->inc_r;
    if (phase_l >= 1.0f) phase_l -= 1.0f;
    if (phase_r >= 1.0f) phase_r -= 1.0f;

    float l;
    float r;
    if (is_fm) {
      const float mod_l = syn_shape(s, shape_code, phase_l * fm_ratio, v->inc_l * fm_ratio);
      const float mod_r = syn_shape(s, shape_code, phase_r * fm_ratio, v->inc_r * fm_ratio);
      l = syn_fast_sin(s, phase_l + (fm_depth * mod_l) / two_pi);
      r = syn_fast_sin(s, phase_r + (fm_depth * mod_r) / two_pi);
    } else if (is_supersaw) {
      v->phase_l2 += v->inc_l2;
      v->phase_l3 += v->inc_l3;
      v->phase_r2 += v->inc_r2;
      v->phase_r3 += v->inc_r3;
      if (v->phase_l2 >= 1.0f) v->phase_l2 -= 1.0f;
      if (v->phase_l3 >= 1.0f) v->phase_l3 -= 1.0f;
      if (v->phase_r2 >= 1.0f) v->phase_r2 -= 1.0f;
      if (v->phase_r3 >= 1.0f) v->phase_r3 -= 1.0f;
      l = (syn_shape(s, shape_code, phase_l, v->inc_l)
           + syn_shape(s, shape_code, v->phase_l2, v->inc_l2)
           + syn_shape(s, shape_code, v->phase_l3, v->inc_l3)) * 0.42f;
      r = (syn_shape(s, shape_code, phase_r, v->inc_r)
           + syn_shape(s, shape_code, v->phase_r2, v->inc_r2)
           + syn_shape(s, shape_code, v->phase_r3, v->inc_r3)) * 0.42f;
    } else if (is_wavetable) {
      const float* frame_a = wt_frame_a;
      const float* frame_b = wt_frame_b;
      float ffrac = wt_ffrac;
      if (sweep_on) {
        const float fpos = wt_scan * (float)(wt_frames - 1);
        int32_t i0 = (int32_t)fpos;
        if (i0 < 0) i0 = 0;
        if (i0 >= wt_frames) i0 = wt_frames - 1;
        const int32_t i1 = (i0 + 1 < wt_frames) ? (i0 + 1) : i0;
        ffrac = fpos - (float)i0;
        frame_a = s->wt_data + i0 * SYN_WT_SIZE;
        frame_b = s->wt_data + i1 * SYN_WT_SIZE;
        wt_scan += sweep_inc;
        if (wt_scan >= 1.0f) wt_scan -= 1.0f;
      }
      float sl = syn_wt_sample(s, frame_a, frame_b, ffrac, has_wt_warp ? syn_warp(phase_l, wt_warp_mode, wt_warp_amt) : phase_l);
      float sr2 = syn_wt_sample(s, frame_a, frame_b, ffrac, has_wt_warp ? syn_warp(phase_r, wt_warp_mode, wt_warp_amt) : phase_r);
      if (wt_unison >= 2) {
        v->phase_l2 += v->inc_l2;
        v->phase_r2 += v->inc_r2;
        if (v->phase_l2 >= 1.0f) v->phase_l2 -= 1.0f;
        if (v->phase_r2 >= 1.0f) v->phase_r2 -= 1.0f;
        sl += syn_wt_sample(s, frame_a, frame_b, ffrac, has_wt_warp ? syn_warp(v->phase_l2, wt_warp_mode, wt_warp_amt) : v->phase_l2);
        sr2 += syn_wt_sample(s, frame_a, frame_b, ffrac, has_wt_warp ? syn_warp(v->phase_r2, wt_warp_mode, wt_warp_amt) : v->phase_r2);
      }
      if (wt_unison >= 3) {
        v->phase_l3 += v->inc_l3;
        v->phase_r3 += v->inc_r3;
        if (v->phase_l3 >= 1.0f) v->phase_l3 -= 1.0f;
        if (v->phase_r3 >= 1.0f) v->phase_r3 -= 1.0f;
        sl += syn_wt_sample(s, frame_a, frame_b, ffrac, has_wt_warp ? syn_warp(v->phase_l3, wt_warp_mode, wt_warp_amt) : v->phase_l3);
        sr2 += syn_wt_sample(s, frame_a, frame_b, ffrac, has_wt_warp ? syn_warp(v->phase_r3, wt_warp_mode, wt_warp_amt) : v->phase_r3);
      }
      l = sl * wt_norm;
      r = sr2 * wt_norm;
      if (wt_sub_level > 0.0f) {
        v->sub_phase += v->sub_inc;
        if (v->sub_phase >= 1.0f) v->sub_phase -= 1.0f;
        const float sub = syn_fast_sin(s, v->sub_phase) * wt_sub_level;
        l += sub;
        r += sub;
      }
      if (wt_noise_level > 0.0f) {
        l += syn_noise(s) * wt_noise_level;
        r += syn_noise(s) * wt_noise_level;
      }
    } else if (is_acid) {
      const float raw_l = wave_code == 4 ? syn_noise(s) : syn_shape(s, shape_code, phase_l, v->inc_l);
      const float raw_r = wave_code == 4 ? syn_noise(s) : syn_shape(s, shape_code, phase_r, v->inc_r);
      v->sub_phase += v->sub_inc;
      if (v->sub_phase >= 1.0f) v->sub_phase -= 1.0f;
      const float sub = syn_fast_sin(s, v->sub_phase) * 0.25f;
      const float dl = (raw_l + sub) * 2.2f;
      const float dr = (raw_r + sub) * 2.2f;
      const float dl2 = dl * dl;
      const float dr2 = dr * dr;
      l = (dl * (27.0f + dl2)) / (27.0f + 9.0f * dl2);
      r = (dr * (27.0f + dr2)) / (27.0f + 9.0f * dr2);
    } else if (is_pluck) {
      const int32_t ks_i = v->ks_idx;
      l = v->ks_buf[ks_i];
      r = l;
      const float filtered = 0.5f * (l + v->ks_prev) * ks_damp;
      v->ks_prev = l;
      v->ks_buf[ks_i] = filtered;
      int32_t next_i = ks_i + 1;
      if (next_i >= v->ks_len) next_i = 0;
      v->ks_idx = next_i;
    } else if (wave_code == 4) {
      l = syn_noise(s);
      r = syn_noise(s);
    } else {
      l = syn_shape(s, wave_code, phase_l, v->inc_l);
      r = syn_shape(s, wave_code, phase_r, v->inc_r);
    }

    // Inlined TPT lowpass SVF, L and R sharing coefficients.
    const float v3l = l - ic2_l;
    const float v1l = a1 * ic1_l + a2 * v3l;
    const float v2l = ic2_l + a2 * ic1_l + a3 * v3l;
    ic1_l = 2.0f * v1l - ic1_l;
    ic2_l = 2.0f * v2l - ic2_l;

    const float v3r = r - ic2_r;
    const float v1r = a1 * ic1_r + a2 * v3r;
    const float v2r = ic2_r + a2 * ic1_r + a3 * v3r;
    ic1_r = 2.0f * v1r - ic1_r;
    ic2_r = 2.0f * v2r - ic2_r;

    io_out_l[i] += v2l * env * out_gain_l;
    io_out_r[i] += v2r * env * out_gain_r;
  }

  v->env = env;
  v->stage = stage;
  v->hold_left = hold_left;
  v->phase_l = phase_l;
  v->phase_r = phase_r;
  v->wt_scan = wt_scan;
  v->ic1_l = ic1_l; v->ic2_l = ic2_l;
  v->ic1_r = ic1_r; v->ic2_r = ic2_r;
  return 1;
}


