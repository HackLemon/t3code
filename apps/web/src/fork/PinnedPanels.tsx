/* oxlint-disable t3code/no-untranslated-copy -- fork-only feature; panel labels are the user's own */
// Fork-only: pinned web panels, rows at the top of the sidebar that show a web page over the main
// area. `fork/README.md` says where panels come from.
// Keep everything in this file: upstream files only render the two exports, so merges stay clean.
import { useLocation } from "@tanstack/react-router";
import { RotateCwIcon, XIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../components/ui/sidebar";
import { SidebarSectionLabel, useSectionCollapsed } from "./SidebarSections";

interface PinnedPanel {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  /** Address of an image shown beside the label. */
  readonly icon: string | null;
}

const PANEL_BUTTON_ATTRIBUTE = "data-pinned-panel-button";
// The desktop app only attaches webviews whose partition has its preview browser's prefix.
const WEBVIEW_PARTITION = "persist:t3code-preview-pinned-panels";
const SOURCE_REFRESH_MS = 30_000;

function parsePanels(entries: unknown): PinnedPanel[] {
  const panels: PinnedPanel[] = [];
  if (!Array.isArray(entries)) return panels;
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const { id, label, url, icon } = entry as Record<string, unknown>;
    if (typeof id !== "string" || typeof label !== "string" || typeof url !== "string") continue;
    if (!/^https?:\/\//.test(url)) continue;
    panels.push({
      id,
      label,
      url,
      icon: typeof icon === "string" && /^https?:\/\//.test(icon) ? icon : null,
    });
  }
  return panels;
}

const localConfigModules = import.meta.glob<{ default?: unknown }>("./pinnedPanels.local.json", {
  eager: true,
});
const localConfigEntries = Object.values(localConfigModules).flatMap((module) =>
  Array.isArray(module.default) ? (module.default as unknown[]) : [],
);
const BUILT_IN_PANELS = parsePanels(localConfigEntries);
/** Addresses that answer with a list of panels, such as `fork/panel-bridge`. */
const PANEL_SOURCES = localConfigEntries.flatMap((entry) => {
  const source =
    typeof entry === "object" && entry !== null ? (entry as { source?: unknown }).source : null;
  return typeof source === "string" && /^https?:\/\//.test(source) ? [source] : [];
});

/** Earlier panels win, by ID and by name: a source must not double a panel already listed. */
function withoutDuplicates(panels: ReadonlyArray<PinnedPanel>): ReadonlyArray<PinnedPanel> {
  const ids = new Set<string>();
  const labels = new Set<string>();
  return panels.filter((panel) => {
    if (ids.has(panel.id) || labels.has(panel.label)) return false;
    ids.add(panel.id);
    labels.add(panel.label);
    return true;
  });
}

interface PanelState {
  readonly panels: ReadonlyArray<PinnedPanel>;
  readonly activeId: string | null;
  /** Panels opened at least once; they stay mounted so they keep their page state. */
  readonly openedIds: ReadonlyArray<string>;
}

let sourcePanels: ReadonlyArray<PinnedPanel> = [];
let panelState: PanelState = { panels: BUILT_IN_PANELS, activeId: null, openedIds: [] };
const SERVER_STATE: PanelState = { panels: [], activeId: null, openedIds: [] };
const listeners = new Set<() => void>();

function setPanelState(next: PanelState) {
  panelState = next;
  for (const listener of listeners) listener();
}

function setActivePanel(id: string | null) {
  if (panelState.activeId === id) return;
  setPanelState({
    ...panelState,
    activeId: id,
    openedIds:
      id === null || panelState.openedIds.includes(id)
        ? panelState.openedIds
        : [...panelState.openedIds, id],
  });
}

async function refreshSourcePanels() {
  const lists = await Promise.all(
    PANEL_SOURCES.map(async (source) => {
      try {
        const response = await fetch(source);
        return response.ok ? parsePanels(await response.json()) : null;
      } catch {
        return null;
      }
    }),
  );
  // A source that did not answer keeps the panels it gave last time.
  if (lists.some((list) => list === null)) return;
  const next = lists.flatMap((list) => list ?? []);
  const same =
    next.length === sourcePanels.length &&
    next.every((panel, index) => {
      const previous = sourcePanels[index];
      return (
        previous?.id === panel.id &&
        previous.label === panel.label &&
        previous.url === panel.url &&
        previous.icon === panel.icon
      );
    });
  if (same) return;
  sourcePanels = next;
  const panels = withoutDuplicates([...BUILT_IN_PANELS, ...sourcePanels]);
  const stillThere = (id: string) => panels.some((panel) => panel.id === id);
  // A panel that is no longer listed closes.
  setPanelState({
    panels,
    activeId:
      panelState.activeId !== null && stillThere(panelState.activeId) ? panelState.activeId : null,
    openedIds: panelState.openedIds.filter(stillThere),
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function usePanelState() {
  return useSyncExternalStore(
    subscribe,
    () => panelState,
    () => SERVER_STATE,
  );
}

const FALLBACK_ICON_HUES = [210, 150, 30, 275, 0, 180, 330, 95];

/** A panel's own image, or else its first letter on a color taken from its name. */
function PanelIcon({ panel }: { readonly panel: PinnedPanel }) {
  const [failedIcon, setFailedIcon] = useState<string | null>(null);
  if (panel.icon !== null && failedIcon !== panel.icon) {
    return (
      <img
        alt=""
        className="size-4 shrink-0 rounded-sm object-contain"
        onError={() => setFailedIcon(panel.icon)}
        src={panel.icon}
      />
    );
  }
  let sum = 0;
  for (const character of panel.label) sum += character.codePointAt(0) ?? 0;
  const hue = FALLBACK_ICON_HUES[sum % FALLBACK_ICON_HUES.length];
  return (
    <span
      aria-hidden
      className="flex size-4 shrink-0 items-center justify-center rounded-sm text-3xs leading-none font-semibold text-white"
      style={{ backgroundColor: `hsl(${hue} 55% 45%)` }}
    >
      {[...panel.label.trim()][0]?.toUpperCase() ?? "?"}
    </span>
  );
}

/** Sidebar rows, one per panel. Render above the thread list. */
export function PinnedPanelSidebarItems() {
  const { panels, activeId } = usePanelState();
  const [collapsed, toggleCollapsed] = useSectionCollapsed("panels");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the panel sources so added panels appear and removed ones go
  useEffect(() => {
    if (PANEL_SOURCES.length === 0) return;
    void refreshSourcePanels();
    const interval = window.setInterval(() => void refreshSourcePanels(), SOURCE_REFRESH_MS);
    const onFocus = () => void refreshSourcePanels();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, []);
  if (panels.length === 0) return null;
  return (
    <div className="shrink-0 pt-2" data-pinned-panels="">
      <SidebarSectionLabel label="面板" collapsed={collapsed} onToggle={toggleCollapsed} />
      <SidebarMenu className={collapsed ? "hidden" : undefined}>
        {panels.map((panel) => (
          <SidebarMenuItem key={panel.id}>
            <SidebarMenuButton
              aria-pressed={activeId === panel.id}
              isActive={activeId === panel.id}
              onClick={() => setActivePanel(activeId === panel.id ? null : panel.id)}
              {...{ [PANEL_BUTTON_ATTRIBUTE]: panel.id }}
            >
              <PanelIcon panel={panel} />
              <span>{panel.label}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ))}
      </SidebarMenu>
    </div>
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

/**
 * A page inside the panel. Pages on this computer load in a frame. Anything else loads in the
 * desktop app's webview when there is one, because many sites refuse to be framed.
 */
function PanelPage({ panel, shown }: { readonly panel: PinnedPanel; readonly shown: boolean }) {
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(panel.url);
  // A hidden webview must keep its size, or its page reloads when shown again.
  const style = {
    visibility: shown ? ("visible" as const) : ("hidden" as const),
    pointerEvents: shown ? ("auto" as const) : ("none" as const),
  };
  if (window.desktopBridge !== undefined && !isLocal) {
    return (
      <webview
        // Electron needs allowpopups at attachment. React drops boolean values for unknown attributes.
        {...({ allowpopups: "true" } as unknown as { readonly allowpopups?: boolean })}
        className="absolute inset-0 size-full"
        partition={WEBVIEW_PARTITION}
        src={panel.url}
        style={style}
      />
    );
  }
  return (
    <iframe
      className="absolute inset-0 size-full border-0 bg-background"
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads allow-modals"
      src={panel.url}
      style={style}
      title={panel.label}
    />
  );
}

const headerButtonClassName =
  "flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground";

/** Renders the open panel over the main area. Mount once, anywhere inside the router. */
export function PinnedPanelHost() {
  const { panels, activeId, openedIds } = usePanelState();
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
      if (target.closest("[data-pinned-panels]")) return;
      setActivePanel(null);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [activeId]);

  if (openedIds.length === 0) return null;

  const visible = activeId !== null && rect !== null;
  const activePanel = panels.find((panel) => panel.id === activeId) ?? null;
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
          className={headerButtonClassName}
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
          className={headerButtonClassName}
          onClick={() => setActivePanel(null)}
          type="button"
        >
          <XIcon className="size-4" />
        </button>
      </div>
      <div className="relative min-h-0 flex-1">
        {panels
          .filter((panel) => openedIds.includes(panel.id))
          .map((panel) => (
            <PanelPage
              key={`${panel.id}:${reloadCounts[panel.id] ?? 0}`}
              panel={panel}
              shown={visible && panel.id === activeId}
            />
          ))}
      </div>
    </div>,
    document.body,
  );
}
