import { execFileSync } from "node:child_process"
import { mkdir, stat, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { dirname, join, resolve } from "node:path"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
let commit = "unknown"
try {
  const marker = await stat(join(root, ".git"))
  if (marker.isDirectory() || marker.isFile()) {
    const gitRoot = execFileSync("git", ["-C", root, "rev-parse", "--show-toplevel"], {
      encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"]
    }).trim()
    if (resolve(gitRoot) !== root) throw new Error("Git root does not match package root")
    const value = execFileSync("git", ["-C", root, "rev-parse", "--short=12", "HEAD"], {
      encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"]
    }).trim()
    if (/^[0-9a-f]{7,40}$/iu.test(value)) commit = value
  }
} catch { /* Git is optional at build time. */ }

const builtAt = new Date().toISOString()
const output = join(root, "dist", "operator", "build-info.js")
await mkdir(dirname(output), { recursive: true })
await writeFile(output, `export const commit = ${JSON.stringify(commit)}\nexport const builtAt = ${JSON.stringify(builtAt)}\n`)
