---
title: "A 0.94M-Parameter Chess Transformer, Running in Your Browser"
date: 2026-12-07
category: "AI & ML"
tags: [chess, transformers, searchless-chess, inference, javascript, interactive, mlx, interpretability]
---

*Pawn is a chess model with no search: no tree, no lookahead, no rollouts. It looks at a position once and names a move. It is small enough — 0.94M parameters, 1.9 MB — that I could port it out of MLX into plain JavaScript, so it now runs entirely on your machine. Nothing below talks to a server.*

> **Play it first, read after.** The board below is the real model. Every move it makes is one forward pass through an 8-layer transformer, scored over all 4,096 from/to square pairs, masked to legal moves. The panel shows what it was weighing and how good it thinks its position is.

<style>
.pawn-fig{width:100%;height:600px;border:1px solid var(--rule);border-radius:10px;background:var(--bg);display:block}
@media (max-width:640px){ .pawn-fig{height:980px} }
</style>

<iframe class="pawn-fig" src="pawn-play.html" title="Play against Pawn, a 0.94M-parameter searchless chess transformer running in your browser" loading="lazy" scrolling="no"></iframe>

<p style="font-size:.86rem;color:var(--muted);margin-top:.6em">
The weights download once (1.9 MB) and are cached. A move takes roughly 40–150 ms depending on your device.
</p>

---

## Chess without search

Almost every chess engine you have heard of searches. Stockfish evaluates tens of millions of positions a second and walks a tree. AlphaZero searched too — Monte-Carlo rollouts guided by a network. The network was never the player on its own; it was a guide for the search.

