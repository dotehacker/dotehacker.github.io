/* Pawn — a 0.94M-parameter searchless chess transformer, running in the browser.
   Port of d3xvn/pawn (MIT, https://huggingface.co/d3xvn/pawn) from MLX to plain JS.

   The reference runs its blocks in bfloat16; this runs float32 throughout, which
   is strictly more precise (they pick the same move on ~98% of positions).

   64 square tokens -> 8 pre-norm blocks (QK-norm attention + Geometric Attention
   Bias, SwiGLU MLP) -> bilinear from/to policy head (4096 logits) + value head. */

/* ---------- safetensors ---------- */
export async function loadWeights(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`weights: HTTP ${res.status}`);
  const total = +res.headers.get('content-length') || 0;
  let buf;
  if (onProgress && res.body) {
    const reader = res.body.getReader(), chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      onProgress(total ? got / total : 0);
    }
    buf = new Uint8Array(got);
    let o = 0; for (const c of chunks) { buf.set(c, o); o += c.length; }
    buf = buf.buffer;
  } else {
    buf = await res.arrayBuffer();
  }
  const n = Number(new DataView(buf).getBigUint64(0, true));
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, n)));
  const base = 8 + n, T = {};
  for (const k of Object.keys(header)) {
    if (k === '__metadata__') continue;
    const { dtype, shape, data_offsets: [s, e] } = header[k];
    let a;
    if (dtype === 'F32') {
      a = new Float32Array(buf.slice(base + s, base + e));
    } else if (dtype === 'BF16') {
      const u = new Uint16Array(buf.slice(base + s, base + e));
      a = new Float32Array(u.length);
      const dv = new DataView(a.buffer);
      for (let i = 0; i < u.length; i++) dv.setUint32(i * 4, u[i] << 16, true);
    } else throw new Error(`dtype ${dtype}`);
    T[k] = { a, shape };
  }
  return T;
}

/* ---------- math ---------- */
// Abramowitz & Stegun 7.1.26 — |err| < 1.5e-7, ample for float32.
function erf(x) {
  const s = x < 0 ? -1 : 1; x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return s * y;
}
const gelu = (x) => x * 0.5 * (1 + erf(x * Math.SQRT1_2));
const silu = (x) => x / (1 + Math.exp(-x));

// rows x din  @  W[dout][din]^T (+b) -> rows x dout
function linear(out, x, rows, din, W, b, dout) {
  for (let r = 0; r < rows; r++) {
    const xo = r * din, oo = r * dout;
    for (let o = 0; o < dout; o++) {
      let s = b ? b[o] : 0; const wo = o * din;
      for (let i = 0; i < din; i++) s += x[xo + i] * W[wo + i];
      out[oo + o] = s;
    }
  }
  return out;
}
function rmsnorm(out, x, rows, d, w, eps = 1e-5) {
  for (let r = 0; r < rows; r++) {
    const o = r * d; let ss = 0;
    for (let i = 0; i < d; i++) ss += x[o + i] * x[o + i];
    const g = 1 / Math.sqrt(ss / d + eps);
    for (let i = 0; i < d; i++) out[o + i] = x[o + i] * g * w[i];
  }
  return out;
}
function layernorm(out, x, rows, d, w, b, eps = 1e-5) {
  for (let r = 0; r < rows; r++) {
    const o = r * d; let m = 0;
    for (let i = 0; i < d; i++) m += x[o + i];
    m /= d;
    let v = 0;
    for (let i = 0; i < d; i++) { const t = x[o + i] - m; v += t * t; }
    const g = 1 / Math.sqrt(v / d + eps);
    for (let i = 0; i < d; i++) out[o + i] = (x[o + i] - m) * g * w[i] + b[i];
  }
  return out;
}

/* ---------- model ---------- */
export class Pawn {
  constructor(T, cfg) {
    this.T = T; this.cfg = cfg;
    this.D = cfg.dim; this.H = cfg.heads; this.hd = cfg.dim / cfg.heads; this.L = cfg.layers;
    const D = this.D, H = this.H;
    this.x = new Float32Array(64 * D);
    this.y = new Float32Array(64 * D);
    this.qkv = new Float32Array(64 * 3 * D);
    this.q = new Float32Array(H * 64 * this.hd);
    this.k = new Float32Array(H * 64 * this.hd);
    this.v = new Float32Array(H * 64 * this.hd);
    this.att = new Float32Array(H * 64 * this.hd);
    this.scores = new Float32Array(64);
    this.bias = new Float32Array(H * 64 * 64);
    this.gz = new Float32Array(64 * cfg.gab_pool);
    this.gh = new Float32Array(Math.max(cfg.gab_hidden, H * cfg.gab_templates));
    this.gt = new Float32Array(H * cfg.gab_templates);
    this.mlp = new Float32Array(64 * Math.round(cfg.mlp_mult * D) * 2);
    this.tmp = new Float32Array(64 * Math.max(D, Math.round(cfg.mlp_mult * D)));
    this.pol = new Float32Array(4096);
    this.pqv = new Float32Array(64 * cfg.policy_dim);
    this.pkv = new Float32Array(64 * cfg.policy_dim);
    this.vh = new Float32Array(64 * cfg.value_dim);
  }

