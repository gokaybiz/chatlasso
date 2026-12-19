import type { ChatDriver, SummaryProvider } from "../core/bot.js"
import type { RoutingTrace } from "../core/ports/routing-trace.js"

export interface DriverRegistration {
  readonly key: string
  readonly label: string
  readonly requiresAccount?: boolean
  /** Relative adapter module identities prevent a plugin alias from rebinding a shipped module. */
  readonly modulePaths?: readonly string[]
  readonly inspect?: (stateDir?: string) => Promise<unknown>
  readonly load: (env: NodeJS.ProcessEnv, botName?: string, routingTrace?: RoutingTrace) => Promise<ChatDriver>
}

export interface ProviderRegistration {
  readonly key: string
  readonly load: (env: NodeJS.ProcessEnv, model: string, effort?: string) => Promise<SummaryProvider>
}

/** The one explicit composition boundary for shipped adapters. Factories and their SDK imports remain lazy. */
export const builtinDrivers: readonly DriverRegistration[] = [
  {
    key: "whatsapp", label: "WhatsApp", requiresAccount: true,
    modulePaths: ["../adapters/msgplatforms/whatsapp/index.js", "../adapters/msgplatforms/whatsapp/index.ts", "../../src/adapters/msgplatforms/whatsapp/index.ts", "../../dist/adapters/msgplatforms/whatsapp/index.js"],
    load: async (env, botName, routingTrace) => {
      const { makeWhatsAppDriver } = await import("../adapters/msgplatforms/whatsapp/index.js")
      return makeWhatsAppDriver({ botName, stateDir: env.CHAT_SUMMARIZER_STATE_DIR, pairingPhone: env.WHATSAPP_PAIRING_PHONE, routingTrace })
    },
    inspect: async stateDir => (await import("../adapters/msgplatforms/whatsapp/profile.js")).inspectWhatsAppProfile(stateDir)
  },
  {
    key: "telegram", label: "Telegram", requiresAccount: true,
    modulePaths: ["../adapters/msgplatforms/telegram/index.js", "../adapters/msgplatforms/telegram/index.ts", "../../src/adapters/msgplatforms/telegram/index.ts", "../../dist/adapters/msgplatforms/telegram/index.js"],
    load: async env => (await import("../adapters/msgplatforms/telegram/index.js")).makeTelegramDriver(env)
  }
]

export const builtinProviders: readonly ProviderRegistration[] = [
  {
    key: "codex",
    load: async (env, model, effort) => {
      const { makeCodexProvider, validateCodexEffort } = await import("../adapters/llms/codex.js")
      return makeCodexProvider({ model, executable: env.CODEX_BIN, effort: validateCodexEffort(effort),
        onFailure: (operation, reason) => process.stderr.write(`[chatlasso:error] provider=codex operation=${operation} reason=${reason}\n`) })
    }
  },
  {
    key: "openai",
    load: async (env, model, effort) => {
      const apiKey = env.OPENAI_API_KEY ?? ""
      if (!apiKey.trim()) throw new Error("OPENAI_API_KEY is required for CHAT_MODEL_TRANSPORT=openai.")
      const { makeOpenAIProvider, validateOpenAIEffort } = await import("../adapters/llms/openai.js")
      return makeOpenAIProvider({ model, apiKey, effort: validateOpenAIEffort(effort) })
    }
  }
]
