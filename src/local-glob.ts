/** Work is shared by every pattern and path in one local-source scan. */
export interface LocalGlobBudget { remaining: number }

const MAX_PATTERN_CHARS = 512;
const MAX_PATH_CHARS = 4096;
const DEFAULT_MATCH_WORK = (MAX_PATTERN_CHARS + 1) * (MAX_PATH_CHARS + 1);
type Token = { kind: "literal"; value: string } | { kind: "star" | "globstar" | "directories" | "question" };

/** Compile portable star/question wildcards and optional directory prefixes without regexes. */
export function compileLocalGlob(pattern: string): (file: string, budget?: LocalGlobBudget) => boolean {
  if (pattern.length > MAX_PATTERN_CHARS) throw new Error("Local glob exceeds the 512-character limit.");
  if (pattern.startsWith("./")) pattern = pattern.slice(2);
  const tokens: Token[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const value = pattern[i]!;
    if (value === "*" && pattern[i + 1] === "*") {
      i++;
      if (pattern[i + 1] === "/") { tokens.push({ kind: "directories" }); i++; }
      else tokens.push({ kind: "globstar" });
    } else if (value === "*") tokens.push({ kind: "star" });
    else if (value === "?") tokens.push({ kind: "question" });
    else tokens.push({ kind: "literal", value });
  }
  return (file, sharedBudget) => {
    if (file.length > MAX_PATH_CHARS) throw new Error("Local path exceeds the 4096-character glob limit.");
    const budget = sharedBudget ?? { remaining: DEFAULT_MATCH_WORK };
    const spend = (): void => {
      if (!Number.isFinite(budget.remaining) || budget.remaining < 1) throw new Error("Local glob matching work limit exceeded; narrow include/exclude patterns.");
      budget.remaining--;
    };
    // Each row records the reachable file positions after one token. This bounds
    // matching to O(pattern length * path length), including failing matches.
    let previous = new Uint8Array(file.length + 1);
    let next = new Uint8Array(file.length + 1);
    spend();
    previous[0] = 1;
    for (const token of tokens) {
      next.fill(0);
      let directoryPrefix = false;
      for (let j = 0; j <= file.length; j++) {
        spend();
        const char = j > 0 ? file[j - 1]! : "";
        // Preserve the old regex-dot semantics for double stars. Single stars
        // and question marks match any non-separator, including a newline.
        const dot = char !== "\n" && char !== "\r" && char !== "\u2028" && char !== "\u2029";
        if (token.kind === "directories") {
          if (j > 0) directoryPrefix = dot && (directoryPrefix || previous[j - 1] === 1);
          next[j] = previous[j] === 1 || (char === "/" && directoryPrefix) ? 1 : 0;
        } else if (token.kind === "star" || token.kind === "globstar") {
          const allowed = token.kind === "star" ? char !== "/" : dot;
          next[j] = previous[j] === 1 || (j > 0 && allowed && next[j - 1] === 1) ? 1 : 0;
        } else if (j > 0 && previous[j - 1] === 1) {
          next[j] = (token.kind === "question" ? char !== "/" : token.kind === "literal" && char === token.value) ? 1 : 0;
        }
      }
      [previous, next] = [next, previous];
    }
    return previous[file.length] === 1;
  };
}

export function localGlob(pattern: string, file: string, budget?: LocalGlobBudget): boolean {
  return compileLocalGlob(pattern)(file, budget);
}