  /* board: Int array(64) of piece ids; castle 0..15; ep 0..8 */
  forward(board, castle, ep) {
    const { T, cfg } = this, D = this.D, H = this.H, hd = this.hd;
    const x = this.x, y = this.y;
    const pw = T['piece.weight'].a, sq = T['square'].a;
    const cw = T['castle.weight'].a, ew = T['ep.weight'].a;
    for (let s = 0; s < 64; s++) {
      const o = s * D, po = board[s] * D, co = castle * D, eo = ep * D;
      for (let i = 0; i < D; i++) x[o + i] = pw[po + i] + sq[o + i] + cw[co + i] + ew[eo + i];
    }

    const hid = Math.round(cfg.mlp_mult * D);
    const GP = cfg.gab_pool, GT = cfg.gab_templates, GH = cfg.gab_hidden;
    const per = D / GP; // channels averaged per pooled slot
    const scale = 1 / Math.sqrt(hd);
    const tplW = T['templates.weight'].a, tplB = T['templates.bias'].a;

    for (let l = 0; l < this.L; l++) {
      const p = `blocks.${l}.`;
      rmsnorm(y, x, 64, D, T[p + 'n1.weight'].a);
      linear(this.qkv, y, 64, D, T[p + 'qkv.weight'].a, null, 3 * D);

      // split heads: qkv row layout is [3][H][hd]
      const qn = T[p + 'qn.weight'].a, kn = T[p + 'kn.weight'].a;
      for (let t = 0; t < 64; t++) {
        const ro = t * 3 * D;
        for (let h = 0; h < H; h++) {
          const d = (h * 64 + t) * hd;
          for (let i = 0; i < hd; i++) {
            this.q[d + i] = this.qkv[ro + 0 * D + h * hd + i];
            this.k[d + i] = this.qkv[ro + 1 * D + h * hd + i];
            this.v[d + i] = this.qkv[ro + 2 * D + h * hd + i];
          }
        }
      }
      rmsnorm(this.q, this.q, H * 64, hd, qn);
      rmsnorm(this.k, this.k, H * 64, hd, kn);

      // Geometric Attention Bias, from the normed input
      for (let s = 0; s < 64; s++) {
        for (let g = 0; g < GP; g++) {
          let m = 0; const o = s * D + g * per;
          for (let i = 0; i < per; i++) m += y[o + i];
          this.gz[s * GP + g] = m / per;
        }
      }
      linear(this.gh, this.gz, 1, 64 * GP, T[p + 'gab.compress.weight'].a, T[p + 'gab.compress.bias'].a, GH);
      for (let i = 0; i < GH; i++) this.gh[i] = gelu(this.gh[i]);
      layernorm(this.gh, this.gh, 1, GH, T[p + 'gab.norm1.weight'].a, T[p + 'gab.norm1.bias'].a);
      linear(this.gt, this.gh, 1, GH, T[p + 'gab.mix.weight'].a, T[p + 'gab.mix.bias'].a, H * GT);
      for (let i = 0; i < H * GT; i++) this.gt[i] = gelu(this.gt[i]);
      layernorm(this.gt, this.gt, H, GT, T[p + 'gab.norm2.weight'].a, T[p + 'gab.norm2.bias'].a);
      linear(this.bias, this.gt, H, GT, tplW, tplB, 64 * 64);

      // attention
      for (let h = 0; h < H; h++) {
        const ho = h * 64 * hd, bo = h * 64 * 64;
        for (let i = 0; i < 64; i++) {
          const qo = ho + i * hd; let mx = -Infinity;
          for (let j = 0; j < 64; j++) {
            let s = 0; const ko = ho + j * hd;
            for (let c = 0; c < hd; c++) s += this.q[qo + c] * this.k[ko + c];
            s = s * scale + this.bias[bo + i * 64 + j];
            this.scores[j] = s; if (s > mx) mx = s;
          }
          let sum = 0;
          for (let j = 0; j < 64; j++) { const e = Math.exp(this.scores[j] - mx); this.scores[j] = e; sum += e; }
          const ao = ho + i * hd;
          for (let c = 0; c < hd; c++) this.att[ao + c] = 0;
          for (let j = 0; j < 64; j++) {
            const w = this.scores[j] / sum, vo = ho + j * hd;
            for (let c = 0; c < hd; c++) this.att[ao + c] += w * this.v[vo + c];
          }
        }
      }
      // heads back to (64, D)
      for (let t = 0; t < 64; t++)
        for (let h = 0; h < H; h++) {
          const s = (h * 64 + t) * hd, d = t * D + h * hd;
          for (let i = 0; i < hd; i++) this.tmp[d + i] = this.att[s + i];
        }
      linear(this.y, this.tmp, 64, D, T[p + 'proj.weight'].a, null, D);
      for (let i = 0; i < 64 * D; i++) x[i] += this.y[i];

      // SwiGLU
      rmsnorm(y, x, 64, D, T[p + 'n2.weight'].a);
      linear(this.mlp, y, 64, D, T[p + 'up.weight'].a, null, 2 * hid);
      for (let t = 0; t < 64; t++) {
        const o = t * 2 * hid, d = t * hid;
        for (let i = 0; i < hid; i++) this.tmp[d + i] = silu(this.mlp[o + i]) * this.mlp[o + hid + i];
      }
      linear(this.y, this.tmp, 64, hid, T[p + 'down.weight'].a, null, D);
      for (let i = 0; i < 64 * D; i++) x[i] += this.y[i];
    }

    rmsnorm(y, x, 64, D, T['norm.weight'].a);
    const PD = cfg.policy_dim;
    linear(this.pqv, y, 64, D, T['pq.weight'].a, T['pq.bias'].a, PD);
    linear(this.pkv, y, 64, D, T['pk.weight'].a, T['pk.bias'].a, PD);
    const ps = 1 / Math.sqrt(PD);
    for (let i = 0; i < 64; i++)
      for (let j = 0; j < 64; j++) {
        let s = 0;
        for (let c = 0; c < PD; c++) s += this.pqv[i * PD + c] * this.pkv[j * PD + c];
        this.pol[i * 64 + j] = s * ps;
      }

    const VD = cfg.value_dim;
    linear(this.vh, y, 64, D, T['v1.weight'].a, T['v1.bias'].a, VD);
    for (let i = 0; i < 64 * VD; i++) this.vh[i] = gelu(this.vh[i]);
    const v2 = new Float32Array(64);
    linear(v2, this.vh, 1, 64 * VD, T['v2.weight'].a, T['v2.bias'].a, 64);
    for (let i = 0; i < 64; i++) v2[i] = gelu(v2[i]);
    const v3 = new Float32Array(1);
    linear(v3, v2, 1, 64, T['v3.weight'].a, T['v3.bias'].a, 1);
    return { policy: this.pol, value: v3[0] };
  }
}

