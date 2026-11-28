import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { pMap } from "hanzio";
import { Button, Card, DateField, Label } from "@heroui/react";
import { ChevronRight, Copy, Pause, Play, RefreshCw } from "lucide-react";
import type { RequestDetail, RequestPage, ProxyRequest } from "@agentgate/protocol";
import type { ViewProps } from "../types.ts";
import { request } from "../api.ts";
import { Badge, Choice, Empty, Field, HeaderActions, Modal, Panel, type BadgeTone } from "../components/ui.tsx";
import { useDaemon } from "../useDaemon.ts";
import { compactTime, fullTime, providerOptions } from "./utils.ts";

const TEXT_FILTERS = new Set(["search", "model"]);

function outcomeTone(outcome: ProxyRequest["outcome"]): BadgeTone {
  if (outcome === "success") return "success";
  if (outcome === "failed") return "danger";
  if (outcome === "pending") return "accent";
  return "warning";
}

/** Memoized request list so typing in the filter inputs never re-renders up to 1,000 request rows. */
const RequestRows = memo(function RequestRows({
  requests,
  accountLabels,
  onSelect,
}: {
  requests: ProxyRequest[];
  accountLabels: Map<string, string>;
  onSelect: (id: string) => void;
}) {
  const todayStart = new Date().setHours(0, 0, 0, 0);
  return (
    <>
      {requests.map((r) => (
        <button type="button" className="item activity-request" key={r.id} onClick={() => onSelect(r.id)}>
          <span className="grow">
            <strong>
              {r.routedModel || r.provider} · {(r.account && accountLabels.get(r.account)) || r.account || "No account"}
            </strong>
            <small className="activity-meta" title={fullTime(r.at)}>
              {[
                compactTime(r.at, todayStart),
                r.selection,
                `${r.attempts} ${r.attempts === 1 ? "attempt" : "attempts"}`,
                r.headersMs !== undefined && `${r.headersMs} ms`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </small>
          </span>
          <Badge tone={outcomeTone(r.outcome)}>
            {r.outcome}
            {r.failure ? ` · ${r.failure}` : ""}
          </Badge>
          <ChevronRight size={14} className="muted" />
        </button>
      ))}
    </>
  );
});

export function ActivityView({ data, connection, perform }: ViewProps) {
  const [query, setQuery] = useState(""),
    [follow, setFollow] = useState(true);
  const [detail, setDetail] = useState<RequestDetail>();
  const latest = useDaemon(follow && (() => request<RequestPage>(connection, `/requests?${query}`)), {
    topics: ["activity"],
    deps: [query],
    key: `activity?${query}`,
    staleTime: 3_000,
  });
  // While paused, the list is held here: it no longer reloads, and older pages are appended to it.
  const [held, setHeld] = useState<{ page?: RequestPage; error: string }>({ error: "" });
  const serial = useRef(0);
  const loadHeld = useCallback(
    async (cursor?: string, seed?: RequestPage) => {
      const generation = ++serial.current;
      const q = new URLSearchParams(query);
      if (cursor) q.set("cursor", cursor);
      try {
        const result = await request<RequestPage>(connection, `/requests?${q}`);
        if (generation !== serial.current) return;
        setHeld((old) => {
          const base = seed ?? old.page;
          return {
            error: "",
            page:
              cursor && !result.cursorReset
                ? { ...result, requests: [...(base?.requests ?? []), ...result.requests].slice(-1000) }
                : result,
          };
        });
      } catch (e) {
        if (generation === serial.current) setHeld((old) => ({ ...old, error: String(e) }));
      }
    },
    [connection, query],
  );
  useEffect(() => {
    if (!follow) void loadHeld();
  }, [query]);
  const page = follow ? latest.data : held.page;
  const error = follow ? latest.error : held.error;
  const toggleFollow = () => {
    serial.current++;
    setHeld({ page: follow ? latest.data : undefined, error: "" });
    setFollow(!follow);
  };
  const loadOlder = () => {
    if (!page?.nextCursor) return;
    if (follow) {
      // Automatically pause and append older requests in one click instead of asking the user to pause first.
      setHeld({ page, error: "" });
      setFollow(false);
      void loadHeld(page.nextCursor, page);
    } else {
      void loadHeld(page.nextCursor);
    }
  };
  const accountLabels = useMemo(
    () => new Map(data.accounts.map((a) => [a.account.id, a.account.label])),
    [data.accounts],
  );
  // Dropdown and date filters apply immediately; text search waits briefly so typing doesn't query on every letter.
  const [filters, setFilters] = useState<Record<string, string>>({});
  const lastChangedKey = useRef("");
  const [more, setMore] = useState(false);
  const [cleared, setCleared] = useState(0);
  const set = (key: string) => (value: unknown) => {
    lastChangedKey.current = key;
    setFilters((f) => ({ ...f, [key]: String(value ?? "").trim() }));
  };
  useEffect(() => {
    const apply = () => {
      const next = new URLSearchParams();
      for (const [key, value] of Object.entries(filters)) if (value) next.set(key, value);
      setQuery(next.toString());
    };
    if (!TEXT_FILTERS.has(lastChangedKey.current)) {
      apply();
      return;
    }
    const timer = setTimeout(apply, 180);
    return () => clearTimeout(timer);
  }, [filters]);
  const extra = ["account", "failure", "model", "since", "until"].filter((key) => filters[key]).length;
  const showDetail = useCallback(
    (id: string) => {
      void perform(async () =>
        setDetail(await request<RequestDetail>(connection, `/requests/${encodeURIComponent(id)}`)),
      );
    },
    [connection, perform],
  );
  const copyDiagnostics = () =>
    perform(async () => {
      const rows = await pMap(
        page?.requests ?? [],
        (row) => request<RequestDetail>(connection, `/requests/${encodeURIComponent(row.id)}`),
        { concurrency: 8 },
      );
      await navigator.clipboard.writeText(rows.map((row) => JSON.stringify(row)).join("\n"));
    }, "Loaded diagnostics copied as NDJSON");
  const options = (all: string, ids: string[]) => [
    { id: "", label: all },
    ...ids.map((id) => ({ id, label: id[0]!.toUpperCase() + id.slice(1) })),
  ];
  const time = (name: string, label: string) => (
    <DateField
      className="field"
      granularity="minute"
      // The field gives local time; the daemon filters on Unix milliseconds.
      onChange={(value) => set(name)(value ? new Date(value.toString()).getTime() : "")}
    >
      <Label>{label}</Label>
      <DateField.Group>
        <DateField.Input>{(segment) => <DateField.Segment segment={segment} />}</DateField.Input>
      </DateField.Group>
    </DateField>
  );
  const choice = (name: string, label: string, list: { id: string; label: string }[]) => (
    <Choice label={label} defaultSelectedKey="" options={list} onSelectionChange={set(name)} />
  );
  return (
    <>
      <HeaderActions>
        <Button size="sm" variant="ghost" isDisabled={!page?.requests.length} onPress={() => void copyDiagnostics()}>
          <Copy size={14} />
          Copy NDJSON
        </Button>
        <Button
          size="sm"
          variant="ghost"
          isIconOnly
          aria-label="Refresh requests"
          onPress={() => void (follow ? latest.reload() : loadHeld())}
        >
          <RefreshCw size={14} />
        </Button>
        <Button size="sm" variant="tertiary" onPress={toggleFollow}>
          {follow ? <Pause size={14} /> : <Play size={14} />}
          {follow ? "Pause" : "Follow"}
        </Button>
      </HeaderActions>
      <Panel detail={follow ? "Live · updates as requests finish" : "Paused · showing captured page"}>
        <div className="item stack" key={cleared}>
          <div className="activity-filters">
            {choice("provider", "Provider", [{ id: "", label: "All providers" }, ...providerOptions])}
            {choice(
              "outcome",
              "Outcome",
              options("All outcomes", ["pending", "success", "failed", "interrupted", "cancelled"]),
            )}
            <Field label="Search" onChange={set("search")} placeholder="Request ID, model or account" />
          </div>
          {/* Hidden rather than removed, so the fields keep showing the filters they set. */}
          <div className={more ? "activity-filters" : "hidden"}>
            {choice("account", "Account", [
              { id: "", label: "All accounts" },
              ...data.accounts.map((a) => ({ id: a.account.id, label: a.account.label })),
            ])}
            {choice(
              "failure",
              "Failure",
              options("All reasons", [
                "quota",
                "rate",
                "login",
                "model",
                "transient",
                "request",
                "cancelled",
                "budget",
                "stateful",
              ]),
            )}
            <Field label="Model" onChange={set("model")} placeholder="Exact routed model" />
            {time("since", "From")}
            {time("until", "Until")}
          </div>
          <div className="row">
            <Button size="sm" variant="ghost" onPress={() => setMore(!more)}>
              {more ? "Fewer filters" : extra ? `More filters · ${extra}` : "More filters"}
            </Button>
            {Object.values(filters).some(Boolean) && (
              <Button
                size="sm"
                variant="ghost"
                onPress={() => {
                  setFilters({});
                  setCleared((n) => n + 1);
                }}
              >
                Clear filters
              </Button>
            )}
          </div>
        </div>
        {error && (
          <div className="item danger" role="alert">
            {error}
          </div>
        )}
        {page?.cursorReset && (
          <div className="item">
            <small>Older activity was removed by retention. Showing the available results.</small>
          </div>
        )}
        {!page ? (
          !error && <Empty>Loading activity…</Empty>
        ) : !page.requests.length ? (
          <Empty>No matching requests</Empty>
        ) : (
          <RequestRows requests={page.requests} accountLabels={accountLabels} onSelect={showDetail} />
        )}
        {page?.nextCursor && (
          <div className="item item-actions">
            <Button size="sm" variant="tertiary" onPress={loadOlder}>
              Load older requests
            </Button>
          </div>
        )}
      </Panel>
      {detail && (
        <Modal title="Request details" close={() => setDetail(undefined)}>
          <dl className="facts">
            <dt>Request</dt>
            <dd>
              <code>{detail.request.id}</code>
            </dd>
            <dt>Time</dt>
            <dd>{fullTime(detail.request.at)}</dd>
            <dt>Model</dt>
            <dd>
              {detail.request.requestedModel} → {detail.request.routedModel}
            </dd>
            <dt>Outcome</dt>
            <dd>
              {detail.request.outcome} · HTTP {detail.request.status}
            </dd>
            <dt>Timing</dt>
            <dd>
              {detail.request.headersMs ?? "—"} ms headers · {detail.request.firstByteMs ?? "—"} ms first byte ·{" "}
              {detail.request.durationMs ?? "—"} ms total
            </dd>
            <dt>Stream</dt>
            <dd>{detail.request.stream ?? "—"}</dd>
          </dl>
          <Card className="rows">
            {detail.attempts.map((a) => (
              <div className="item" key={a.id}>
                <span className="grow">
                  <strong>
                    Attempt {a.number} · {accountLabels.get(a.account) ?? a.account}
                  </strong>
                  <small className="activity-meta">
                    {a.selection} · {a.headersMs} ms
                    {a.failure ? ` · ${a.failure}` : ""}
                  </small>
                </span>
                <Badge good={a.status < 400}>HTTP {a.status}</Badge>
              </div>
            ))}
          </Card>
        </Modal>
      )}
    </>
  );
}
