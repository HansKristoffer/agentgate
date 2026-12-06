import { useEffect, useMemo, useRef, useState } from "react";
import { useChanges } from "./useChanges.ts";
import { prefetch, useDaemon } from "./useDaemon.ts";
import { Feed } from "./AppContext.tsx";
import { trimTrailingSlash } from "hanzio";
import { Alert, Button, ScrollShadow, Spinner, Toast, toast } from "@heroui/react";
import { messageOf } from "@hanskristoffer/taurio/runtime";
import { AppShell, useAppShortcuts, useAppUpdate, useAppVersion } from "@hanskristoffer/taurio/react";
import {
  Activity,
  BarChart3,
  Boxes,
  CheckCircle2,
  ChevronRight,
  CircleHelp,
  Factory as FactoryIcon,
  FolderGit2,
  Inbox,
  Layers,
  LayoutDashboard,
  Monitor,
  Settings as Gear,
  SlidersHorizontal,
  Sparkles,
  SquareTerminal,
  Users,
} from "lucide-react";
import {
  nodeThreadsSchema,
  type Connection,
  type ModelTokens,
  type RequestPage,
  type TokenHour,
} from "@agentgate/protocol";
import {
  desktopStatus,
  factoryOrigin,
  loadConnection,
  localAction,
  localConnection,
  native,
  request,
  saveConnection,
  status,
} from "./api.ts";
import { Accounts } from "./views/Accounts.tsx";
import { ActivityView } from "./views/Activity.tsx";
import { Dashboard } from "./views/Dashboard.tsx";
import { Nodes } from "./views/Nodes.tsx";
import { Projects } from "./views/Projects.tsx";
import { Servers } from "./views/Servers.tsx";
import { Settings } from "./views/Settings.tsx";
import { Skills } from "./views/Skills.tsx";
import { T3Code } from "./views/T3Code.tsx";
import {
  Factory,
  FACTORY_SECTIONS,
  loadSavedFactoryMachine,
  warmFactoryHealth,
  type FactoryHandle,
  type FactoryLiveState,
  type FactorySection,
} from "./views/Factory.tsx";
import { desktopActions } from "./views/ClaudeDesktop.tsx";
import { tokenYearStart } from "./views/utils.ts";
import { problems } from "@agentgate/protocol/attention";
import { useDesktopNotifications, useDesktopTray } from "./desktopTray.ts";
import type { Perform } from "./types.ts";
import { AppMark, Badge, BusyContext, PendingContext, Field, HeaderSlot, Modal } from "./components/ui.tsx";
import { ErrorBoundary } from "./components/ErrorBoundary.tsx";

const navigation = [
  { id: "overview", title: "Overview", icon: LayoutDashboard, group: 0 },
  { id: "accounts", title: "Accounts", icon: Users, group: 1 },
  { id: "servers", title: "MCP servers", icon: Boxes, group: 1 },
  { id: "skills", title: "Skills", icon: Sparkles, group: 1 },
  { id: "projects", title: "Projects", icon: FolderGit2, group: 1 },
  { id: "nodes", title: "Machines", icon: Monitor, group: 2 },
  { id: "t3", title: "T3 Code", icon: SquareTerminal, group: 2 },
  { id: "factory", title: "Factory", icon: FactoryIcon, group: 2 },
  { id: "activity", title: "Activity", icon: Activity, group: 3 },
  { id: "settings", title: "Settings", icon: Gear, group: 4 },
] as const;
const sidebarNav = navigation.filter((n) => n.id !== "settings");
type View = (typeof navigation)[number]["id"];
const FACTORY_SUB_ICONS: Record<FactorySection, typeof Layers> = {
  board: Layers,
  dashboard: BarChart3,
  intake: Inbox,
  done: CheckCircle2,
  settings: SlidersHorizontal,
};
const descriptions: Record<View, string> = {
  overview: "Subscription pool, token activity and health",
  accounts: "Shared pool for Claude, Codex, Cursor and Claude Desktop",
  servers: "Shared MCP servers across your projects and machines",
  skills: "Synced skills and global instructions across machines",
  projects: "Per-repository MCP servers, skills and env files",
  nodes: "Paired machines, relay sync and shared CLI logins",
  t3: "Active threads across machines and one-click handoffs",
  factory: "Issues worked in T3 Code threads across paired machines",
  activity: "Model requests routed by this daemon · prompts and credentials excluded",
  settings: "Coding tools, pool policy, background service and backups",
};

