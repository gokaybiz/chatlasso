import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import ts from "typescript"

const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url))
async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const nested = await Promise.all(entries.map(entry => entry.isDirectory() ? sourceFiles(join(directory, entry.name)) :
    Promise.resolve(entry.name.endsWith(".ts") ? [join(directory, entry.name)] : [])))
  return nested.flat()
}
const parse = async (file: string) => ts.createSourceFile(file, await readFile(file, "utf8"), ts.ScriptTarget.Latest, true)

test("core cannot depend on concrete adapters, CLI composition, or platform/provider SDKs", async () => {
  for (const file of await sourceFiles(join(sourceRoot, "core"))) {
    const check = (specifier: string) => {
      const label = `${relative(sourceRoot, file)} imports ${specifier}`
      if (specifier.startsWith(".")) {
        const target = relative(sourceRoot, resolve(dirname(file), specifier)).split(sep)[0]
        assert.equal(target, "core", label)
      } else {
        assert.ok(specifier === "effect" || specifier.startsWith("effect/") || specifier.startsWith("node:") || specifier === "tinyld", label)
      }
    }
    const visit = (node: ts.Node): void => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier))
        check(node.moduleSpecifier.text)
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === "require")) {
        assert.equal(node.arguments.length, 1)
        const argument = node.arguments[0]!
        assert.ok(ts.isStringLiteral(argument), `${relative(sourceRoot, file)} has a computed module dependency`)
        check(argument.text)
      }
      ts.forEachChild(node, visit)
    }
    visit(await parse(file))
  }
})

test("shared storage and generic application code do not enumerate built-in adapter identifiers", async () => {
  // Registration is deliberately excluded: it is the explicit dependency-composition boundary.
  const files = [...await sourceFiles(join(sourceRoot, "adapters", "storage")), ...[
    "index.ts", "operator/drivers.ts", "operator/providers.ts", "operator/preferences.ts", "operator/listeners.ts", "operator/configure.ts"
  ].map(path => join(sourceRoot, path))]
  const builtins = new Set(["telegram", "whatsapp", "codex", "openai"])
  for (const file of files) {
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node)) assert.ok(!builtins.has(node.text), `${relative(sourceRoot, file)} owns a concrete adapter identifier`)
      ts.forEachChild(node, visit)
    }
    visit(await parse(file))
  }
})
