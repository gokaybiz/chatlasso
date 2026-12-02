// Same-name people keep their own identity, not a numbered public alias. Clean generated prose
// only: accept an actual decorated display name or a literal phrase present in an original.
interface LabeledSource { readonly speaker: string; readonly speakerKey?: string | null; readonly senderHash?: string; readonly text?: string }
export function omitInventedOrdinals(prose: string, rows: readonly LabeledSource[]) {
  if (!/ \([1-9]\d*\)/u.test(prose)) return prose
  const names = new Map<string, Set<string>>()
  for (const row of rows) {
    const name = row.speaker.trim().toLowerCase()
    const keys = names.get(name) ?? new Set<string>()
    keys.add(row.speakerKey ?? row.senderHash ?? name); names.set(name, keys)
  }
  const duplicates = [...names].filter(([name, keys]) => name && keys.size > 1)
  if (!duplicates.length) return prose
  return prose.replace(/ +\(([1-9]\d*)\)/gu, (marker: string, number: string, at: number) => {
    const left = prose.slice(0, at).toLowerCase()
    for (const [name, keys] of duplicates) {
      if (Number(number) > keys.size || !left.endsWith(name) || /[\p{L}\p{N}]/u.test(left.at(-name.length - 1) ?? "")) continue
      if (names.has(name + marker) || rows.some(r => r.text?.toLowerCase().includes(name + marker))) return marker
      return ""
    }
    return marker
  })
}

// Model-facing evidence indexes are addresses, not facts. Strip numeric citation decorations
// only from generated prose. The separately rendered original excerpts are never edited here.
export function omitSourceMarkers(prose: string, isIndex: (n: number) => boolean, originals: readonly string[]) {
  return prose.replace(/[ \t]*(\([^()\n]{1,64}\)|\[[^\[\]\n]{1,64}\]|（[^（）\n]{1,64}）|【[^【】\n]{1,64}】)/gu, (match, marker: string) => {
    const body = marker.slice(1, -1).normalize("NFKC").trim()
    if (!/^#?\d+(?:(?:\s*[,;、]\s*|\s+)#?\d+)*$/u.test(body)) return match
    if (!body.match(/\d+/gu)!.every(n => isIndex(Number(n)))) return match
    return originals.some(s => s.includes(marker)) ? match : ""
  }).trim()
}
