import { z } from "zod";
import { setShellVars, setupShell, shellVarValues, shellVarsStatus } from "../shell-vars.ts";
import { asUserError, controlOp, UserError } from "./registry.ts";

/** Shell variables (shell-vars.ts): names, values and how this machine's shells read them. */

const ago = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 16);

controlOp({
  name: "env ls",
  summary: "shell variables shared with every machine (names only), and whether this machine's shells read them",
  input: z.object({}).strict(),
  needs: "store",
  run: (_, { s }) => shellVarsStatus(s),
  terminal: {
    usage: "env ls",
    parse(args) {
      if (args.length) throw new UserError();
      return { input: {} };
    },
    print({ vars, setup }) {
      const lines = vars.length
        ? vars.map((v) => `${v.name.padEnd(36)} set on ${v.from}, ${ago(v.updatedAt)}`)
        : ["No shell variables. Add one with: agentgate env set NAME"];
      const off = setup.hooks.filter((h) => !h.on);
      if (setup.off) {
        lines.push("", "You stopped loading them on this machine. Turn it back on with: agentgate env setup");
      } else if (off.length || setup.bashEnv === "off") {
        lines.push("", "This machine's shells don't read them yet. Run: agentgate env setup");
      } else if (setup.bashEnv === "taken") {
        lines.push("", "BASH_ENV is set to something else here, so commands agents run with bash -c miss them.");
      }
      for (const service of setup.restart ?? []) {
        lines.push("", `${service} started before BASH_ENV was set; restart it: systemctl --user restart ${service}`);
      }
      return lines;
    },
  },
});

// Not loopback-only: it takes a secret in and never shows one.
controlOp({
  name: "env set",
  summary: "set a shell variable on every machine (the value comes from stdin, or is asked for)",
  input: z.object({ vars: z.record(z.string(), z.string().nullable()) }),
  needs: "store",
  run: ({ vars }, { s }) => asUserError(() => setShellVars(s, vars)),
  terminal: {
    usage: "env set NAME < value",
    stdin: true,
    secretPrompt: (words) => `Value for ${words[2] ?? "the variable"}:`,
    parse(args, stdin) {
      const [name, ...extra] = args;
      if (!name || extra.length || name.includes("=")) {
        throw new UserError(name?.includes("=") ? "Give the value on stdin, not the command line" : "");
      }
      if (stdin === undefined) throw new UserError("Pipe the value in");
      // A piped value usually ends with the newline echo or a file added.
      const value = stdin.replace(/\r?\n$/, "");
      // Usually a command before the pipe that failed: saving it would lose the value on every machine.
      if (!value)
        throw new UserError(`The value is empty, so ${name} was left as it was. To remove it: env rm ${name}`);
      return { input: { vars: { [name]: value } } };
    },
    print: ({ names }) => [`${names.join(", ")} set on every machine`],
  },
});

controlOp({
  name: "env rm",
  summary: "remove shell variables from every machine",
  input: z.object({ names: z.array(z.string()).min(1) }),
  needs: "store",
  run: ({ names }, { s }) => asUserError(() => setShellVars(s, Object.fromEntries(names.map((n) => [n, null])))),
  terminal: {
    usage: "env rm NAME [...]",
    parse(args) {
      if (!args.length) throw new UserError();
      return { input: { names: args } };
    },
    print: ({ names }) => [`${names.join(", ")} removed from every machine`],
  },
});

// Loopback-only: it shows the values.
controlOp({
  name: "env get",
  summary: "print a shell variable's value",
  input: z.object({ names: z.array(z.string()).optional() }),
  needs: "store",
  loopbackOnly: true,
  run: ({ names }, { s }) => ({ vars: shellVarValues(s, names) }),
  terminal: {
    usage: "env get NAME",
    parse(args) {
      if (args.length !== 1) throw new UserError();
      return { input: { names: args } };
    },
    print: ({ vars }, { input }) => {
      const name = input.names![0]!;
      const value = vars[name];
      return value === undefined ? { lines: [`No shell variable ${name}`], code: 1 } : [value];
    },
  },
});

// Loopback-only: it edits this machine's shell startup files, which a remote connection must not do.
controlOp({
  name: "env setup",
  summary:
    "make this machine's shells and agent sessions read the shell variables, as the daemon does by itself (--undo: stop for good)",
  input: z.object({ undo: z.boolean().optional() }),
  needs: "store",
  loopbackOnly: true,
  run: ({ undo }, { s }) => asUserError(() => setupShell(s, !!undo)),
  terminal: {
    usage: "env setup [--undo]",
    parse(args) {
      if (args.length > 1 || (args[0] && args[0] !== "--undo")) throw new UserError();
      return { input: args[0] ? { undo: true } : {} };
    },
    print: ({ changes, notes }, { input }) => [
      ...(changes.length ? changes : [input.undo ? "Nothing to undo" : "Already set up"]),
      ...notes,
    ],
  },
});
