import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_useServers,
  type ExperimentalServers,
} from "@get-bb/plugin-sdk/app";
import { optionLabel } from "./labels";
import { observeTitleBar, type Place } from "./title-bar";
import { strings } from "./strings";

// FilePreview's Preview / Raw group and its small ghost Button.
const groupClass = "inline-flex items-center gap-0.5 rounded-md border border-border p-0.5";
const segmentClass =
  "inline-flex cursor-pointer items-center justify-center whitespace-nowrap rounded-sm h-5 px-2 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:duration-0 hover:bg-state-hover hover:text-foreground aria-pressed:bg-state-active aria-pressed:text-foreground aria-pressed:hover:bg-state-active focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
const rowClass =
  "flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 text-sm text-foreground transition-colors duration-150 hover:duration-0 hover:bg-state-hover aria-pressed:bg-state-active focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

// The tapped server lights up at once; the app reloads onto it, so no
// connecting text is shown. A switch that never happens is undone silently.
function useSwitch({ servers, switchTo }: ExperimentalServers) {
  const [pending, setPending] = useState<string | null>(null);
  useEffect(() => {
    if (pending === null) return;
    const timer = window.setTimeout(() => setPending(null), 15000);
    return () => window.clearTimeout(timer);
  }, [pending]);
  const current = servers.find((item) => item.active)?.id;
  function select(id: string) {
    if (pending !== null || id === current) return;
    setPending(id);
    try {
      switchTo(id);
    } catch {
      setPending(null);
    }
  }
  return { selected: pending ?? current, select };
}

function Segments(choices: ExperimentalServers) {
  const { selected, select } = useSwitch(choices);
  return (
    <div role="group" aria-label={strings.label} className={groupClass}>
      {choices.servers.map((item) => (
        <button
          type="button"
          key={item.id}
          aria-pressed={item.id === selected}
          title={item.name}
          className={segmentClass}
          onClick={() => select(item.id)}
        >
          {optionLabel(choices.servers, item)}
        </button>
      ))}
    </div>
  );
}

function TitleBarSwitcher() {
  const choices = experimental_useServers();
  const box = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<Place | null>(null);
  const shown = choices !== null && choices.servers.length >= 2;
  useEffect(() => {
    if (!shown || !box.current) return;
    return observeTitleBar(box.current, (next) => {
      setPlace((old) => (old?.left === next?.left && old?.top === next?.top ? old : next));
    });
  }, [shown]);
  if (!shown) return null;
  return (
    <div
      ref={box}
      inert={place === null}
      style={
        {
          position: "fixed",
          width: "max-content",
          left: place?.left ?? 0,
          top: place?.top ?? 0,
          transform: "translateY(-50%)",
          zIndex: 40,
          visibility: place === null ? "hidden" : undefined,
          WebkitAppRegion: "no-drag",
        } as CSSProperties
      }
    >
      <Segments key={choices.servers.find((item) => item.active)?.id} {...choices} />
    </div>
  );
}

function ServerRows(choices: ExperimentalServers) {
  const { selected, select } = useSwitch(choices);
  return (
    <div role="group" aria-label={strings.label} className="flex flex-col gap-0.5 p-1">
      {choices.servers.map((item) => (
        <button
          type="button"
          key={item.id}
          aria-pressed={item.id === selected}
          title={item.name}
          className={rowClass}
          onClick={() => select(item.id)}
        >
          <span className="truncate">{optionLabel(choices.servers, item)}</span>
          {item.id === selected && <Icon name="Check" aria-hidden className="size-4 shrink-0" />}
        </button>
      ))}
    </div>
  );
}

function FooterServerList() {
  const choices = experimental_useServers();
  if (choices === null || choices.servers.length < 2) {
    return <p className="px-2 py-1.5 text-xs text-muted-foreground">{strings.unavailable}</p>;
  }
  return <ServerRows key={choices.servers.find((item) => item.active)?.id} {...choices} />;
}

// The 1ma phone app injects its bridge before the page loads; a plain browser
// tab has neither it nor the desktop API and cannot switch servers.
function insidePhoneApp(): boolean {
  const root = (window as { bb?: { native?: unknown } }).bb;
  return typeof root?.native === "object" && root.native !== null;
}

export default definePluginApp((app) => {
  if ("bbDesktop" in window) {
    app.slots.experimental_appOverlay({ id: "server-switcher", component: TitleBarSwitcher });
    return;
  }
  if (!insidePhoneApp()) return;
  app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: "servers",
    label: strings.footer,
    icon: "ComputerCloud",
    component: FooterServerList,
  });
});
