# Bundled Numbat calculator

`numbat.mjs` and `numbat_wasm_bg.wasm` are the official Numbat WASM package assets from <https://numbat.dev/pkg/numbat_wasm.js> (the JavaScript file is renamed to `.mjs` for Node ESM). The upstream MIT license is bundled as `vendor/LICENSE-MIT`; upstream project: <https://github.com/sharkdp/numbat>.

SHA-256:

- `vendor/numbat.mjs`: `45cc614da8890c34daa52bad9987da4b19e8509edb1a45df80469e91014cf20e`
- `vendor/numbat_wasm_bg.wasm`: `11c2e84c8e718e6f600b5fbdd7adca3789d22c0d3ca34c754c7d46e26c695a63`

The finite unit-name snapshot in `unit-vocabulary.mjs` contains the 449 names emitted by the pinned WASM's `list units` command. Regenerate it deterministically with `node scripts/generate-calculator-unit-vocabulary.mjs`; this runs only the checked-in WASM and performs no network access. The runtime loads only these checked-in files. No code download is performed. Calculations run in a fresh bounded Node worker; the adapter accepts a deliberately restricted expression language and returns only a verified plain-text result. ECB rate data, when requested, is fetched from the fixed daily XML endpoint and is never shared with Numbat except as validated public rates.
