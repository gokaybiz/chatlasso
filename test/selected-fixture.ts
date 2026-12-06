import { join, resolve } from "node:path"
import { driverCatalog } from "../src/operator/drivers.js"
import { readPreferences, savePreferences } from "../src/operator/preferences.js"

/** Private saved plugin selection for a new synthetic HOME. No implicit test-only startup path. */
export async function selectedFixture(home: string, file: string, group = "engineering") {
  const state = join(home, "state")
  const env = { CHAT_SUMMARIZER_STATE_DIR: state, CHAT_DRIVER_PLUGINS: JSON.stringify({ fixture: resolve(file) }) }
  const entry = driverCatalog(env).get("plugin:fixture")
  await savePreferences(state, { version: 1, listeners: [{ driver: entry.key, binding: entry.binding, account: "example:feed",
    chats: [{ kind: "group", id: group }] }] }, await readPreferences(state))
  return env
}
