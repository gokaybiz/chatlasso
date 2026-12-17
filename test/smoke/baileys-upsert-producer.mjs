import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import vm from "node:vm"
import { pathToFileURL } from "node:url"

const require = createRequire(import.meta.url)
const sdkRequire = createRequire(require.resolve("@whiskeysockets/baileys"))
const chatsPath = sdkRequire.resolve("./Socket/chats.js")
const historyPath = sdkRequire.resolve("./Utils/history.js")
const ts = require("typescript")
const { getHistoryMsg } = await import(pathToFileURL(historyPath).href)

/** Executes the installed chats.js upsertMessage initializer with synthetic socket closure dependencies. */
export function makeInstalledBaileysUpsertProducer({ ev, creds, logger, processMessage }) {
  const source = readFileSync(chatsPath, "utf8")
  const file = ts.createSourceFile(chatsPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  let initializer
  const visit = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "upsertMessage") initializer = node.initializer
    ts.forEachChild(node, visit)
  }
  visit(file)
  assert.ok(initializer, `installed SDK source has no upsertMessage initializer: ${chatsPath}`)
  const expression = initializer.getText(file)
  assert.match(expression, /^ev\.createBufferedFunction\(async\s*\(msg,\s*type\)\s*=>/u,
    "installed SDK upsertMessage initializer changed shape")
  const context = {
    ev, authState: { creds }, logger, processMessage, getHistoryMsg,
    shouldSyncHistoryMessage: () => { throw new Error("unexpected history sync decision") },
    PROCESSABLE_HISTORY_TYPES: [], proto: {},
    signalRepository: { lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null } },
    placeholderResendCache: new Proxy({}, { get() { throw new Error("unexpected placeholder resend access") } }),
    processedMessageCache: new Map(), downloadOptions: {},
    messageSecretStore: undefined, // No SDK key store in this synthetic socket; adapter owns edit proof.
    getMediaHost: () => { throw new Error("unexpected media download") },
    config: { options: {} }, getMessage: async () => undefined,
    resyncAppState: async () => { throw new Error("unexpected app state sync") },
    ALL_WA_PATCH_NAMES: [], SyncState: { AwaitingInitialSync: 1, Syncing: 2, Online: 3 },
    historySyncStatus: {}, clearTimeout, setTimeout
  }
  return vm.runInNewContext(`(${expression})`, context, { filename: chatsPath })
}
