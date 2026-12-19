# Step 1 spike results (2026-11-22)

Machine: Snapdragon X Elite X1E78100 (12 cores), 32 GB RAM, Adreno X1-85, Windows 11 Home ARM64.
llama.cpp b12633 (commit 9c10c94e1). CPU backend, 12 threads.
Raw logs: `%LOCALAPPDATA%\FastAI\logs\spike\`. Probe script not included in the public repo.

## Results

| Model | How it ran | Speed | Output |
|---|---|---|---|
| Stable-DiffCoder 8B Q8_0 | `llama-server`, normal one-token-at-a-time decoding | load 34 s · **5.3 tok/s** · prompt 64–78 tok/s | **Garbage** (repeated `])])`, empty code fences, "EXAMINATION:" loops) on all 3 prompts |
| Dream-Coder 7B Q4_K_M | `llama-diffusion-cli`, 512 positions × 256 steps | didn't finish one prompt in 10 min | — (stopped) |
| Dream-Coder 7B Q4_K_M | `llama-diffusion-cli`, 256 positions × 32 steps | **4.2 s per step**, 136 s total (about 1–2 useful tok/s) | Readable plan, but the SQL is broken. Too few steps for quality |

## What this means

1. **Stable-DiffCoder can't be served by stock llama-server.** It needs real diffusion decoding. As a normal model it outputs garbage.
2. **Diffusion on this CPU is unusable for chat.** llama.cpp's diffusion loop recomputes every position at every step with no cache: 256 steps × ~4 s = ~18 min per answer. This confirms the earlier warning that diffusion is compute-bound.
3. **We need the GPU.** The Adreno X1-85 exposes a native Qualcomm Vulkan 1.3 driver. Per the user's preference, Vulkan comes first and OpenCL is only a fallback. The llama.cpp release has **no prebuilt Vulkan build for Windows ARM64**, so it must be built from source with the LunarG Vulkan SDK (not installed yet).
   - The Adreno driver build dates from **Oct 2023**, and a newer Qualcomm driver may matter for Vulkan compute.
     *Correction (2026-12-01): the driver is 31.0.128.0 dated **16 Oct 2025**, the newest Windows Update and Lenovo offer. b12633 does ship a prebuilt `win-vulkan-arm64` build.*
   - The prebuilt OpenCL-Adreno build runs but lists no devices (not investigated further, since Vulkan is preferred).
     *Update (2026-12-01): with the current driver it finds the GPU. See Round 3.*
4. **Block diffusion with a KV cache is the way to make this fast** (Fast-dLLM v2, Stable-DiffCoder, the open llama.cpp PR #24427). Each step then only computes a small block (e.g. 32 tokens) instead of the whole sequence. Dream-style full-sequence diffusion will stay slow without a GPU.
5. CPU prompt processing is only ~60–78 tok/s for 7–8B models. Q4_0 + KleidiAI repacking could raise that, which is worth one test, but it won't fix point 2.

## Next

1. Install the Vulkan SDK (needs user OK) → build llama.cpp with `GGML_VULKAN=ON` for ARM64 → rerun Dream-Coder on the GPU.
2. If the GPU gives under ~10 tok/s on Dream-Coder, evaluate block diffusion with a KV cache (PR #24427 branch, or a port of Fast-dLLM v2) before building more of the product on it.

---

## Round 2 (2026-11-22): faster diffusion candidates vs normal models

All on CPU, 12 threads, llama.cpp b12633.

### Raw throughput (llama-bench)

| Model | Quant | Batch speed (pp, tok/s) | One-token speed (tg, tok/s) |
|---|---|---|---|
| Dream 7B (dense) | Q4_K_M | 92 (pp256) | 9.2 |
| Dream 7B (dense) | Q4_0 (requantised, speed test only) | 136 (pp256) | 9.8 |
| LLaDA-MoE 7B-A1B | i1-Q4_0 | 278 (pp32) · 308 (pp256) | 30.3 |

**Q4_0 is ~1.5× faster in batches on this CPU** (ARM fast paths), so catalog quants should prefer Q4_0.

### Real generations

| Model | Mode | Result |
|---|---|---|
| LLaDA-MoE 7B-A1B Q4_0 | diffusion, 192 positions, block 32, 48 steps | Email in 48 s, **≈3 tok/s**, 1.0 s per step. Readable, with glitches ("to to", "Le Leaking") |
| Qwen3.5-2B Q4_0 | llama-server, normal | 26–28 tok/s, load 2 s |
| Qwen3.5-2B Q4_0 | + `--spec-type draft-mtp` | 25–38 tok/s |
| Qwen3.5-4B Q4_0 | llama-server, normal | 11–14 tok/s, load 4 s |
| Qwen3.5-4B Q4_0 | + `--spec-type draft-mtp` | 16–24 tok/s (up to 1.8×) |

### Why diffusion is slow here

- **Normal (autoregressive) generation is limited by memory bandwidth.** Each new token reads all the weights once, and the compute units mostly wait.
- **Diffusion turns that into a compute problem.** Each pass processes many positions at once, which only pays off if there's spare compute **and** each pass finalises many tokens **and** finished text isn't recomputed.
- **This CPU has little spare compute:** batch speed is only ~10× one-token speed (e.g. 308 vs 30 tok/s on LLaDA-MoE). GPUs and NPUs have 50–100×, which is where the published diffusion speedups are measured.
- **llama.cpp's diffusion loop is the naive version.** Every step recomputes all positions (no prefix cache) and unmasks a fixed number of tokens (no confidence threshold). Measured cost: ~1 s per step for ~3 tokens.
- **Even an ideal implementation only ties here.** Measured pp32 for LLaDA-MoE is 0.115 s per 32-token block; with prefix cache + threshold unmasking at ~3–4 tokens per pass, that's **≈25–35 tok/s**, the same as the same model running normally (30 tok/s). It's not a win on this CPU, just a tie, and it needs real C++ work.
- **Quality:** small diffusion models still make visible mistakes compared with normal models of the same size.

### llama-server features that do the same job ("fewer passes" for normal models)

- `--spec-type draft-mtp`: multi-token prediction with the model's own MTP head (Qwen3.5/3.6 MTP GGUFs). Measured up to 1.8×.
- `--reasoning-budget N`: a token budget for thinking, which maps directly to a reasoning slider.

---

## Round 3 (2026-12-01): GPU backends (Vulkan, OpenCL-Adreno) vs CPU

llama.cpp b12633, `llama-bench`, `-ngl 99` on GPU, 12 threads on CPU. Adreno driver 31.0.128.0 (16 Oct 2025): Vulkan sees `uma: 1 | fp16: 1 | warp size: 64 | shared memory: 32768 | int dot: 1 | matrix cores: none`; OpenCL sees platform `QUALCOMM Snapdragon`, OpenCL 3.0.

**Noise:** the PC was in normal use during the runs. CPU numbers moved up to ~30% between runs (LFM3 pp64: 831 then 574), so only trust differences well above that.

### Vulkan default prefill is broken on Adreno (LFM3 1.7B Q4_0)

| Setup | pp64 (tok/s) | tg16 (tok/s) |
|---|---|---|
| CPU | 574–831 | 40–60 |
| Vulkan, default | **19.5** | 57.7 |
| Vulkan, `GGML_VK_DISABLE_INTEGER_DOT_PRODUCT=1` | 61.5 | 61.2 |
| Vulkan, `-ub 8` | 110.6 | 60.5 |
| Vulkan, `GGML_VK_DISABLE_F16=1` | 137.4 | 59.0 |
| OpenCL-Adreno | 473 (pp512: 641) | 31.5 |

The Vulkan batch matmul (`mul_mm`, FP16 path) is pathological here: prefill is slower than decode, and turning FP16 off gives 7×. Worth an upstream issue with these numbers. A Gemma E4B `pp512` on default Vulkan did not finish in 10 minutes.

### Gemma 4 E4B Q4_0 (4.79 GiB)

| Setup | pp512 (tok/s) | tg32 (tok/s) |
|---|---|---|
| CPU | 291 | 16.2 |
| OpenCL-Adreno | **369** | 12.0 |
| Vulkan, `GGML_VK_DISABLE_F16=1` | (not run) | 17.6 |
| OpenCL build, `-ngl 0` (op offload) | 286 | 14.6 |
| OpenCL + Vulkan in one process, auto | 366 | 13.8 |
| OpenCL/Vulkan layer split 3/1 | **360** | 16.4 |
| OpenCL/Vulkan layer split 1/1 | 267 | **18.2** |
| OpenCL/Vulkan layer split 1/3 | 111 | 16.6 |

Both backends load in one process: copy `ggml-vulkan.dll` from the Vulkan build next to the OpenCL build's `ggml-opencl.dll` (same b12633), then use `-dev GPUOpenCL/Vulkan0 -ts A/B`. Test folder only, not wired into the app.

### What this means

1. **"The CPU always wins" was a software problem.** OpenCL-Adreno beats the CPU on prefill (+27%), and Vulkan without FP16 matches or slightly beats it on decode.
2. **Best backend per phase: prefill on OpenCL, decode on Vulkan.** llama.cpp can't switch backend by phase. Layers are split across devices, not phases. A layer split gets most of the way, though: 3/1 reaches 360 / 16.4, within ~3% of the best prefill and ~10% of the best decode. A real phase-split scheduler would add little on top.
3. **It's not the hardware ceiling.**
   - Decode: LFM3 at ~60 tok/s × 1.07 GB ≈ 64 GB/s, about half the ~135 GB/s theoretical LPDDR5X-8448 bandwidth. Better kernels could give up to ~1.5× more, not 3×.
   - Prefill: the GPU has no matrix cores and the FP16 path is broken, so there is headroom. The NPU (45 TOPS INT8) is untested.
4. **Op offload (`-ngl 0`, weights on CPU) doesn't help** with the OpenCL backend.

### Next

- Add an OpenCL-Adreno build and the mixed OpenCL+Vulkan setup to the runtime catalog, and re-test on the Smart-mode models (Inkling 2 Mini, Bonsai 2.5, Qwen3.6-35B-A3B).
- File an upstream llama.cpp issue for the Vulkan FP16 `mul_mm` slowdown on Adreno X1-85.
- If prefill still matters after that, test the Hexagon NPU backend.
