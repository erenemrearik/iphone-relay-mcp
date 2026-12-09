/** Size limits for anything returned to an agent: every byte costs context. */

/** Shortens one line to `max` characters, marking the cut. */
export function clipLine(line: string, max: number): string {
  return line.length <= max ? line : `${line.slice(0, max)} ... (${String(line.length - max)} characters clipped)`;
}

/** Shortens a whole text to about `max` characters, keeping the start, and says how much was cut. */
export function clipText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n... ${String(text.length - max)} characters omitted`;
}
