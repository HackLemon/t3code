/* oxlint-disable t3code/no-untranslated-copy -- fork-only feature; labels come from a local config file */
// Fork-only: each panel in `./pinnedPanels.local.json` (not committed; see `fork/README.md`)
// gets a sidebar footer icon that shows its page over the main area.
// Keep everything in this file: upstream files only render the two exports, so merges stay clean.
import { useLocation } from "@tanstack/react-router";
import { PanelsTopLeftIcon, RotateCwIcon, XIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { SidebarMenuButton, SidebarMenuItem } from "../components/ui/sidebar";

interface PinnedPanel {
  readonly id: string;
  readonly label: string;
  readonly url: string;
}

const PANEL_BUTTON_ATTRIBUTE = "data-pinned-panel-button";

const localConfigModules = import.meta.glob<{ default?: unknown }>("./pinnedPanels.local.json", {
  eager: true,
});

function readPanels(): ReadonlyArray<PinnedPanel> {
  const panels: PinnedPanel[] = [];
  for (const module of Object.values(localConfigModules)) {
    const entries = module.default;
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (typeof entry !== "object" || entry === null) continue;
      const { id, label, url } = entry as Record<string, unknown>;
      if (typeof id !== "string" || typeof label !== "string" || typeof url !== "string") continue;
      if (!/^https?:\/\//.test(url)) continue;
      if (panels.some((panel) => panel.id === id)) continue;
      panels.push({ id, label, url });
    }
  }
  return panels;
}

const PANELS = readPanels();

interface PanelState {
  readonly activeId: string | null;
  /** Panels opened at least once; they stay mounted so they keep their page state. */
  readonly openedIds: ReadonlyArray<string>;
}

let panelState: PanelState = { activeId: null, openedIds: [] };
const listeners = new Set<() => void>();

function setActivePanel(id: string | null) {
  if (panelState.activeId === id) return;
  panelState = {
    activeId: id,
    openedIds:
      id === null || panelState.openedIds.includes(id)
        ? panelState.openedIds
        : [...panelState.openedIds, id],
  };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const EMPTY_STATE: PanelState = { activeId: null, openedIds: [] };

function usePanelState() {
  return useSyncExternalStore(
    subscribe,
    () => panelState,
    () => EMPTY_STATE,
  );
}

/** Sidebar footer icons, one per configured panel. */
export function PinnedPanelSidebarItems() {
  const { activeId } = usePanelState();
  if (PANELS.length === 0) return null;
  return (
    <>
      {PANELS.map((panel) => (
        <SidebarMenuItem className="shrink-0" key={panel.id}>
          <SidebarMenuButton
            aria-label={panel.label}
            aria-pressed={activeId === panel.id}
            isActive={activeId === panel.id}
            onClick={() => setActivePanel(activeId === panel.id ? null : panel.id)}
            size="icon"
            tooltip={panel.label}
            {...{ [PANEL_BUTTON_ATTRIBUTE]: panel.id }}
          >
            <PanelsTopLeftIcon />
          </SidebarMenuButton>
        </SidebarMenuItem>
      ))}
    </>
  );
}

interface Rect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** The main content area: the largest `SidebarInset` on screen. */
function findMainArea(): HTMLElement | null {
  let best: HTMLElement | null = null;
  let bestArea = 0;
  for (const element of document.querySelectorAll<HTMLElement>('[data-slot="sidebar-inset"]')) {
    const rect = element.getBoundingClientRect();
    const area = rect.width * rect.height;
    if (area > bestArea) {
      best = element;
      bestArea = area;
    }
  }
  return best;
}

function useMainAreaRect(enabled: boolean): Rect | null {
  const [rect, setRect] = useState<Rect | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the main area's on-screen box, which moves when the sidebar is dragged or collapsed
  useLayoutEffect(() => {
    if (!enabled) return;
    const measure = () => {
      const next = findMainArea()?.getBoundingClientRect() ?? {
        left: 0,
        top: 0,
        width: window.innerWidth,
        height: window.innerHeight,
      };
      setRect((previous) =>
        previous &&
        previous.left === next.left &&
        previous.top === next.top &&
        previous.width === next.width &&
        previous.height === next.height
          ? previous
          : { left: next.left, top: next.top, width: next.width, height: next.height },
      );
    };
    measure();
    // Poll only while a panel is showing: the main area can be remounted, so no single element
    // can be observed for its whole life.
    window.addEventListener("resize", measure);
    const interval = window.setInterval(measure, 200);
    return () => {
      window.removeEventListener("resize", measure);
      window.clearInterval(interval);
    };
  }, [enabled]);
  return enabled ? rect : null;
}

/** Renders the open panel over the main area. Mount once, anywhere inside the router. */
export function PinnedPanelHost() {
  const { activeId, openedIds } = usePanelState();
  const pathname = useLocation({ select: (location) => location.pathname });
  const [reloadCounts, setReloadCounts] = useState<Readonly<Record<string, number>>>({});
  const rect = useMainAreaRect(activeId !== null);

  // Navigating anywhere (a thread, settings, a keyboard shortcut) leaves the panel.
  const lastPathname = useRef(pathname);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the panel store when the router location changes
  useEffect(() => {
    if (lastPathname.current === pathname) return;
    lastPathname.current = pathname;
    setActivePanel(null);
  }, [pathname]);

  // Picking the thread that is already open does not navigate, so also close on any other
  // sidebar click.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- document click listener that only exists while a panel is open
  useEffect(() => {
    if (activeId === null) return;
    const onClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest('[data-slot="sidebar"]')) return;
      if (target.closest(`[${PANEL_BUTTON_ATTRIBUTE}]`)) return;
      setActivePanel(null);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [activeId]);

  if (PANELS.length === 0 || openedIds.length === 0) return null;

  const visible = activeId !== null && rect !== null;
  const activePanel = PANELS.find((panel) => panel.id === activeId) ?? null;
  // With the sidebar collapsed the macOS window buttons sit over the panel's top-left corner.
  const clearsWindowButtons = window.desktopBridge !== undefined && (rect?.left ?? 0) < 80;

  return createPortal(
    <div
      className="fixed z-40 flex flex-col bg-background text-foreground"
      style={{
        left: rect?.left ?? 0,
        top: rect?.top ?? 0,
        width: rect?.width ?? 0,
        height: rect?.height ?? 0,
        visibility: visible ? "visible" : "hidden",
        pointerEvents: visible ? "auto" : "none",
      }}
    >
      <div
        className={`drag-region flex h-9 shrink-0 items-center gap-1 border-b border-border px-3 text-sm ${
          clearsWindowButtons ? "pl-20" : ""
        }`}
      >
        {/* Buttons sit by the label: the app's own workspace controls float over the top right. */}
        <span className="min-w-0 truncate font-medium">{activePanel?.label}</span>
        <button
          aria-label="Reload"
          className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => {
            if (!activePanel) return;
            setReloadCounts((counts) => ({
              ...counts,
              [activePanel.id]: (counts[activePanel.id] ?? 0) + 1,
            }));
          }}
          type="button"
        >
          <RotateCwIcon className="size-4" />
        </button>
        <button
          aria-label="Close"
          className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => setActivePanel(null)}
          type="button"
        >
          <XIcon className="size-4" />
        </button>
      </div>
      <div className="relative min-h-0 flex-1">
        {PANELS.filter((panel) => openedIds.includes(panel.id)).map((panel) => (
          <iframe
            className="absolute inset-0 size-full border-0 bg-background"
            key={`${panel.id}:${reloadCounts[panel.id] ?? 0}`}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads allow-modals"
            src={panel.url}
            style={{ display: panel.id === activeId ? "block" : "none" }}
            title={panel.label}
          />
        ))}
      </div>
    </div>,
    document.body,
  );
}
