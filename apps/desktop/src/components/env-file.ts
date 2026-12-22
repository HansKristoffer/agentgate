/** An env file as the editor's rows. Comments, blank lines and unedited variables keep their exact text, so a save
 * changes only what was edited. A value is what follows `=`, quotes included: what you type is what is written. */
export type EnvRow = { id: number; key: string; value: string; exported?: boolean; text?: string; raw?: boolean };

const VARIABLE = /^\s*(export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_.]*$/;
let nextId = 0;
export const emptyRow = (): EnvRow => ({ id: nextId++, key: "", value: "" });

/** The file's lines as rows, or undefined when a line has no row form (a value spanning lines, CRLF endings, or a line
 * that is neither a variable nor a comment): such a file is edited as text. */
export function parseEnv(text: string): EnvRow[] | undefined {
  if (text.includes("\r")) return;
  const rows: EnvRow[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#")) {
      rows.push({ id: nextId++, key: "", value: "", text: line, raw: true });
      continue;
    }
    const m = line.match(VARIABLE);
    if (!m) return;
    const value = m[3]!;
    const quote = value[0];
    const closed = value.length > 1 && value.endsWith(quote!);
    if ((quote === '"' || quote === "'" || quote === "`") && !closed) return;
    rows.push({ id: nextId++, key: m[2]!, value, exported: !!m[1], text: line });
  }
  return rows;
}

/** The rows as file text. A variable whose name and value are unchanged keeps its line as it was. */
export function serializeEnv(rows: readonly EnvRow[]): string {
  return rows
    .filter((r) => r.raw || r.key || r.value)
    .map((r) => {
      if (r.raw) return r.text;
      const line = `${r.exported ? "export " : ""}${r.key}=${r.value}`;
      return r.text?.match(VARIABLE)?.slice(2, 4).join("=") === `${r.key}=${r.value}` ? r.text : line;
    })
    .join("\n");
}

/** Add rows the editor made: after the last variable, so the file keeps its trailing newline and closing comments. */
export function withRows(rows: readonly EnvRow[], added: EnvRow[]): EnvRow[] {
  let at = rows.length;
  while (at > 0 && rows[at - 1]!.raw && !rows[at - 1]!.text) at--;
  return [...rows.slice(0, at), ...added, ...rows.slice(at)];
}

/** What the rows change against the values the editor opened with: a value to set, or null to remove. Everything else is
 * left out, so a save cannot undo what another machine changed meanwhile. */
export function envChanges(opened: Record<string, string>, rows: readonly EnvRow[]): Record<string, string | null> {
  const now = new Map(rows.filter((r) => r.key).map((r) => [r.key, r.value]));
  const removed = Object.keys(opened).filter((key) => !now.has(key));
  return Object.fromEntries([
    ...[...now].filter(([key, value]) => opened[key] !== value),
    ...removed.map((key) => [key, null] as const),
  ]);
}

/** Why the rows cannot be saved: a nameless value, a name `names` does not allow, or a name used twice. */
export function envProblem(rows: readonly EnvRow[], names = ENV_KEY): string | undefined {
  const seen = new Set<string>();
  for (const r of rows) {
    if (r.raw || (!r.key && !r.value)) continue;
    if (!r.key) return "Give every value a name";
    if (!names.test(r.key)) return `${r.key} is not a variable name: use letters, digits and underscores`;
    if (seen.has(r.key)) return `${r.key} is set twice`;
    seen.add(r.key);
  }
  return undefined;
}

/** A value as a shell reads it: without one pair of surrounding quotes. */
const literalValue = (value: string) => value.match(/^(["'])(.*)\1$/)?.[2] ?? value;

/** Variables pasted as `KEY=value` lines, or undefined when the text is a single plain value. `literal` takes
 * surrounding quotes off each value. */
export function pastedRows(text: string, literal = false): EnvRow[] | undefined {
  if (!text.includes("=")) return;
  const rows = parseEnv(text.replace(/\r\n/g, "\n").trim())?.filter((r) => !r.raw);
  return rows?.length
    ? rows.map(({ text: _, exported: __, ...r }) => (literal ? { ...r, value: literalValue(r.value) } : r))
    : undefined;
}