/** Loads the saved connection and follows its change feed, which every read under it uses. */
export function App() {
  const [connection, setConnection] = useState<Connection>({
    url: "http://127.0.0.1:7878",
  });
  const [localUrl, setLocalUrl] = useState("http://127.0.0.1:7878");
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState("");
  useEffect(() => {
    if (!native) {
      setReady(true);
      setLoadError("Open the Agentgate native app to connect to your setup.");
      return;
    }
    let cancelled = false;
    void Promise.all([loadConnection(), localConnection()])
      .then(([c, own]) => {
        if (!cancelled) {
          setConnection(c);
          setLocalUrl(own.url);
          setReady(true);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setLoadError(String(e));
          setReady(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const versions = useChanges(connection, ready);
  const cache = useMemo(() => new Map<string, unknown>(), [connection]);
  return (
    <Feed value={{ connection, versions, cache }}>
      <Main
        connection={connection}
        cache={cache}
        connect={setConnection}
        local={trimTrailingSlash(connection.url.replace("localhost", "127.0.0.1")) === localUrl}
        ready={ready && native}
        loadError={loadError}
      />
    </Feed>
  );
}

function Main({
  connection,
  cache,
  connect,
  local,
  ready,
  loadError,
}: {
  connection: Connection;
  cache: Map<string, unknown>;
  connect: (c: Connection) => void;
  local: boolean;
  ready: boolean;
  loadError: string;
}) {
  const [view, setView] = useState<View>("overview");
  const [factoryMounted, setFactoryMounted] = useState(false);
  const [factoryMachine, setFactoryMachine] = useState("");
  const [factoryHash, setFactoryHash] = useState("#/");
  const factoryRef = useRef<FactoryHandle | null>(null);
  const [factoryState, setFactoryState] = useState<FactoryLiveState>({
    section: "board",
    hash: "#/",
    open: 0,
    needsYou: 0,
    repos: [],
    repoScope: "",
    connected: false,
    loaded: false,
    issueTitle: null,
  });
  const version = useAppVersion();
  const [welcome, setWelcome] = useState(false);
  // Actions under way, by key: each control shows its own, and the rest of the window stays usable. Only actions
  // without a key of their own block the open dialogs, since a dialog's own submit is one of those.
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  // Checked on launch, every four hours, and when the window regains focus (at most every ten minutes), since the app
  // is left open for days. Nothing downloads until the user chooses to install; offline is not an error.
  const updater = useAppUpdate({ enabled: native });
  const { check } = updater;
  useEffect(() => {
    if (!native) return;
    let last = Date.now();
    const focus = () => {
      if (Date.now() - last < 10 * 60_000) return;
      last = Date.now();
      void check();
    };
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, [native, check]);
  // A closed offer stays closed for that version, so the next check does not bring it back; a newer one is offered.
  const [dismissed, setDismissed] = useState("");
  const [connectOpen, setConnectOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  const running = useRef(new Set<string>());
  const unkeyed = useRef(new Set<string>());
  const selected = navigation.find((n) => n.id === view)!;

  // Warm Overview's token charts in parallel with /status on launch instead of waiting for /status to resolve first.
  useEffect(() => {
    if (!ready) return;
    const todayStart = new Date().setHours(0, 0, 0, 0);
    void prefetch(
      cache,
      connection,
      "token-hours",
      () => request<TokenHour[]>(connection, `/proxy/tokens/hours?since=${tokenYearStart()}`),
      30_000,
    );
    void prefetch(
      cache,
      connection,
      "tokens:today",
      () => request<ModelTokens[]>(connection, `/proxy/tokens?since=${todayStart}`),
      30_000,
    );
  }, [ready, cache, connection]);

  // The two reads the whole app shares. They follow the change feed, also while the window is hidden, because the
  // tray menu and the notifications depend on them; only their safety interval slows.
  const statusRead = useDaemon(ready && (() => status(connection)), { topics: ["status"], hidden: 60_000 });
  const data = statusRead.data;
  useEffect(() => {
    if (data?.node && !factoryMachine) setFactoryMachine(loadSavedFactoryMachine(data.node));
  }, [data?.node, factoryMachine]);
  // Claude Desktop is per Mac: only the local daemon reports it.
  const desktopRead = useDaemon(ready && local && (() => desktopStatus(connection)), {
    topics: ["desktop"],
    hidden: 60_000,
  });
  const desktop = desktopRead.data;
  // One failed read, such as during a daemon restart, leaves the window usable while someone types; two in a row
  // block it. With nothing shown yet, the first error is all there is to show.
  const down = statusRead.failures >= 2 || (!data && !!statusRead.error);
  const error = loadError || (down ? statusRead.error : "");
  const updated = statusRead.stale && statusRead.at ? Math.round((Date.now() - statusRead.at) / 1000) : undefined;
  const refresh = () => Promise.all([statusRead.reload(), desktopRead.reload()]).then(() => {});
  useEffect(() => {
    const offer = updater.update;
    if (!offer || offer.version === dismissed) return;
    const id = toast(`Agentgate ${offer.version} is available.`, {
      timeout: 0,
      onClose: () => setDismissed(offer.version),
      actionProps: {
        children: "Restart to update",
        onPress: () => void updater.install().catch((e) => toast.danger(messageOf(e), { timeout: 0 })),
      },
    });
    return () => toast.close(id);
  }, [updater.update, updater.install, dismissed]);

  const openView = (id: View) => {
    if (id === "factory") {
      setFactoryMounted(true);
      if (view === "factory") {
        setFactoryHash("#/");
        factoryRef.current?.navigate("#/");
        setFactoryState((prev) => ({
          ...prev,
          section: "board",
          hash: "#/",
          issueTitle: null,
        }));
      } else {
        setView("factory");
      }
    } else {
      setView(id);
    }
  };
  useAppShortcuts({
    ",": () => setView("settings"),
    "1": () => openView("overview"),
    "2": () => openView("accounts"),
    "3": () => openView("servers"),
    "4": () => openView("skills"),
    "5": () => openView("projects"),
    "6": () => openView("nodes"),
    "7": () => openView("t3"),
    "8": () => openView("factory"),
    "9": () => openView("activity"),
  });
  // First run on this Mac: ask where Claude is used, so Claude Desktop users land on their screen.
  useEffect(() => {
    if (local && data && !data.accounts.length && !localStorage.getItem("onboarding")) setWelcome(true);
  }, [local, data]);
  const track = () => {
    setPending(new Set(running.current));
    setBusy(unkeyed.current.size > 0);
  };
  /** Runs an action and refreshes; what the daemon applies after it arrives through the change feed. A second press of
   * the same action while it runs is ignored; `key` names it when the message does not, and is what `usePending` asks
   * about. An action with neither is never mistaken for another. */
  const perform: Perform = async (task, message, key) => {
    const id = key ?? message ?? crypto.randomUUID();
    if (running.current.has(id)) return;
    running.current.add(id);
    if (key === undefined) unkeyed.current.add(id);
    track();
    try {
      await task();
      await refresh();
      // Confirmations fade on their own; errors stay until dismissed.
      if (message) toast(message);
    } catch (e) {
      toast.danger(messageOf(e), { timeout: 0 });
    } finally {
      running.current.delete(id);
      unkeyed.current.delete(id);
      track();
    }
  };
  const desktopAct = desktopActions(connection, perform);
  useDesktopTray(local ? data : undefined, desktop, desktopAct.use, desktopAct.pool);
  useDesktopNotifications(local ? data : undefined, desktop, local && !!error);
  const selectedFactoryMachine = factoryMachine || data?.node || "";
  const selectedFactoryOrigin = useMemo(
    () => (data && selectedFactoryMachine ? factoryOrigin(connection, data, selectedFactoryMachine) : null),
    [connection, data, selectedFactoryMachine],
  );
  // Pre-warm the Factory health check in the background when the factory skill is installed,
  // so opening the Factory tab skips the serial /health spinner.
  useEffect(() => {
    if (!data || !selectedFactoryOrigin) return;
    if (!data.skills.some((s) => s.id === "factory")) return;
    void warmFactoryHealth(selectedFactoryOrigin).catch(() => {});
  }, [data, selectedFactoryOrigin]);

  // Warm heavier views on sidebar hover / pointerDown so clicking them renders cached data immediately.
  const warmView = (id: View) => {
    if (!ready || !data) return;
    if (id === "factory" && selectedFactoryOrigin) {
      void warmFactoryHealth(selectedFactoryOrigin).catch(() => {});
    } else if (id === "t3") {
      void prefetch(
        cache,
        connection,
        "threads",
        async () => {
          const parsed = nodeThreadsSchema.array().safeParse(await request(connection, "/threads"));
          if (!parsed.success) throw new Error("Incompatible thread data");
          return { nodes: parsed.data, jobs: {} };
        },
        8_000,
      );
    } else if (id === "activity") {
      void prefetch(cache, connection, "activity?", () => request<RequestPage>(connection, "/requests?"), 5_000);
    }
  };

  const activeFactorySection = FACTORY_SECTIONS.find((s) => s.id === factoryState.section) ?? FACTORY_SECTIONS[0]!;
  const props = data && { data, connection, perform, local, desktop };
  const renderView = () => {
    if (!props) return null;
    switch (view) {
      case "overview":
        return <Dashboard {...props} navigate={setView} titleOf={(id) => navigation.find((n) => n.id === id)!.title} />;
      case "accounts":
        return <Accounts {...props} />;
      case "servers":
        return <Servers {...props} />;
      case "skills":
        return <Skills {...props} />;
      case "projects":
        return <Projects {...props} />;
      case "nodes":
        return <Nodes {...props} />;
      case "t3":
        return <T3Code {...props} />;
      case "activity":
        return <ActivityView {...props} />;
      case "settings":
        return <Settings {...props} />;
      case "factory":
        return null;
    }
  };
  const onDesktop = !!desktop?.available;
  const counts: Partial<Record<View, number>> = data
    ? {
        accounts: data.accounts.length,
        servers: data.servers.length,
        skills: data.skills.length,
        projects: data.projects.filter((p) => p.id !== "*").length,
        nodes: data.nodes.length,
        ...(factoryState.needsYou > 0 && { factory: factoryState.needsYou }),
      }
    : {};
  // Pages with something the user has to fix, marked in the sidebar; Overview lists them.
  const attention = new Set<string>(data ? problems(data).map((p) => p.page) : []);
  if (factoryState.needsYou > 0) attention.add("factory");
  const subtitle = (() => {
    if (view === "factory") {
      if (!selectedFactoryMachine) return descriptions.factory;
      return factoryState.issueTitle
        ? `Factory on ${selectedFactoryMachine} · ${factoryState.issueTitle}`
        : `Factory on ${selectedFactoryMachine}`;
    }
    if (view === "overview" && data) {
      const online = data.nodes.filter((n) => n.online).length;
      const enabled = data.accounts.filter((a) => a.account.enabled).length;
      return `${data.node} · ${enabled} ${enabled === 1 ? "account" : "accounts"} · ${online}/${data.nodes.length} ${data.nodes.length === 1 ? "machine" : "machines"} online`;
    }
    if (view === "activity" && data) {
      return `Model requests routed by ${data.node} · prompts and credentials excluded`;
    }
    return descriptions[view];
  })();
  return (
    <BusyContext value={busy}>
      <PendingContext value={pending}>
        <HeaderSlot value={actions}>
          <AppShell
            sidebar={
              <>
                <div className="tau-drag-strip" />
                <nav className="flex flex-1 flex-col gap-0.5 overflow-x-hidden overflow-y-auto px-2 pb-2">
                  {sidebarNav.map((n, index) => {
                    const prev = sidebarNav[index - 1];
                    const divider = prev && prev.group !== n.group;
                    return (
                      <div key={n.id} className="flex flex-col gap-0.5">
                        {divider && <div className="side-divider" role="separator" />}
                        <button
                          aria-current={view === n.id && n.id !== "factory" ? "page" : undefined}
                          className={`group flex h-[34px] cursor-pointer w-full items-center gap-2.5 rounded-[10px] px-2.5 text-left text-sm font-medium whitespace-nowrap text-(--tau-side-fg) transition-[background-color,color,transform] duration-150 hover:bg-(--tau-side-row-hover) active:scale-[0.985] aria-[current=page]:bg-(--tau-side-row)${view === "factory" && n.id === "factory" ? " bg-(--tau-side-row-hover)" : ""}`}
                          onMouseEnter={() => warmView(n.id)}
                          onPointerDown={() => warmView(n.id)}
                          onClick={() => openView(n.id)}
                        >
                          <n.icon
                            size={16}
                            className="shrink-0 text-(--tau-side-fg-2) group-aria-[current=page]:text-(--tau-side-fg)"
                          />
                          {n.title}
                          {attention.has(n.id) && (
                            <span className="dot warning" role="img" aria-label="Needs attention" />
                          )}
                          {counts[n.id] !== undefined && (
                            <span className="ml-auto text-xs font-normal tabular-nums text-(--tau-side-fg-2)">
                              {counts[n.id]}
                            </span>
                          )}
                        </button>
                        {n.id === "factory" && view === "factory" && (
                          <div className="side-subnav" role="group" aria-label="Factory sections">
                            {FACTORY_SECTIONS.map((sub) => {
                              const SubIcon = FACTORY_SUB_ICONS[sub.id];
                              const active = factoryState.section === sub.id;
                              return (
                                <button
                                  key={sub.id}
                                  type="button"
                                  aria-current={active ? "page" : undefined}
                                  className="group flex h-[30px] cursor-pointer w-full items-center gap-2 rounded-[8px] px-2.5 text-left text-[13px] font-medium whitespace-nowrap text-(--tau-side-fg-2) transition-[background-color,color,transform] duration-150 hover:bg-(--tau-side-row-hover) hover:text-(--tau-side-fg) active:scale-[0.985] aria-[current=page]:bg-(--tau-side-row) aria-[current=page]:text-(--tau-side-fg)"
                                  onMouseEnter={() => factoryRef.current?.prefetch(sub.hash)}
                                  onPointerDown={() => factoryRef.current?.prefetch(sub.hash)}
                                  onClick={() => {
                                    setFactoryMounted(true);
                                    setView("factory");
                                    setFactoryHash(sub.hash);
                                    factoryRef.current?.navigate(sub.hash);
                                    setFactoryState((prev) => ({
                                      ...prev,
                                      section: sub.id,
                                      hash: sub.hash,
                                      issueTitle: null,
                                    }));
                                  }}
                                >
                                  <SubIcon size={14} className="shrink-0 opacity-80" />
                                  {sub.label}
                                  {sub.id === "board" && factoryState.needsYou > 0 && (
                                    <span className="ml-auto factory-sub-badge">{factoryState.needsYou}</span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </nav>
                <div className="flex items-center gap-2 px-3 pt-2.5 pb-3.5">
                  <Button
                    isIconOnly
                    variant="tertiary"
                    aria-label="Settings"
                    aria-current={view === "settings" ? "page" : undefined}
                    className="aria-[current=page]:bg-(--tau-side-row)"
                    onPress={() => setView("settings")}
                  >
                    <Gear size={16} />
                  </Button>
                  <Button isIconOnly variant="tertiary" aria-label="Getting started" onPress={() => setHelp(true)}>
                    <CircleHelp size={16} />
                  </Button>
                  <Button
                    variant="tertiary"
                    className="min-w-0 flex-1 justify-start"
                    onPress={() => setConnectOpen(true)}
                  >
                    <span className={`dot ${data && !error ? "online" : ""}`} />
                    <span
                      className="min-w-0 flex-1 truncate text-left"
                      title={
                        data && !error
                          ? `Connected to ${connection.url}${updated !== undefined ? ` · updated ${updated} s ago` : ""}`
                          : "Daemon disconnected"
                      }
                    >
                      {data && !error ? data.node : "Offline"}
                    </span>
                    {!error && updated !== undefined && (
                      <span className="shrink-0 text-xs tabular-nums text-(--tau-side-fg-2)">{updated}s</span>
                    )}
                    <ChevronRight size={14} className="text-(--tau-side-fg-2)" />
                  </Button>
                </div>
              </>
            }
          >
            <header className="card-header" data-tauri-drag-region="deep">
              <div className="card-title-row">
                <h1>{view === "factory" ? activeFactorySection.label : selected.title}</h1>
                {!local && <Badge>Remote</Badge>}
                {view === "factory" && factoryState.loaded && !factoryState.connected && <Badge>Reconnecting</Badge>}
                {pending.size > 0 && <Spinner size="sm" color="current" aria-label="Working" />}
                {/* Views portal their actions here; blocked like the workspace below. */}
                <div ref={setActions} className="header-actions" inert={!!error} />
              </div>
              <p className="card-sub">{subtitle}</p>
            </header>
            {factoryMounted && props && !error && (
              <div className="pane-full" hidden={view !== "factory"}>
                <ErrorBoundary key={`factory:${connection.url}:${connection.token ?? ""}`}>
                  <Factory
                    {...props}
                    active={view === "factory"}
                    machine={selectedFactoryMachine}
                    onMachineChange={(node) => {
                      setFactoryMachine(node);
                      setFactoryState((prev) => ({
                        ...prev,
                        open: 0,
                        needsYou: 0,
                        repos: [],
                        repoScope: "",
                        connected: false,
                        loaded: false,
                        issueTitle: null,
                      }));
                    }}
                    initialHash={factoryHash}
                    controlRef={factoryRef}
                    onStateChange={setFactoryState}
                    onOpenSkills={() => setView("skills")}
                  />
                </ErrorBoundary>
              </div>
            )}
            {(view !== "factory" || !props || !!error) && (
              <ScrollShadow className="pane">
                <div className="pane-inner">
                  {error && (
                    <Alert status="danger" className="callout" role="alert">
                      <Alert.Content>
                        <Alert.Description>{error}</Alert.Description>
                      </Alert.Content>
                      <div className="row">
                        {native && local && data && (
                          <Button
                            size="sm"
                            variant="tertiary"
                            isDisabled={busy}
                            onPress={() => void perform(() => localAction("start", connection), "Service started")}
                          >
                            Start service
                          </Button>
                        )}
                        <Button size="sm" variant="tertiary" onPress={() => setConnectOpen(true)}>
                          Connection settings
                        </Button>
                      </div>
                    </Alert>
                  )}
                  {props && view !== "factory" ? (
                    <fieldset
                      key={JSON.stringify([connection.url, connection.token])}
                      disabled={!!error}
                      inert={!!error}
                      className="workspace"
                    >
                      <div key={view} className="view-stage">
                        <ErrorBoundary key={view}>{renderView()}</ErrorBoundary>
                        {view === "settings" && (
                          <p className="version-line">
                            Agentgate{version ? ` ${version}` : ""} · The daemon keeps running when you close this app.
                          </p>
                        )}
                      </div>
                    </fieldset>
                  ) : !error ? (
                    <div aria-label="Connecting to Agentgate" role="status">
                      <div className="stats boot-stats">
                        {[0, 1, 2].map((n) => (
                          <div className="stat" key={n}>
                            <span className="skel" style={{ width: 20, height: 16 }} />
                            <span className="skel" style={{ width: 44, height: 28, marginTop: 10 }} />
                            <span className="skel" style={{ width: 96, height: 12, marginTop: 6 }} />
                          </div>
                        ))}
                      </div>
                      <div className="rows">
                        {[0, 1, 2].map((n) => (
                          <div className="item" key={n}>
                            <span className="skel skel-icon" />
                            <span className="skel-lines">
                              <span className="skel skel-title" />
                              <span className="skel skel-sub" />
                            </span>
                            <span className="skel skel-pill" />
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <div className="welcome">
                      <div className="welcome-mark">
                        <AppMark size={30} />
                      </div>
                      <h2>A home for your agent setup</h2>
                      <p>
                        Pool your subscriptions, connect your tools, and keep every machine in sync. The app is a window
                        into Agentgate; the daemon keeps things running.
                      </p>
                      <div className="welcome-features">
                        <span>
                          <Users size={14} />
                          Claude, Codex & Cursor
                        </span>
                        <span>
                          <Boxes size={14} />
                          Tools per repository
                        </span>
                        <span>
                          <Monitor size={14} />
                          Tailscale & relay sync
                        </span>
                      </div>
                      <div className="row">
                        <Button
                          size="sm"
                          isDisabled={busy || !native || !local}
                          onPress={() =>
                            void perform(
                              () => localAction("install", connection),
                              "Agentgate is running, and your Claude Code and Codex now use it. Add an account to get started.",
                            )
                          }
                        >
                          {busy ? "Starting Agentgate…" : "Set up this machine"}
                        </Button>
                        <Button size="sm" variant="tertiary" onPress={() => setConnectOpen(true)}>
                          Connect to a daemon
                        </Button>
                      </div>
                      <small>Already using the CLI? Connect to your existing daemon.</small>
                    </div>
                  )}
                </div>
              </ScrollShadow>
            )}
            <Toast.Provider placement="bottom end" />
          </AppShell>
          {connectOpen && (
            <Modal title="Connect to Agentgate" close={() => setConnectOpen(false)}>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  const c: Connection = {
                    url: trimTrailingSlash(String(f.get("url")).trim()),
                    token: String(f.get("token")).trim() || undefined,
                  };
                  void perform(async () => {
                    await status(c);
                    await saveConnection(c);
                    connect(c);
                    setConnectOpen(false);
                  }, "Connected");
                }}
              >
                <p className="muted">Connect to this machine or a node on your Tailscale network.</p>
                <Field
                  label="Daemon address"
                  name="url"
                  type="url"
                  isRequired
                  defaultValue={connection.url}
                  placeholder="http://127.0.0.1:7878"
                />
                <Field
                  label="Admin token"
                  name="token"
                  type="password"
                  autoComplete="off"
                  defaultValue={connection.token}
                  placeholder="Required for remote machines"
                />
                <p className="note">
                  On the remote machine, run <code>agentgate admin-token</code>. Your connection is saved locally.
                </p>
                <Button type="submit" size="sm" isDisabled={busy || !native}>
                  Connect
                </Button>
              </form>
            </Modal>
          )}
          {welcome && (
            <Modal
              title="Where do you use Claude?"
              close={() => {
                localStorage.setItem("onboarding", "skipped");
                setWelcome(false);
              }}
            >
              <p>Agentgate shows you the right setup. Everything stays available later.</p>
              <div className="choice-list">
                {[
                  ...(onDesktop
                    ? [
                        {
                          id: "desktop",
                          title: "The Claude Desktop app",
                          body: "Chat, Cowork or the Code tab in Claude Desktop",
                        },
                      ]
                    : []),
                  {
                    id: "terminal",
                    title: "Terminal, T3 Code or Codex",
                    body: "Claude Code or Codex sessions on this or other machines",
                  },
                  ...(onDesktop
                    ? [
                        {
                          id: "both",
                          title: "Both",
                          body: "Start with Claude Desktop; terminal setup is in Settings",
                        },
                      ]
                    : []),
                ].map((o) => (
                  <button
                    key={o.id}
                    className="choice"
                    onClick={() => {
                      localStorage.setItem("onboarding", o.id);
                      setWelcome(false);
                      if (o.id === "terminal") setHelp(true);
                      else setView("accounts");
                    }}
                  >
                    <strong>{o.title}</strong>
                    <span>{o.body}</span>
                  </button>
                ))}
              </div>
            </Modal>
          )}
          {help && (
            <Modal title="Getting started" close={() => setHelp(false)}>
              <p>
                Agentgate runs as an independent background service. Install it here or use the CLI on macOS and Linux.
              </p>
              <ol className="steps">
                <li>
                  <strong>Start your daemon</strong>
                  <p>
                    Use “Set up this machine”, or run <code>agentgate init</code> and{" "}
                    <code>agentgate service install</code>.
                  </p>
                </li>
                <li>
                  <strong>Add your accounts and tools</strong>
                  <p>
                    Sign in to Claude, Codex or Cursor in Accounts. Connect MCP servers and install skills, then assign
                    them to Projects.
                  </p>
                </li>
                <li>
                  <strong>Connect your coding tools</strong>
                  <p>
                    Setting up this machine routes your own Claude Code, Codex and Cursor through Agentgate, so T3 Code
                    needs no settings. Settings → Coding tools undoes it.
                  </p>
                </li>
                <li>
                  <strong>Using the Claude Desktop app?</strong>
                  <p>
                    Open Accounts. Pinning a Claude account moves Claude Code and Claude Desktop to it together. The
                    menu bar shares your subscriptions in Desktop's Code tab instead.
                  </p>
                </li>
                <li>
                  <strong>Share across machines</strong>
                  <p>Open Machines to pair another machine over Tailscale or the encrypted relay.</p>
                </li>
              </ol>
              <div className="note">
                <Activity size={15} /> Closing this app leaves the service, provider proxies, and MCP servers running.
              </div>
            </Modal>
          )}
        </HeaderSlot>
      </PendingContext>
    </BusyContext>
  );
}
