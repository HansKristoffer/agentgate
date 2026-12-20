import { createPortal } from "react-dom";
import { isTruthy } from "hanzio";
import { ChevronRight, Copy, Ellipsis, Monitor, type LucideIcon } from "lucide-react";
import { messageOf } from "@hanskristoffer/taurio/runtime";
import {
  createContext,
  useContext,
  useEffect,
  useOptimistic,
  useRef,
  useState,
  useTransition,
  type ComponentProps,
  type ReactNode,
} from "react";
import { definitionSize, LARGE_TOOL_DEFINITION, type Provider } from "@agentgate/protocol";
import {
  Button,
  Spinner,
  buttonVariants,
  Card,
  Checkbox,
  Dropdown,
  Chip,
  Description,
  EmptyState,
  FieldError,
  Input,
  Label,
  ListBox,
  Modal as HeroModal,
  NumberField,
  ProgressBar,
  Select,
  Switch,
  Tabs,
  TextArea,
  TextField,
  toast,
} from "@heroui/react";

/** True while an action runs; blocks the controls of an open dialog, which is what started it. */
export const BusyContext = createContext(false);
/** The actions under way, by the key `perform` got. */
export const PendingContext = createContext<ReadonlySet<string>>(new Set());
export const usePending = () => useContext(PendingContext);
/** Whether the component is still mounted, for an action that may finish after its dialog closed. */
export function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return () => mounted.current;
}
/** A button for an action that can take a while: a spinner while `perform` runs it under `pendingKey`. */
export function ActionButton({
  pendingKey,
  children,
  ...props
}: ComponentProps<typeof Button> & { pendingKey: string; children: ReactNode }) {
  const pending = usePending().has(pendingKey);
  return (
    <Button {...props} isPending={pending}>
      {pending && <Spinner size="sm" color="current" />}
      {children}
    </Button>
  );
}

/** Where a view's page actions go: the card header, beside the title. */
export const HeaderSlot = createContext<HTMLElement | null>(null);
export function HeaderActions({ children }: { children: ReactNode }) {
  const slot = useContext(HeaderSlot);
  return slot && createPortal(children, slot);
}

/** A group of rows, in the manner of System Settings. Untitled when it is the whole page. */
export function Panel({
  title,
  detail,
  action,
  foot,
  children,
}: {
  title?: string;
  detail?: string;
  action?: ReactNode;
  foot?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="section">
      {(title || detail || action) && (
        <div className="section-head">
          <div>
            {title && <h2>{title}</h2>}
            {detail && <p>{detail}</p>}
          </div>
          {action}
        </div>
      )}
      <Card className="rows">{children}</Card>
      {foot && <p className="group-foot">{foot}</p>}
    </section>
  );
}
/** Agentgate's architectural gate mark from the app icon, rendered flat with its accent threshold dot. */
export function AppMark({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 1024 1024" fill="none" aria-hidden="true">
      <g stroke="currentColor" strokeWidth="64" strokeLinecap="round" strokeLinejoin="round">
        <path d="M340 725V438a172 172 0 0 1 344 0v287" />
        <path d="M242 572h176m188 0h176" />
        <path d="m369 524 49 48-49 48m286-96-49 48 49 48" />
      </g>
      <circle cx="512" cy="725" r="36" fill="var(--accent)" />
    </svg>
  );
}

