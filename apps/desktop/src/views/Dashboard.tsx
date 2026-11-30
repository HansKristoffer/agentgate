import { ArrowRight, Boxes, Monitor, TriangleAlert, Users } from "lucide-react";
import { Button } from "@heroui/react";
import { Badge, Empty, Panel, ProviderIcon, type BadgeTone } from "../components/ui.tsx";
import { AccountQuota } from "../features/proxy/AccountQuota.tsx";
import { TokenCalendar } from "../features/proxy/TokenCalendar.tsx";
import { TokenUsage } from "../features/proxy/TokenUsage.tsx";
import type { ViewProps } from "../types.ts";
import { GCLOUD_SIGNIN_STARTED, INFISICAL_SIGNIN_STARTED, signInToGcloud, signInToInfisical } from "../api.ts";
import { accountProblem, problems, type Page } from "@agentgate/protocol/attention";
import { providerName, toolName } from "./utils.ts";

function problemTone(problem: string): BadgeTone {
  if (problem === "Refresh failed") return "danger";
  if (problem === "Disabled") return "default";
  return "warning";
}

const pageTitle: Record<Page, string> = {
  accounts: "Accounts",
  servers: "MCP servers",
  skills: "Skills",
  projects: "Projects",
  nodes: "Machines",
};

export function Dashboard({
  data,
  connection,
  perform,
  local,
  navigate,
}: ViewProps & { navigate: (view: Page) => void }) {
  const issues = problems(data);
  const enabledAccounts = data.accounts.filter((a) => a.account.enabled).length;
  const onlineNodes = data.nodes.filter((n) => n.online).length;
  return (
    <>
      <div className="stats">
        {[
          {
            icon: Users,
            value: enabledAccounts,
            total: data.accounts.length,
            label: "Enabled accounts",
            view: "accounts" as const,
          },
          {
            icon: Boxes,
            value: data.servers.length,
            total: data.servers.length,
            label: "MCP servers",
            view: "servers" as const,
          },
          {
            icon: Monitor,
            value: onlineNodes,
            total: data.nodes.length,
            label: "Machines online",
            view: "nodes" as const,
          },
        ].map((stat) => (
          <button key={stat.label} type="button" className="stat" onClick={() => navigate(stat.view)}>
            <div className="stat-top">
              <stat.icon size={16} />
              <ArrowRight size={14} />
            </div>
            <strong>
              {stat.value}
              {stat.total !== stat.value && <span className="stat-total">/ {stat.total}</span>}
            </strong>
            <span>{stat.label}</span>
          </button>
        ))}
      </div>
      {issues.length > 0 && (
        <Panel title="Needs attention" detail="Items Agentgate can't resolve on its own">
          {issues.map((p) => (
            <div className="item" key={p.key}>
              <div className="status-icon warning" aria-hidden="true">
                <TriangleAlert size={16} />
              </div>
              <div className="grow">
                <strong>{p.title}</strong>
                {p.detail && <small>{p.detail}</small>}
              </div>
              {p.signIn && local ? (
                // The CLI's browser login answers on the daemon's machine, which is this one.
                <Button
                  size="sm"
                  onPress={() =>
                    void (p.signIn === "gcloud"
                      ? perform(() => signInToGcloud(connection), GCLOUD_SIGNIN_STARTED)
                      : perform(() => signInToInfisical(connection), INFISICAL_SIGNIN_STARTED))
                  }
                >
                  Sign in
                </Button>
              ) : (
                <Button size="sm" variant="tertiary" onPress={() => navigate(p.page)}>
                  {pageTitle[p.page]}
                  <ArrowRight size={14} />
                </Button>
              )}
            </div>
          ))}
        </Panel>
      )}
      <Panel
        title="Subscription pool"
        detail="Sessions automatically move to the next available account"
        action={
          data.accounts.length > 0 && (
            <Button size="sm" variant="ghost" onPress={() => navigate("accounts")}>
              Manage
              <ArrowRight size={14} />
            </Button>
          )
        }
      >
        {!data.accounts.length ? (
          <Empty>
            <Users size={22} />
            {data.detected.length ? (
              <>
                <strong>
                  Signed in to {data.detected.map((d) => providerName(d.provider)).join(" and ")} on this machine
                </strong>
                <p>
                  {data.detected
                    .map((d) => d.email)
                    .filter((e, i, all) => all.indexOf(e) === i)
                    .join(", ")}
                  . Add {data.detected.length === 1 ? "it" : "them"} to the pool with one browser confirmation each.
                </p>
              </>
            ) : (
              <>
                <strong>Your pool starts with one account</strong>
                <p>Add a Claude, Codex or Cursor login to route your sessions through Agentgate.</p>
              </>
            )}
            <Button size="sm" variant="tertiary" onPress={() => navigate("accounts")}>
              {data.detected.length ? "Add to pool" : "Add an account"}
              <ArrowRight size={14} />
            </Button>
          </Empty>
        ) : (
          data.accounts.map((a) => {
            const problem = accountProblem(a);
            return (
              <div className="item" key={a.account.id}>
                <ProviderIcon provider={a.account.provider} />
                <div className="grow">
                  <strong>{a.account.label}</strong>
                  <small>
                    {providerName(a.account.provider)} · {a.account.email ?? a.account.plan ?? "Subscription"}
                  </small>
                </div>
                {problem ? (
                  <Badge tone={problemTone(problem)}>{problem}</Badge>
                ) : (
                  a.active && a.account.enabled && <Badge good>In {toolName(a.account.provider)}</Badge>
                )}
                <AccountQuota account={a} />
              </div>
            );
          })
        )}
      </Panel>
      {data.accounts.length > 0 && <TokenCalendar connection={connection} />}
      {data.accounts.length > 0 && <TokenUsage connection={connection} />}
    </>
  );
}
