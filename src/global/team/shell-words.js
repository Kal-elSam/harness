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

/**
 * One shell token as the shell reads the word: quotes removed, a backslash outside single quotes removed (`g\it` is `git`; inside double quotes
 * only before `"`, `\`, `$` and a backtick). `dynamic` is true when the word holds an expansion the shell resolves at run time (`$VAR`, `${..}`,
 * `$'..'`, `$(..)` or a backtick, outside single quotes and not escaped); `dynamicBase` when that expansion sits in the last path segment
 * (`$HOME/bin/tool` is not dynamic in its base, `${G}it` is); `glob` when an unquoted `*`, `?`, `[` or `{` is present. The text keeps each
 * expansion as written, so a nested classification still sees it.
 */
export function unshell(token) {
  let text = '', lastDynamic = -1, dynamic = false, brace = false, glob = false
  const expansion = next => { dynamic = true; lastDynamic = text.length; if (next === '{') brace = true }
  for (let i = 0; i < token.length; i++) {
    const c = token[i]
    if (c === "'") {
      const end = token.indexOf("'", i + 1)
      text += token.slice(i + 1, end < 0 ? token.length : end)
      if (end < 0) break
      i = end
    } else if (c === '"') {
      for (i++; i < token.length && token[i] !== '"'; i++) {
        if (token[i] === '\\' && i + 1 < token.length && '"\\$`'.includes(token[i + 1])) { text += token[++i]; continue }
        if (token[i] === '$' || token[i] === '`') expansion(token[i + 1])
        text += token[i]
      }
    } else if (c === '\\') {
      if (i + 1 < token.length) text += token[++i]
    } else {
      if (c === '$' || c === '`') expansion(token[i + 1])
      else if ('*?[{'.includes(c)) glob = true
      text += c
    }
  }
  return { text, dynamic, dynamicBase: brace || (lastDynamic >= 0 && lastDynamic >= text.lastIndexOf('/') + 1), glob }
}

