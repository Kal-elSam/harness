// Shell tokenizer shared by the write guard and the delivery classifier (delivery-commands.js). Leaf module: it imports nothing.
// A conservative command recognizer, not a sandbox for arbitrary program effects.
export function shellTokens(command) {
  const lines = command.replace(/\\\r?\n/g, '').split('\n')
  const kept = []
  for (let n = 0; n < lines.length; n++) {
    kept.push(lines[n])
    const open = [...lines[n].matchAll(/<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_]*))/g)]
    for (const match of open) {
      const delimiter = match[2] ?? match[3] ?? match[4]
      let end = n + 1
      while (end < lines.length && (match[1] ? lines[end].trim() : lines[end]) !== delimiter) end++
      if (end < lines.length) {
        // Anything after the terminator line (for example `)"`) stays shell text.
        n = end
      } else n = lines.length
    }
  }
  return kept.join('\n').match(/(?:[^\s"'<>|;&()]+|'[^']*'|"(?:\\.|[^"\\])*"|\\.)+|[<>]&(?:\d+|-)|&?>>?|<>|<<-?|[|;&()\n]/g) ?? []

}

