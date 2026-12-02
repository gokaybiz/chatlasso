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
