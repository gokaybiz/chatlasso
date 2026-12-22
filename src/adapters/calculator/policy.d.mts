export declare const functionGuidance: readonly { readonly function: string; readonly arguments: readonly ("radius" | "reference" | "compared")[] }[]
export declare function unsupportedIdentifiers(expression: string, currencyCodes: readonly string[]): readonly string[]
export declare function validate(expression: string, currencies: readonly string[]): void