In 2024 DeepMind asked what happens if you delete the search entirely: [*Grandmaster-Level Chess Without Search*](https://arxiv.org/abs/2402.04494). They trained a transformer on Stockfish's evaluations of millions of positions and had it predict, in a single pass, what Stockfish would have concluded after thinking. A 270M-parameter model reached a 2895 Lichess blitz rating against humans. The search was distilled into the weights.

**Pawn** — built by [d3xvn](https://huggingface.co/d3xvn/pawn) — pushes on the other end of that result. Not how strong can a searchless model get, but how small. It has **0.94M parameters**, trained from scratch on one MacBook M4 Pro in about ten hours, on Stockfish evaluations from the public [Lichess evaluation database](https://database.lichess.org/#evals).

It solves **74.6%** of DeepMind's 10,000-puzzle benchmark. DeepMind's 9M-parameter searchless model solves 85.5% — with roughly **ten times** the parameters.

| Rating band | 400–799 | 800–1199 | 1200–1599 | 1600–1999 | 2000–2399 | 2400–2799 |
|---|---|---|---|---|---|---|
| Solved | 98.1% | 94.1% | 84.5% | 64.6% | 37.0% | 12.7% |

That profile is worth reading carefully, because it is the signature of a model with no search. It is near-perfect on tactics that resolve within a move or two, and it falls off a cliff where the answer requires calculation. Nothing in the architecture can *look ahead*. What it has instead is pattern recognition sharp enough that, below about 1600, looking ahead is rarely necessary.

---

## How the position reaches the model

The board becomes **64 tokens**, one per square, each an integer naming what stands there: empty, or one of six piece types, for me or for my opponent.

Two details in that encoding do a lot of work.

**Everything is seen from the side to move.** If Black is to move, the ranks are mirrored (`sq ^ 56`) and the colours swapped. The model only ever learns to play "up the board" as the side whose turn it is. It never learns to play Black — there is no Black.

**Castling rights and en passant file are added to every square.** They arrive as two small embeddings broadcast across all 64 tokens, so every square knows the global state.

What is *not* there is as telling: **no move history**. The model sees the current position and nothing else. It cannot know a position has repeated, and it cannot count toward the fifty-move rule. We will come back to what that costs.

---

## The architecture

Eight pre-norm blocks over 64 tokens at width 96. Attention with RMSNorm on queries and keys, a SwiGLU MLP, and one unusual component.

### Geometric Attention Bias

Standard attention decides what to attend to from content alone. But a chessboard has fixed geometry — a knight on e4 always relates to c5 the same way — and that geometry is identical in every game. Learning it from scratch in every head of every layer is wasteful.

So each block adds a learned bias to the attention scores, conditioned on the whole position:

1. Average-pool each square's 96 channels down to 4 → a 256-number summary of the board.
2. Compress that to 32, then project to **16 mixing weights per head**.
3. Use those weights to blend a **shared bank of 16 learned 64×64 templates**.

Each template is a reusable relationship over the board — something like "knight-move adjacency" or "shares a diagonal". The network learns sixteen of them once, and every head in every layer selects a *mixture* of them appropriate to the current position. It is cheap, and it is where a lot of the parameter efficiency comes from.

### A bilinear policy head

The output is not a list of moves. The final representations are projected twice, into a 32-dimensional **"from" space** and a 32-dimensional **"to" space**, and the score of moving from square $i$ to square $j$ is their dot product:

$$\text{logits} = \frac{Q K^\top}{\sqrt{d}}, \qquad Q = W_q h, \quad K = W_k h$$

That is a 64×64 matrix — **4,096 scores**, every from/to pair, legal or not. Legality is imposed afterwards by masking to the moves the rules actually allow, and taking the argmax.

Scoring all 4,096 pairs at once is why one forward pass is enough. A separate value head reads all 64 squares together and returns a single win probability — the number driving the evaluation bar above.

---

## Getting it into a browser

The model ships as MLX, which is Apple-silicon Python. To run it on your machine I reimplemented the forward pass in JavaScript: safetensors parsing, RMSNorm, LayerNorm, GELU, SwiGLU, attention, the GAB stack and both heads. About 250 lines, no dependencies, no WebGPU. At width 96 over 64 tokens, plain `Float32Array` loops are quick enough that a move lands in well under a tenth of a second.

Two things were worth getting right.

**bfloat16.** The block weights are stored as bf16 and MLX runs the whole block stack in bf16, promoting to float32 only for the heads. JavaScript has no bf16, so I unpack each 16-bit value into the high half of a float32 — exact, since bf16 *is* the top half of a float32 — and run everything in full precision. That makes this port slightly **more** precise than the original.

**Verifying the port.** A silently wrong port would still produce legal, plausible-looking chess, and I would never notice. So I checked it against the real thing: I ran the MLX model to get reference outputs, wrote a NumPy transcription and confirmed it matched, then confirmed the JavaScript matched NumPy to float32 precision (max policy difference ≈ 5×10⁻⁶). Finally, across 120 positions drawn from random games, I compared which move each version actually picks:

| | |
|---|---|
| JS vs MLX, same move chosen | **117 / 120 (97.5%)** |
| Max logit difference | 0.90 |
| Mean inference | ~35 ms |

The three disagreements are bf16 rounding in positions where the top two moves were nearly tied. Where they differ, the float32 version is the more faithful one.

---

## What it is bad at, and why that is interesting

The model card is unusually honest about its limits, and each one traces straight back to the architecture.

**It cannot see repetition.** With no move history, a winning position looks identical the third time it occurs. Left alone, the model will happily shuffle a won game into a draw. The reference implementation ships a `--avoid-repetition` flag that filters repeating moves when the value head says it is winning — a search-free patch for a memory problem.

**Every promotion is a queen.** The policy head scores from/to pairs, and a knight promotion shares a square pair with a queen promotion. There is nowhere in a 64×64 matrix to put the difference. Under-promotion is not mispredicted — it is *unrepresentable*.

**Its ~2100 Elo is inflated.** The author says so plainly: most draws in the Stockfish matches are threefold repetitions in positions where Pawn was losing and limited-strength Stockfish failed to convert. The repetition blindness cuts both ways.

That last one is a good reminder about benchmark numbers generally. The headline figure was produced by a real procedure with a real artifact, and it still needed a paragraph of context to mean anything.

---

## Credits

- **The model:** [d3xvn/pawn](https://huggingface.co/d3xvn/pawn) — MIT licensed. All the actual work (architecture, training, evaluation) is theirs; the weights above are their published `pawn-1m` checkpoint, unmodified. I only ported the inference path.
- **The idea:** [*Grandmaster-Level Chess Without Search*](https://arxiv.org/abs/2402.04494), Ruoss et al., DeepMind, 2024.
- **Geometric Attention Bias:** [Chessformer](https://arxiv.org/abs/2605.19091).
- **Legal move generation:** [chess.js](https://github.com/jhlywa/chess.js) (BSD-2-Clause), bundled with this page.
- **Training data:** the [Lichess evaluation database](https://database.lichess.org/#evals).

The JavaScript port on this page is MIT, like the model. It is [`pawn-engine.js`](pawn-engine.js) — read it, it is short.

<script>
(function(){
  function theme(){ var c=document.documentElement.className; return /dark|rain|snow|cool/.test(c)?'dark':'light'; }
  function sync(){ document.querySelectorAll('iframe.pawn-fig').forEach(function(f){
    try{ f.contentWindow.postMessage({type:'theme',theme:theme()},'*'); }catch(e){} }); }
  document.querySelectorAll('iframe.pawn-fig').forEach(function(f){ f.addEventListener('load',sync); });
  try{ new MutationObserver(sync).observe(document.documentElement,{attributes:true,attributeFilter:['class']}); }catch(e){}
  setTimeout(sync,400); setTimeout(sync,1400);
})();
</script>
