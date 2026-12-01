import { createPortal } from "react-dom";
import { isTruthy } from "hanzio";
import { ChevronRight, Ellipsis } from "lucide-react";
import {
  createContext,
  useContext,
  useOptimistic,
  useState,
  useTransition,
  type ComponentProps,
  type ReactNode,
} from "react";
import type { Provider } from "@agentgate/protocol";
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
  Header,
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
} from "@heroui/react";

/** True while an action runs; blocks the controls of an open dialog, which is what started it. */
export const BusyContext = createContext(false);
/** The actions under way, by the key `perform` got. */
export const PendingContext = createContext<ReadonlySet<string>>(new Set());
export const usePending = () => useContext(PendingContext);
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
  /** Options with a `group` are listed under that heading, after the ungrouped ones. */
  options: { id: string; label: string; group?: string }[];
}) {
  const item = (o: { id: string; label: string }) => (
    <ListBox.Item key={o.id} id={o.id} textValue={o.label}>
      {o.label}
      <ListBox.ItemIndicator />
    </ListBox.Item>
  );
  const groups = [...new Set(options.map((o) => o.group).filter(isTruthy))];
  return (
    <Select className={className} {...props}>
      <Labelled label={label} description={description} />
      <Select.Trigger>
        <Select.Value />
        <Select.Indicator />
      </Select.Trigger>
      <Select.Popover>
        <ListBox>
          {options.filter((o) => !o.group).map(item)}
          {groups.map((group) => (
            <ListBox.Section key={group}>
              <Header>{group}</Header>
              {options.filter((o) => o.group === group).map(item)}
            </ListBox.Section>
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
  badge,
  defaultOpen = false,
  className = "",
  children,
}: {
  summary: ReactNode;
  detail?: ReactNode;
  badge?: ReactNode;
  defaultOpen?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <details className={className ? `disclosure ${className}` : "disclosure"} open={open}>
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
        {badge}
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
