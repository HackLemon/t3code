/* oxlint-disable t3code/no-untranslated-copy -- fork-only feature; panel labels are the user's own */
// Fork-only: pinned web panels, rows at the top of the sidebar that show a web page over the main
// area. `fork/README.md` says where panels come from.
// Keep everything in this file: upstream files only render the two exports, so merges stay clean.
import { useLocation } from "@tanstack/react-router";
import { PanelsTopLeftIcon, PlusIcon, RotateCwIcon, Trash2Icon, XIcon } from "lucide-react";
import {
  type FormEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";

import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../components/ui/sidebar";

interface PinnedPanel {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  /** Added from the sidebar, so it can be removed there too. */
  readonly userAdded: boolean;
}

const PANEL_BUTTON_ATTRIBUTE = "data-pinned-panel-button";
const USER_PANELS_STORAGE_KEY = "t3code:fork:pinned-panels:v1";
// The desktop app only attaches webviews whose partition has its preview browser's prefix.
const WEBVIEW_PARTITION = "persist:t3code-preview-pinned-panels";

function parsePanels(entries: unknown, userAdded: boolean): PinnedPanel[] {
  const panels: PinnedPanel[] = [];
  if (!Array.isArray(entries)) return panels;
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const { id, label, url } = entry as Record<string, unknown>;
    if (typeof id !== "string" || typeof label !== "string" || typeof url !== "string") continue;
    if (!/^https?:\/\//.test(url)) continue;
    panels.push({ id, label, url, userAdded });
  }
  return panels;
}

const localConfigModules = import.meta.glob<{ default?: unknown }>("./pinnedPanels.local.json", {
  eager: true,
});
const localConfigEntries = Object.values(localConfigModules).flatMap((module) =>
  Array.isArray(module.default) ? (module.default as unknown[]) : [],
);
const BUILT_IN_PANELS = parsePanels(localConfigEntries, false);
/** Addresses that answer with a list of panels, such as `fork/panel-bridge`. */
const PANEL_SOURCES = localConfigEntries.flatMap((entry) => {
  const source = typeof entry === "object" && entry !== null ? (entry as { source?: unknown }).source : null;
  return typeof source === "string" && /^https?:\/\//.test(source) ? [source] : [];
});
const SOURCE_REFRESH_MS = 30_000;

function readUserPanels(): PinnedPanel[] {
  try {
    return parsePanels(JSON.parse(localStorage.getItem(USER_PANELS_STORAGE_KEY) ?? "[]"), true);
  } catch {
    return [];
  }
}

/** Earlier panels win, by ID and by name: a plugin must not double a panel already listed. */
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

let sourcePanels: ReadonlyArray<PinnedPanel> = [];
let userPanels: ReadonlyArray<PinnedPanel> = typeof window === "undefined" ? [] : readUserPanels();

function allPanels(): ReadonlyArray<PinnedPanel> {
  return withoutDuplicates([...BUILT_IN_PANELS, ...sourcePanels, ...userPanels]);
}

interface PanelState {
  readonly panels: ReadonlyArray<PinnedPanel>;
  readonly activeId: string | null;
  /** Panels opened at least once; they stay mounted so they keep their page state. */
  readonly openedIds: ReadonlyArray<string>;
}

const SERVER_STATE: PanelState = { panels: [], activeId: null, openedIds: [] };

let panelState: PanelState =
  typeof window === "undefined"
    ? SERVER_STATE
    : { panels: allPanels(), activeId: null, openedIds: [] };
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

/** Publishes the panel list again, closing a panel that is no longer in it. */
function publishPanels() {
  const panels = allPanels();
  const stillThere = (id: string) => panels.some((panel) => panel.id === id);
  setPanelState({
    panels,
    activeId: panelState.activeId !== null && stillThere(panelState.activeId) ? panelState.activeId : null,
    openedIds: panelState.openedIds.filter(stillThere),
  });
}

function setUserPanels(update: (panels: ReadonlyArray<PinnedPanel>) => PinnedPanel[]) {
  userPanels = update(userPanels);
  try {
    localStorage.setItem(
      USER_PANELS_STORAGE_KEY,
      JSON.stringify(userPanels.map(({ id, label, url }) => ({ id, label, url }))),
    );
  } catch {
    // Storage can be full or blocked; the panel still works until the window reloads.
  }
  publishPanels();
}

async function refreshSourcePanels() {
  const lists = await Promise.all(
    PANEL_SOURCES.map(async (source) => {
      try {
        const response = await fetch(source);
        return response.ok ? parsePanels(await response.json(), false) : null;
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
      return previous?.id === panel.id && previous.label === panel.label && previous.url === panel.url;
    });
  if (same) return;
  sourcePanels = next;
  publishPanels();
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

function AddPanelForm({ onDone }: { readonly onDone: () => void }) {
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const trimmedUrl = url.trim();
    const normalizedUrl = /^https?:\/\//.test(trimmedUrl) ? trimmedUrl : `https://${trimmedUrl}`;
    let host: string;
    try {
      host = new URL(normalizedUrl).host;
    } catch {
      host = "";
    }
    if (trimmedUrl.length === 0 || host.length === 0) {
      setError("Enter a web address.");
      return;
    }
    const panel: PinnedPanel = {
      id: `user-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      label: label.trim() || host,
      url: normalizedUrl,
      userAdded: true,
    };
    setUserPanels((panels) => [...panels, panel]);
    setActivePanel(panel.id);
    onDone();
  };

  const inputClassName =
    "h-7 w-full rounded-md border border-border bg-background px-2 text-xs outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";
  return (
    <form className="flex flex-col gap-1.5 px-2 pt-1 pb-2" onSubmit={submit}>
      <input
        aria-label="Panel name"
        autoFocus
        className={inputClassName}
        onChange={(event) => setLabel(event.target.value)}
        placeholder="Name"
        value={label}
      />
      <input
        aria-label="Panel address"
        className={inputClassName}
        onChange={(event) => {
          setUrl(event.target.value);
          setError(null);
        }}
        placeholder="https://… or http://127.0.0.1:…"
        value={url}
      />
      {error ? <span className="text-xs text-destructive">{error}</span> : null}
      <div className="flex justify-end gap-1.5">
        <button
          className="h-6 rounded-md px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={onDone}
          type="button"
        >
          Cancel
        </button>
        <button
          className="h-6 rounded-md bg-primary px-2 text-xs text-primary-foreground hover:opacity-90"
          type="submit"
        >
          Add
        </button>
      </div>
    </form>
  );
}

/** Sidebar rows: one per panel, then a row that adds another. Render above the thread list. */
export function PinnedPanelSidebarItems() {
  const { panels, activeId } = usePanelState();
  const [adding, setAdding] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the panel sources so installed plugins appear and removed ones go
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
  return (
    <div className="shrink-0 px-2 pb-1" data-pinned-panels="">
      <SidebarMenu>
        {panels.map((panel) => (
          <SidebarMenuItem key={panel.id}>
            <SidebarMenuButton
              aria-pressed={activeId === panel.id}
              isActive={activeId === panel.id}
              onClick={() => setActivePanel(activeId === panel.id ? null : panel.id)}
              {...{ [PANEL_BUTTON_ATTRIBUTE]: panel.id }}
            >
              <PanelsTopLeftIcon />
              <span>{panel.label}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ))}
        <SidebarMenuItem>
          <SidebarMenuButton
            onClick={() => setAdding((value) => !value)}
            {...{ [PANEL_BUTTON_ATTRIBUTE]: "add" }}
          >
            <PlusIcon />
            <span className="text-muted-foreground">Add panel</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
      {adding ? <AddPanelForm onDone={() => setAdding(false)} /> : null}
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
        {activePanel?.userAdded ? (
          <button
            aria-label="Remove panel"
            className={headerButtonClassName}
            onClick={() => setUserPanels((all) => all.filter((panel) => panel.id !== activePanel.id))}
            type="button"
          >
            <Trash2Icon className="size-4" />
          </button>
        ) : null}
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
