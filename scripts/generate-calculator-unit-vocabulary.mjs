import { readFile, writeFile } from "node:fs/promises"
import { initSync, Numbat, FormatType } from "../src/adapters/calculator/vendor/numbat.mjs"

const wasm = await readFile(new URL("../src/adapters/calculator/vendor/numbat_wasm_bg.wasm", import.meta.url))
initSync({ module: wasm })
const result = Numbat.new(true, false, FormatType.Html).try_run_command("list units")
const names = [...result.output.matchAll(/\[\[;;;hl-unit\]([^\]]+)\]/g)].map(match => match[1]).sort()
if (names.length !== 449 || new Set(names).size !== names.length || names.some(name => !/^[\p{L}\p{N}_%°µμΩ′″€$£¥‰.-]+$/u.test(name))) {
  throw new Error(`Unexpected pinned Numbat unit vocabulary: ${names.length} names`)
}
const contents = `// Generated from the pinned Numbat WASM via scripts/generate-calculator-unit-vocabulary.mjs\nexport const units = new Set(${JSON.stringify(names)})\n`
await writeFile(new URL("../src/adapters/calculator/unit-vocabulary.mjs", import.meta.url), contents)
