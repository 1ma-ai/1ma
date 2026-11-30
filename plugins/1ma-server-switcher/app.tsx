import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
  definePluginApp,
  experimental_useServers,
  type ExperimentalServers,
} from "@get-bb/plugin-sdk/app";
import { optionLabel } from "./labels";
import { strings } from "./strings";

// FilePreview's Preview / Raw group and its small ghost Button.
const groupClass = "inline-flex items-center gap-0.5 rounded-md border border-border p-0.5";
const buttonClass =
  "inline-flex cursor-pointer items-center justify-center whitespace-nowrap rounded-sm h-5 px-2 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:duration-0 hover:bg-state-hover hover:text-foreground aria-pressed:bg-state-active aria-pressed:text-foreground aria-pressed:hover:bg-state-active focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 max-md:pointer-coarse:h-9 max-md:pointer-coarse:text-sm";

function Choices({ servers, switchTo }: ExperimentalServers) {
  const frame = useRef<HTMLDivElement>(null);
  const group = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const current = servers.find((item) => item.active);
  useLayoutEffect(() => {
    const container = frame.current;
    const row = group.current;
    if (!container || !row || servers.length < 3) return;
    const measure = () =>
      setOverflow(row.getBoundingClientRect().width > container.getBoundingClientRect().width);
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    observer.observe(row);
    measure();
    return () => observer.disconnect();
  }, [servers.length]);
  useEffect(() => {
    if (pending === null) return;
    const timer = window.setTimeout(() => {
      setPending(null);
      setFailed(true);
    }, 15000);
    return () => window.clearTimeout(timer);
  }, [pending]);

  function select(id: string) {
    if (pending !== null || id === current?.id) return;
    setFailed(false);
    setPending(id);
    try {
      switchTo(id);
    } catch {
      setPending(null);
      setFailed(true);
    }
  }

  const dropdown = servers.length > 2 && overflow;
  return (
    <div>
      <div
        ref={frame}
        className="relative min-w-0 overflow-hidden"
        title={failed ? strings.switchFailed : strings.hint}
        aria-busy={pending !== null}
      >
        <div
          ref={group}
          role="group"
          aria-label={strings.label}
          inert={dropdown}
          style={{
            width: "max-content",
            maxWidth: servers.length === 2 ? "100%" : undefined,
            visibility: dropdown ? "hidden" : undefined,
          }}
          className={groupClass}
        >
          {servers.map((item) => (
            <button
              type="button"
              key={item.id}
              aria-pressed={item.active}
              title={item.name}
              className={buttonClass + " min-w-0"}
              disabled={pending !== null}
              onClick={() => select(item.id)}
            >
              <span className="truncate">{optionLabel(servers, item)}</span>
            </button>
          ))}
        </div>
        {dropdown && (
          <select
            aria-label={strings.label}
            className="absolute inset-0 max-w-full cursor-pointer rounded-md bg-transparent px-2 text-xs font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            disabled={pending !== null}
            value={current?.id ?? ""}
            onChange={(event) => select(event.currentTarget.value)}
          >
            {!current && (
              <option value="" disabled>
                {strings.label}
              </option>
            )}
            {servers.map((item) => (
              <option key={item.id} value={item.id}>
                {optionLabel(servers, item)}
              </option>
            ))}
          </select>
        )}
      </div>
      <span
        role="status"
        className={failed ? "text-xs text-destructive" : "text-xs text-muted-foreground"}
      >
        {pending !== null ? strings.connecting : failed ? strings.switchFailed : ""}
      </span>
    </div>
  );
}

function findAnchor() {
  return isDesktop()
    ? (document.querySelector<HTMLElement>('[data-sidebar="trigger"]')?.parentElement ?? null)
    : document.querySelector<HTMLElement>('[data-sidebar="footer"]');
}

function isDesktop() {
  return "bbDesktop" in window && Boolean(window.bbDesktop);
}

function watchAnchor(notify: () => void) {
  let anchor = findAnchor();
  const observer = new MutationObserver(() => {
    if (anchor?.isConnected) return;
    const next = findAnchor();
    if (next !== anchor) {
      anchor = next;
      notify();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return () => observer.disconnect();
}

function PlacedSwitcher({ choices }: { choices: ExperimentalServers }) {
  const desktop = isDesktop();
  const anchor = useSyncExternalStore(watchAnchor, findAnchor);
  if (!anchor) return null;
  return createPortal(
    <div
      data-bb-plugin="1ma-server-switcher"
      data-bb-plugin-root=""
      className={desktop ? "ml-2 min-w-0" : "min-w-0"}
      style={
        desktop
          ? ({
              maxWidth: "min(40vw, var(--sidebar-width, 16rem))",
              WebkitAppRegion: "no-drag",
            } as React.CSSProperties)
          : undefined
      }
    >
      <Choices key={choices.servers.find((item) => item.active)?.id} {...choices} />
    </div>,
    anchor,
  );
}

function ServerSwitcher() {
  const choices = experimental_useServers();
  return choices && choices.servers.length >= 2 ? <PlacedSwitcher choices={choices} /> : null;
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "server-switcher", component: ServerSwitcher });
});
