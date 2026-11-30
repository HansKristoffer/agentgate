import { useState } from "react";
import { Eye, EyeOff, Plus, X } from "lucide-react";
import { Button, Input, TextField } from "@heroui/react";
import { safePath } from "@agentgate/protocol";
import { Field, Segmented } from "./ui.tsx";
import { emptyRow, envProblem, parseEnv, pastedRows, serializeEnv, withRows, type EnvRow } from "./env-file.ts";

/** Edits an env file as name and value rows, or as text for what rows cannot show. Without `path` it creates a file
 * and asks for its path; `taken` are the paths already saved. */
export function EnvFileEditor({
  path,
  content,
  taken,
  save,
  cancel,
}: {
  path?: string;
  content: string;
  taken: readonly string[];
  save: (path: string, content: string) => void;
  cancel: () => void;
}) {
  const parsed = parseEnv(content);
  const [mode, setMode] = useState<"rows" | "text">(parsed ? "rows" : "text");
  const [rows, setRows] = useState<EnvRow[]>(() => {
    const start = parsed ?? parseEnv("")!;
    return start.some((r) => !r.raw) ? start : withRows(start, [emptyRow()]);
  });
  const [text, setText] = useState(content);
  const [newPath, setNewPath] = useState(".env.local");
  const [shown, setShown] = useState(false);
  const [problem, setProblem] = useState<string>();

  const switchTo = (next: "rows" | "text") => {
    if (next === mode) return;
    if (next === "text") {
      setText(serializeEnv(rows));
    } else {
      const back = parseEnv(text);
      if (!back) return setProblem("Some lines are not NAME=value, so this file can only be edited as text");
      setRows(back.some((r) => !r.raw) ? back : withRows(back, [emptyRow()]));
    }
    setProblem(undefined);
    setMode(next);
  };
  const submit = () => {
    const target = path ?? newPath.trim();
    if (!path) {
      if (!safePath(target)) return setProblem("Name the file by its path inside the repository, like .env.local");
      if (taken.includes(target)) return setProblem(`${target} is already saved; edit it from the list instead`);
    }
    const wrong = mode === "rows" ? envProblem(rows) : undefined;
    if (wrong) return setProblem(wrong);
    // Untrimmed: an env file's whitespace is its own.
    save(target, mode === "rows" ? serializeEnv(rows) : text);
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <p className="muted">
        Saved for every machine. Checkouts with the previous version, or without the file, get it automatically; local
        edits are preserved.
      </p>
      {!path && <Field label="File" value={newPath} onChange={setNewPath} placeholder=".env.local" />}
      <div className="env-toolbar">
        <Segmented
          label="Edit as"
          value={mode}
          onChange={switchTo}
          options={[
            { id: "rows", label: "Variables" },
            { id: "text", label: "Text" },
          ]}
        />
        {mode === "rows" && <ShowValues shown={shown} setShown={setShown} />}
      </div>
      {mode === "rows" ? (
        <EnvRows rows={rows} setRows={setRows} shown={shown} />
      ) : (
        <Field
          multiline
          className="field skill-md"
          label={path ?? "Contents"}
          value={text}
          onChange={setText}
          placeholder="NAME=value"
        />
      )}
      {problem && <small className="danger env-problem">{problem}</small>}
      <div className="inline-form">
        <Button type="submit" size="sm">
          {path ? "Save" : "Create file"}
        </Button>
        <Button size="sm" variant="tertiary" onPress={cancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** The toggle between masked and visible values. */
export function ShowValues({ shown, setShown }: { shown: boolean; setShown: (shown: boolean) => void }) {
  return (
    <Button size="sm" variant="ghost" onPress={() => setShown(!shown)}>
      {shown ? <EyeOff size={14} /> : <Eye size={14} />}
      {shown ? "Hide values" : "Show values"}
    </Button>
  );
}

/** Name and value rows, values masked unless `shown`. Pasting NAME=value lines into a name adds a row for each; with
 * `literal`, a pasted value loses its surrounding quotes, as a shell would read it. Raw lines (comments) stay hidden. */
export function EnvRows({
  rows,
  setRows,
  shown,
  literal = false,
}: {
  rows: EnvRow[];
  setRows: (update: (rows: EnvRow[]) => EnvRow[]) => void;
  shown: boolean;
  literal?: boolean;
}) {
  const change = (id: number, edit: Partial<EnvRow>) =>
    setRows((all) => all.map((r) => (r.id === id ? { ...r, ...edit } : r)));
  return (
    <>
      <div className="env-rows">
        {rows
          .filter((r) => !r.raw)
          .map((r) => (
            <div className="env-row" key={r.id}>
              <TextField aria-label="Name" value={r.key} onChange={(key) => change(r.id, { key })}>
                <Input
                  className="mono"
                  placeholder="NAME"
                  autoCapitalize="characters"
                  spellCheck={false}
                  onPaste={(e) => {
                    // Pasting NAME=value lines fills one row each.
                    const pasted = pastedRows(e.clipboardData.getData("text"), literal);
                    if (!pasted) return;
                    e.preventDefault();
                    setRows((all) => {
                      const at = all.findIndex((x) => x.id === r.id);
                      const keep = r.key || r.value ? [all[at]!] : [];
                      return [...all.slice(0, at), ...keep, ...pasted, ...all.slice(at + 1)];
                    });
                  }}
                />
              </TextField>
              <TextField
                aria-label={`Value of ${r.key || "the variable"}`}
                value={r.value}
                onChange={(value) => change(r.id, { value })}
              >
                <Input
                  className="mono"
                  type={shown ? "text" : "password"}
                  placeholder="value"
                  autoComplete="off"
                  spellCheck={false}
                />
              </TextField>
              <Button
                isIconOnly
                size="sm"
                variant="ghost"
                aria-label={`Remove ${r.key || "this variable"}`}
                onPress={() => setRows((all) => all.filter((x) => x.id !== r.id))}
              >
                <X size={14} />
              </Button>
            </div>
          ))}
      </div>
      <div className="inline-form env-add">
        <Button size="sm" variant="tertiary" onPress={() => setRows((all) => withRows(all, [emptyRow()]))}>
          <Plus size={15} />
          Add variable
        </Button>
        <small className="muted">Paste NAME=value lines into a name to add them all.</small>
      </div>
    </>
  );
}
