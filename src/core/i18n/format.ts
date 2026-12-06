// Display only short inline labels from this conversation; don't turn a display name into chat markup.
export const choices = (labels: readonly string[]) => labels.slice(0, 3).map(s => s.replace(/[\p{C}\s]+/gu, " ").replace(/[*_`~@]/gu, "").slice(0, 100)).join(" / ") + (labels.length > 3 ? " …" : "")
export const sameNames = (labels: readonly string[]) => new Set(labels).size < labels.length