/** Crisp geometric marks for each provider, avoiding platform unicode/emoji substitution. */
export function ProviderIcon({ provider }: { provider: Provider }) {
  return (
    <div className={`provider-icon ${provider}`} aria-hidden="true">
      {provider === "claude" ? (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <g stroke="currentColor" strokeWidth="1.65" strokeLinecap="round">
            <path d="M8 2.25v11.5M2.25 8h11.5M3.93 3.93l8.14 8.14M12.07 3.93l-8.14 8.14" />
          </g>
        </svg>
      ) : provider === "codex" ? (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <circle cx="8" cy="8" r="5.4" stroke="currentColor" strokeWidth="1.6" />
          <circle cx="8" cy="8" r="2.1" fill="currentColor" />
        </svg>
      ) : (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <path
            d="M8 2.25 13.75 8 8 13.75 2.25 8 8 2.25Z"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          <path d="M8 5.4 10.6 8 8 10.6 5.4 8 8 5.4Z" fill="currentColor" />
        </svg>
      )}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <EmptyState className="empty">{children}</EmptyState>;
}
export type BadgeTone = "default" | "success" | "warning" | "danger" | "accent";
export function Badge({ children, good = false, tone }: { children: ReactNode; good?: boolean; tone?: BadgeTone }) {
  return (
    <Chip size="sm" variant="soft" color={tone ?? (good ? "success" : "default")} className="ag-badge">
      {children}
    </Chip>
  );
}
/** An account's problem (`accountProblem`): a failed refresh is the one that needs fixing now. */
export function ProblemBadge({ problem }: { problem: string }) {
  const tone = problem === "Refresh failed" ? "danger" : problem === "Disabled" ? "default" : "warning";
  return <Badge tone={tone}>{problem}</Badge>;
}
/** Tags under one icon, like a project's servers or a skill's projects. */
export function Tags({ icon: Icon, title, tags }: { icon: LucideIcon; title: string; tags: string[] }) {
  return (
    <span title={title}>
      <Icon size={13} aria-label={title} />
      {tags.map((tag, n) => (
        <Badge key={n}>{tag}</Badge>
      ))}
    </span>
  );
}
/** A tool's name, flagged when its definition alone is large. */
export function ToolName({ tool }: { tool: { name: string; chars?: number } }) {
  return (
    <>
      <code>{tool.name}</code>
      {(tool.chars ?? 0) > LARGE_TOOL_DEFINITION && (
        <Badge tone="warning">{definitionSize(tool.chars!)} definition</Badge>
      )}
    </>
  );
}
/** Copies `text` and says `done`. Icon only, named by `label`, unless it has children; `subtle` shows only on the
 * hover of an enclosing `group`. */
export function CopyButton({
  text,
  done,
  label,
  subtle = false,
  children,
}: {
  text: string;
  done: string;
  label?: string;
  subtle?: boolean;
  children?: ReactNode;
}) {
  return (
    <Button
      isIconOnly={!children}
      size="sm"
      variant={children ? "tertiary" : "ghost"}
      aria-label={label}
      className={
        subtle
          ? "-ml-1.5 size-5 min-w-0 rounded-md text-(--muted) opacity-0 group-hover:opacity-100 hover:text-(--foreground) focus-visible:opacity-100"
          : undefined
      }
      onPress={() =>
        void navigator.clipboard.writeText(text).then(
          () => toast(done),
          (e) => toast.danger(messageOf(e), { timeout: 0 }),
        )
      }
    >
      <Copy size={subtle ? 12 : 15} />
      {children}
    </Button>
  );
}

/** A search box over a list longer than a screen: `shown` is what matches it. */
export function useSearch<T>(items: readonly T[], text: (item: T) => string) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const shown = needle ? items.filter((item) => text(item).toLowerCase().includes(needle)) : items;
  return { query, setQuery, shown, nothing: !!needle && !shown.length };
}
export function SearchField({
  search,
  label,
  placeholder,
  className = "field",
}: {
  search: { query: string; setQuery: (query: string) => void };
  label: string;
  placeholder: string;
  className?: string;
}) {
  return (
    <TextField aria-label={label} value={search.query} onChange={search.setQuery} className={className}>
      <Input
        type="search"
        placeholder={placeholder}
        onKeyDown={(e) => {
          // Filtering a list inside a form should never submit the surrounding edit.
          if (e.key === "Enter") e.preventDefault();
        }}
      />
    </TextField>
  );
}
export function NoMatches({ search }: { search: { query: string; nothing: boolean } }) {
  return search.nothing && <Empty>Nothing matches "{search.query}".</Empty>;
}
/** A row's action that is under way, e.g. "Syncing". */
export function Working({ children }: { children: ReactNode }) {
  return (
    <Badge tone="accent">
      <Spinner size="sm" color="current" />
      {children}
    </Badge>
  );
}
export function Quota({ value }: { value: number }) {
  const color = value >= 100 ? "danger" : value >= 85 ? "warning" : "accent";
  return (
    <ProgressBar aria-label="Quota used" size="sm" color={color} value={Math.min(100, Math.max(0, value))}>
      <ProgressBar.Track>
        <ProgressBar.Fill />
      </ProgressBar.Track>
    </ProgressBar>
  );
}
export function Modal({
  title,
  children,
  close,
  size,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  size?: ComponentProps<typeof HeroModal.Container>["size"];
}) {
  const busy = useContext(BusyContext);
  return (
    <HeroModal.Backdrop isOpen onOpenChange={(open) => !open && close()}>
      <HeroModal.Container size={size}>
        <HeroModal.Dialog className="dialog">
          <HeroModal.CloseTrigger aria-label="Close dialog" />
          <HeroModal.Header>
            <HeroModal.Heading>{title}</HeroModal.Heading>
          </HeroModal.Header>
          <HeroModal.Body>
            <fieldset className="workspace" disabled={busy} inert={busy}>
              {children}
            </fieldset>
          </HeroModal.Body>
        </HeroModal.Dialog>
      </HeroModal.Container>
    </HeroModal.Backdrop>
  );
}
/** A dialog around one form: `submit` gets its fields, from a button named `button`. */
export function FormModal({
  title,
  close,
  size,
  submit,
  button = "Save",
  children,
}: {
  title: string;
  close: () => void;
  size?: ComponentProps<typeof HeroModal.Container>["size"];
  submit: (form: FormData) => void;
  button?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Modal title={title} close={close} size={size}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit(new FormData(e.currentTarget));
        }}
      >
        {children}
        <Button type="submit" size="sm">
          {button}
        </Button>
      </form>
    </Modal>
  );
}
/** The header's choice between paired machines, this one marked. */
export function MachineSelect({
  label,
  value,
  onChange,
  machines,
  self,
}: {
  label: string;
  value: string;
  onChange: (machine: string) => void;
  machines: string[];
  self: string;
}) {
  return (
    <label className="factory-select-wrap" aria-label={label}>
      <Monitor size={14} className="muted" />
      <select className="factory-select" value={value} onChange={(e) => onChange(e.target.value)}>
        {machines.map((m) => (
          <option key={m} value={m}>
            {m}
            {m === self ? " (this machine)" : ""}
          </option>
        ))}
      </select>
    </label>
  );
}
const Labelled = ({ label, description }: { label: ReactNode; description?: ReactNode }) => (
  <span className="labelled">
    <Label>{label}</Label>
    {description && <Description>{description}</Description>}
  </span>
);
/** A labelled text input; it submits under `name`, like the native input it replaces. */
export function Field({
  label,
  description,
  placeholder,
  multiline = false,
  className = "field",
  ...props
}: ComponentProps<typeof TextField> & {
  label: ReactNode;
  description?: ReactNode;
  placeholder?: string;
  multiline?: boolean;
}) {
  return (
    <TextField className={className} {...props}>
      <Labelled label={label} description={description} />
      {multiline ? <TextArea placeholder={placeholder} /> : <Input placeholder={placeholder} />}
      <FieldError />
    </TextField>
  );
}
/** A labelled number input; the raw number submits under `name`. */
export function NumberInput({
  label,
  description,
  className = "field",
  ...props
}: ComponentProps<typeof NumberField> & {
  label: ReactNode;
  description?: ReactNode;
}) {
  return (
    <NumberField className={className} {...props}>
      <Labelled label={label} description={description} />
      <NumberField.Group>
        <NumberField.DecrementButton />
        <NumberField.Input />
        <NumberField.IncrementButton />
      </NumberField.Group>
      <FieldError />
    </NumberField>
  );
}
/** A labelled select over fixed options; it submits the chosen id under `name`. */
export function Choice({
  label,
  description,
  options,
  className = "field",
  ...props
}: ComponentProps<typeof Select> & {
  label: ReactNode;
  description?: ReactNode;
  options: { id: string; label: string }[];
}) {
  return (
    <Select className={className} {...props}>
      <Labelled label={label} description={description} />
      <Select.Trigger>
        <Select.Value />
        <Select.Indicator />
      </Select.Trigger>
      <Select.Popover>
        <ListBox>
          {options.map((o) => (
            <ListBox.Item key={o.id} id={o.id} textValue={o.label}>
              {o.label}
              <ListBox.ItemIndicator />
            </ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}
/** A segmented choice between a few views of one thing; falsy options are skipped. */
export function Segmented<K extends string>({
  label,
  value,
  onChange,
  options,
  className = "segmented",
}: {
  label: string;
  value: K;
  onChange: (id: K) => void;
  options: readonly ({ id: K; label: ReactNode } | false | undefined)[];
  className?: string;
}) {
  return (
    <Tabs className={className} selectedKey={value} onSelectionChange={(key) => onChange(String(key) as K)}>
      <Tabs.ListContainer>
        <Tabs.List aria-label={label}>
          {options.filter(isTruthy).map((o) => (
            <Tabs.Tab key={o.id} id={o.id}>
              {o.label}
              <Tabs.Indicator />
            </Tabs.Tab>
          ))}
        </Tabs.List>
      </Tabs.ListContainer>
    </Tabs>
  );
}
/** A switch that moves when clicked. When `onChange` returns a promise (a `perform`), it shows the new value while the
 * change is saved, and whatever the daemon reports afterwards. */
function LiveSwitch({
  isSelected,
  onChange,
  ...props
}: Omit<ComponentProps<typeof Switch>, "onChange"> & {
  onChange?: (on: boolean) => unknown;
}) {
  const [shown, show] = useOptimistic(!!isSelected);
  const [, start] = useTransition();
  return (
    <Switch
      {...props}
      isSelected={shown}
      onChange={(on) =>
        start(async () => {
          show(on);
          await onChange?.(on);
        })
      }
    />
  );
}
/** A labelled switch, label first as in System Settings. */
export function Toggle({
  label,
  description,
  className = "item",
  ...props
}: ComponentProps<typeof LiveSwitch> & {
  label: ReactNode;
  description?: ReactNode;
}) {
  return (
    <LiveSwitch className={className} {...props}>
      <Switch.Content className="toggle">
        <Labelled label={label} description={description} />
        <Switch.Control>
          <Switch.Thumb />
        </Switch.Control>
      </Switch.Content>
    </LiveSwitch>
  );
}
/** A checkbox that submits `name=value` (default `on`), like the native one it replaces. Without children, give it an aria-label. */
export function Check({
  children,
  value = "on",
  ...props
}: ComponentProps<typeof Checkbox> & { children?: ReactNode }) {
  return (
    <Checkbox value={value} {...props}>
      <Checkbox.Content className="check">
        <Checkbox.Control>
          <Checkbox.Indicator />
        </Checkbox.Control>
        {children}
      </Checkbox.Content>
    </Checkbox>
  );
}

/** A clean collapsible disclosure for secondary or advanced controls, keeping default views uncluttered. */
export function Disclosure({
  summary,
  detail,
  defaultOpen = false,
  children,
}: {
  summary: ReactNode;
  detail?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <details className="disclosure" open={open}>
      <summary
        className="disclosure-summary"
        onClick={(e) => {
          e.preventDefault();
          setOpen((v) => !v);
        }}
      >
        <ChevronRight size={14} className="disclosure-chevron" />
        <span className="grow">
          <strong>{summary}</strong>
          {detail && <small>{detail}</small>}
        </span>
      </summary>
      <div className="disclosure-body">{children}</div>
    </details>
  );
}

type MenuAction = { label: string; onAction: () => void; danger?: boolean };
/** A row's secondary actions behind "⋯"; falsy entries are skipped. */
export function RowMenu({ label, items }: { label: string; items: (MenuAction | false | undefined)[] }) {
  const list = items.filter(isTruthy);
  if (!list.length) return null;
  return (
    <Dropdown>
      {/* The trigger's own display: inline-block would undo the button's centering. */}
      <Dropdown.Trigger
        aria-label={label}
        className={`${buttonVariants({ variant: "ghost", size: "sm", isIconOnly: true })} inline-flex!`}
      >
        <Ellipsis size={16} />
      </Dropdown.Trigger>
      <Dropdown.Popover placement="bottom end">
        <Dropdown.Menu onAction={(key) => list[Number(key)]?.onAction()}>
          {list.map((i, n) => (
            <Dropdown.Item key={n} id={String(n)} textValue={i.label} variant={i.danger ? "danger" : "default"}>
              {i.label}
            </Dropdown.Item>
          ))}
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}
