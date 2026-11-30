import { useState } from "react";
import { Terminal } from "lucide-react";
import { Button, toast } from "@heroui/react";
import { SHELL_VAR_NAME } from "@agentgate/protocol";
import { confirmDialog } from "@hanskristoffer/taurio/runtime";
import { Badge, Modal, Panel, RowMenu } from "../components/ui.tsx";
import { EnvRows, ShowValues } from "../components/EnvFileEditor.tsx";
import { emptyRow, type EnvRow } from "../components/env-file.ts";
import type { ViewProps } from "../types.ts";
import { control } from "../api.ts";
import { ago } from "./utils.ts";

/** Shell variables every machine's shells and agent sessions get (shell-vars.ts in the daemon), and whether this
 * machine's shells read them. Values are edited only on the daemon's own machine, where they may be shown. */
export function ShellVariables({ data, connection, perform, local }: ViewProps) {
  const shell = data.shellVars;
  const [editing, setEditing] = useState<EnvRow[]>();
  const [shown, setShown] = useState(false);
  const [problem, setProblem] = useState<string>();
  if (!shell) return null;

  const { vars, setup } = shell;
  const ready = setup.hooks.every((h) => h.on) && setup.bashEnv !== "off";
  const anyHook = setup.hooks.some((h) => h.on) || setup.bashEnv === "on";
  const runSetup = (undo: boolean) =>
    void perform(async () => {
      const { changes, notes } = await control(connection, "env setup", undo ? { undo } : {});
      toast(
        changes.length
          ? undo
            ? "This machine's shells no longer read them"
            : "This machine's shells read them now"
          : "Nothing changed",
        notes.length ? { description: notes.join(" ") } : undefined,
      );
    });
  const edit = () =>
    void perform(async () => {
      const { vars: values } = await control(connection, "env get", {});
      const rows = Object.entries(values).map(([key, value]) => ({ ...emptyRow(), key, value }));
      setProblem(undefined);
      setShown(false);
      setEditing(rows.length ? rows : [emptyRow()]);
    });
  const save = (rows: EnvRow[]) => {
    const filled = rows.filter((r) => r.key || r.value);
    const seen = new Set<string>();
    for (const r of filled) {
      if (!r.key) return setProblem("Give every value a name");
      if (!SHELL_VAR_NAME.test(r.key))
        return setProblem(`${r.key} is not a variable name: use letters, digits and underscores`);
      if (seen.has(r.key)) return setProblem(`${r.key} is set twice`);
      seen.add(r.key);
    }
    const next: Record<string, string | null> = Object.fromEntries(filled.map((r) => [r.key, r.value]));
    for (const v of vars) if (!seen.has(v.name)) next[v.name] = null;
    if (!Object.keys(next).length) return setEditing(undefined);
    void perform(async () => {
      await control(connection, "env set", { vars: next });
      setEditing(undefined);
    }, "Saved for every machine");
  };

  return (
    <Panel
      title="Shell variables"
      detail="Environment variables every machine's terminals, setup scripts and agent sessions get, like a registry token"
      action={
        local && (
          <Button size="sm" variant="tertiary" onPress={edit}>
            {vars.length ? "Edit" : "Add variables"}
          </Button>
        )
      }
      foot={
        local
          ? undefined
          : "Values can only be seen and edited on that machine: in the app there, or with agentgate env set in a terminal."
      }
    >
      {vars.map((v) => (
        <div className="item" key={v.name}>
          <div className="machine-icon">
            <Terminal size={16} />
          </div>
          <div className="grow">
            <code>{v.name}</code>
            <small>
              Set on {v.from} · {ago(v.updatedAt)}
            </small>
          </div>
          <RowMenu
            label={`More for ${v.name}`}
            items={[
              {
                label: "Remove from every machine",
                danger: true,
                onAction: async () => {
                  if (
                    await confirmDialog(`Remove ${v.name} from every machine?`, {
                      destructive: true,
                      okLabel: "Remove",
                    })
                  )
                    void perform(() => control(connection, "env rm", { names: [v.name] }), `${v.name} removed`);
                },
              },
            ]}
          />
        </div>
      ))}
      <div className="item">
        <div className="grow">
          <div className="row">
            <strong>This machine</strong>
            <Badge good={ready} tone={setup.bashEnv === "taken" ? "warning" : undefined}>
              {ready ? "Shells read them" : setup.off ? "Off" : "Not set up"}
            </Badge>
          </div>
          <small>
            {ready
              ? `Loaded from ${setup.file} by ${setup.hooks.map((h) => h.path.split("/").pop()).join(", ")}${setup.bashEnv === "on" ? " and BASH_ENV" : ""}`
              : setup.off
                ? "You stopped loading them on this machine, so its shells don't get them."
                : "Each machine adds a line that loads them to its shell startup files by itself once there is a variable."}
          </small>
          {setup.bashEnv === "taken" && (
            <small className="danger">
              BASH_ENV is set to something else here, so commands agents run with bash -c miss them.
            </small>
          )}
          {setup.restart?.map((service) => (
            <small className="danger" key={service}>
              {service} started before the variables were set up, so its agent sessions miss them. Restart it: systemctl
              --user restart {service}
            </small>
          ))}
        </div>
        {local && !ready && (
          <Button size="sm" variant="tertiary" onPress={() => runSetup(false)}>
            {setup.off ? "Turn on" : "Set up"}
          </Button>
        )}
        {local && anyHook && (
          <RowMenu
            label="More for this machine"
            items={[{ label: "Stop loading them here", onAction: () => runSetup(true) }]}
          />
        )}
      </div>
      {editing && (
        <Modal title="Shell variables" size="lg" close={() => setEditing(undefined)}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              save(editing);
            }}
          >
            <p className="muted">
              Saved for every machine. Values are used exactly as typed. New terminals, setup scripts and agent commands
              get them; shells that are already open don't.
            </p>
            <div className="env-toolbar">
              <span />
              <ShowValues shown={shown} setShown={setShown} />
            </div>
            <EnvRows
              rows={editing}
              setRows={(update) => setEditing((rows) => (rows ? update(rows) : rows))}
              shown={shown}
              literal
            />
            {problem && <small className="danger env-problem">{problem}</small>}
            <div className="inline-form">
              <Button type="submit" size="sm">
                Save
              </Button>
              <Button size="sm" variant="tertiary" onPress={() => setEditing(undefined)}>
                Cancel
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </Panel>
  );
}
