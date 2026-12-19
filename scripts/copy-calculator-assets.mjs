import { cp, mkdir } from "node:fs/promises"

await mkdir("dist/adapters/calculator/vendor", { recursive: true })
for (const file of ["README.md", "worker.mjs", "policy.mjs", "unit-vocabulary.mjs", "vendor/numbat.mjs", "vendor/numbat_wasm_bg.wasm", "vendor/LICENSE-MIT"]) {
  await cp(`src/adapters/calculator/${file}`, `dist/adapters/calculator/${file}`)
}