/* ---------- position encoding (mirrors pawn/board.py) ---------- */
const OWN = { P: 1, N: 2, B: 3, R: 4, Q: 5, K: 6 };
export function encodeFen(fen) {
  const [placement, stm, castling, epField] = fen.split(' ');
  const flip = stm === 'b';
  const board = new Int32Array(64);
  let rank = 7, file = 0;
  for (const ch of placement) {
    if (ch === '/') { rank--; file = 0; }
    else if (ch >= '1' && ch <= '9') file += +ch;
    else {
      const white = ch === ch.toUpperCase(), p = ch.toUpperCase();
      const mine = white !== flip;
      let sq = rank * 8 + file;
      if (flip) sq ^= 56;
      board[sq] = mine ? OWN[p] : OWN[p] + 6;
      file++;
    }
  }
  let c = 0;
  if (castling !== '-') {
    const [ok, oq, pk, pq] = flip ? ['k', 'q', 'K', 'Q'] : ['K', 'Q', 'k', 'q'];
    c = (castling.includes(ok) ? 1 : 0) | (castling.includes(oq) ? 2 : 0)
      | (castling.includes(pk) ? 4 : 0) | (castling.includes(pq) ? 8 : 0);
  }
  const e = epField === '-' ? 0 : epField.charCodeAt(0) - 96;
  return { board, castle: c, ep: e, flip };
}
export function uciToIdx(uci, flip) {
  let f = (uci.charCodeAt(0) - 97) + 8 * (uci.charCodeAt(1) - 49);
  let t = (uci.charCodeAt(2) - 97) + 8 * (uci.charCodeAt(3) - 49);
  if (flip) { f ^= 56; t ^= 56; }
  return f * 64 + t;
}
