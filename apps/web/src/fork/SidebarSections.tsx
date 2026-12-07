/* oxlint-disable t3code/no-untranslated-copy -- fork-only feature; the user's UI is Chinese */
// Fork-only: Codex-style sidebar sections. Small muted headings ("面板", "项目", "最近") and a
// "最近" list of the threads used last, across projects.
// Keep everything in this file: upstream files only render the exports, so merges stay clean.
import { isListedThreadLineage } from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { ChevronDownIcon, MessageSquareIcon } from "lucide-react";
import { type ReactNode, useState, useSyncExternalStore } from "react";

import { ProjectFavicon } from "../components/ProjectFavicon";
import {
  resolveSidebarFolderDot,
  resolveThreadLastVisitedAt,
} from "../components/Sidebar.logic";
import { sidebarFolderRowId } from "../components/sidebar/SidebarProjectFolderHeader";
import { ThreadRowLeadingStatus } from "../components/ThreadStatusIndicators";
import { useNowMinute } from "../hooks/useNowMinute";
import { useClientSettings } from "../hooks/useSettings";
import { useThreadRouteRef } from "../hooks/useThreadRouteTarget";
import { cn } from "../lib/utils";
import { useProjects, useVisibleThreadShells } from "../state/entities";
import { buildThreadRouteParams } from "../threadRoutes";
import { formatRelativeTime } from "../timestampFormat";
import type { SidebarThreadSummary } from "../types";
import { useUiStateStore } from "../uiStateStore";

const RECENT_LIMIT = 10;
// A project folder lists this many threads; a row under them shows the rest.
const FOLDER_THREAD_LIMIT = 8;
// Steps of the user's own workflows are titled like this; they are not threads to go back to.
const WORKFLOW_TITLE = /^\s*\[工作流\]/;
const STORAGE_PREFIX = "t3code-fork:sidebar-section-collapsed:";

type SectionId = "panels" | "projects" | "recent";

function readCollapsed(id: SectionId): boolean {
  try {
    return window.localStorage.getItem(STORAGE_PREFIX + id) === "1";
  } catch {
    return false;
  }
}

function writeCollapsed(id: SectionId, collapsed: boolean) {
  try {
    if (collapsed) window.localStorage.setItem(STORAGE_PREFIX + id, "1");
    else window.localStorage.removeItem(STORAGE_PREFIX + id);
  } catch {
    // Storage can be unavailable; the section just forgets its state.
  }
}

/** Whether a section is folded, remembered per section in this browser. */
export function useSectionCollapsed(id: SectionId): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState(() => readCollapsed(id));
  const toggle = () => {
    setCollapsed((value) => {
      writeCollapsed(id, !value);
      return !value;
    });
  };
  return [collapsed, toggle];
}

/** A small muted section label, as Codex has; clicking it folds the section. */
export function SidebarSectionLabel(props: {
  label: string;
  collapsed: boolean;
  onToggle: () => void;
  accessory?: ReactNode;
  className?: string | undefined;
}) {
  return (
    <div
      className={cn("group/section-label flex h-7 items-center gap-1 px-0.5", props.className)}
      data-fork-section-label=""
    >
      <button
        type="button"
        aria-expanded={!props.collapsed}
        onClick={props.onToggle}
        className="flex h-6 min-w-0 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium text-sidebar-muted-foreground outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        <span className="truncate">{props.label}</span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 opacity-0 transition group-hover/section-label:opacity-100 group-focus-within/section-label:opacity-100",
            props.collapsed && "-rotate-90 opacity-100",
          )}
        />
      </button>
      {props.accessory ? (
        <span className="ml-auto flex items-center">{props.accessory}</span>
      ) : null}
    </div>
  );
}

/**
 * The "项目" label above the project folders. Folding it hides the list right after it, which is
 * the folder tree, so the upstream list needs no change.
 */
export function ProjectsSectionHeader(props: { hidden: boolean }) {
  const boringSidebar = useClientSettings((settings) => settings.boringSidebarEnabled);
  const [collapsed, toggle] = useSectionCollapsed("projects");
  if (props.hidden || !boringSidebar) return null;
  return (
    <>
      {/* The style element doubles as the marker: the folder list is a later sibling. */}
      {collapsed ? (
        <style data-fork-projects-collapsed="">
          {"style[data-fork-projects-collapsed] ~ ul { display: none !important; }"}
        </style>
      ) : null}
      <SidebarSectionLabel label="项目" collapsed={collapsed} onToggle={toggle} />
    </>
  );
}

// Folders opened in full. Kept only until the app reloads, so long folders start short again.
// A new set on every change, so the compiled sidebar sees the change as a new input.
let foldersShowingAll: ReadonlySet<string> = new Set();
const folderListeners = new Set<() => void>();

function subscribeFoldersShowingAll(listener: () => void) {
  folderListeners.add(listener);
  return () => {
    folderListeners.delete(listener);
  };
}

function toggleFolderShowingAll(projectKey: string) {
  const next = new Set(foldersShowingAll);
  if (next.has(projectKey)) next.delete(projectKey);
  else next.add(projectKey);
  foldersShowingAll = next;
  for (const listener of folderListeners) listener();
}

/** The project folders the user opened in full. */
export function useFoldersShowingAll(): ReadonlySet<string> {
  return useSyncExternalStore(subscribeFoldersShowingAll, () => foldersShowingAll);
}

export interface FolderMore {
  readonly projectKey: string;
  /** Threads left out of the folder; empty while it shows them all. */
  readonly hidden: readonly EnvironmentThreadShell[];
  /** How many threads are past the limit. */
  readonly count: number;
  readonly showingAll: boolean;
}

/**
 * Cuts an open folder to its first threads. The open thread always stays listed, even when
 * it is further down. `more` is null when the folder is short enough to need no row.
 */
export function limitFolderThreads(
  projectKey: string,
  threads: readonly EnvironmentThreadShell[],
  routeThreadKey: string | null,
  showingAll: ReadonlySet<string>,
): { threads: readonly EnvironmentThreadShell[]; more: FolderMore | null } {
  if (threads.length <= FOLDER_THREAD_LIMIT) return { threads, more: null };
  if (showingAll.has(projectKey)) {
    return {
      threads,
      more: {
        projectKey,
        hidden: [],
        count: threads.length - FOLDER_THREAD_LIMIT,
        showingAll: true,
      },
    };
  }
  const visible = threads.slice(0, FOLDER_THREAD_LIMIT);
  const hidden: EnvironmentThreadShell[] = [];
  for (const thread of threads.slice(FOLDER_THREAD_LIMIT)) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (key === routeThreadKey) visible.push(thread);
    else hidden.push(thread);
  }
  if (hidden.length === 0) return { threads, more: null };
  return {
    threads: visible,
    more: { projectKey, hidden, count: hidden.length, showingAll: false },
  };
}

const MORE_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const MORE_DOT_LABEL = {
  attention: "，其中有等你处理的",
  failed: "，其中有失败的",
  unread: "，其中有已完成未看的",
  working: "，其中有正在运行的",
} as const;

/**
 * The row under a long folder's threads. While the rest are hidden it carries the same dot a
 * closed folder does, so a hidden thread that needs you still shows.
 */
export function SidebarFolderMoreRow(props: { more: FolderMore }) {
  const { projectKey, hidden, count, showingAll } = props.more;
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const dot = showingAll
    ? null
    : resolveSidebarFolderDot(
        hidden.map((thread) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
          ),
        })),
      );
  return (
    <li className="list-none" data-fork-folder-more="">
      <button
        type="button"
        data-sidebar-row={`fork-folder-more:${projectKey}`}
        data-sidebar-parent={sidebarFolderRowId(projectKey)}
        aria-expanded={showingAll}
        onClick={() => toggleFolderShowingAll(projectKey)}
        className="flex h-8 w-full cursor-pointer items-center gap-1.5 rounded-md ps-9 pe-2.5 text-left text-xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span>{showingAll ? "收起" : `显示其余 ${count} 条`}</span>
        {dot ? (
          <span className={cn("size-1.5 shrink-0 rounded-full", MORE_DOT_CLASS_NAME[dot])}>
            <span className="sr-only">{MORE_DOT_LABEL[dot]}</span>
          </span>
        ) : null}
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3 shrink-0 transition-transform", showingAll && "rotate-180")}
        />
      </button>
    </li>
  );
}

function isRecentCandidate(thread: SidebarThreadSummary): boolean {
  return (
    thread.archivedAt === null &&
    isListedThreadLineage(thread.lineage) &&
    thread.workflowRun == null &&
    !WORKFLOW_TITLE.test(thread.title)
  );
}

function activityMs(thread: SidebarThreadSummary): number {
  const timestamp = resolveThreadActivityTimestamp(thread) ?? thread.updatedAt;
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function RecentTimeLabel(props: { timestamp: string }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  const parts = formatRelativeTime(props.timestamp, Date.parse(`${nowMinute}:00.000Z`), m);
  if (parts === null) return null;
  return <>{parts.suffix === null ? "刚刚" : parts.value}</>;
}

/** The last threads worked in, across projects, newest first; the time shown is the sort key. */
export function RecentThreadsSection(props: { hidden: boolean }) {
  const threads = useVisibleThreadShells();
  const projects = useProjects();
  const routeRef = useThreadRouteRef();
  const navigate = useNavigate();
  const [collapsed, toggle] = useSectionCollapsed("recent");
  if (props.hidden) return null;

  const recent = threads
    .filter(isRecentCandidate)
    .map((thread) => ({ thread, at: activityMs(thread) }))
    .toSorted((left, right) => right.at - left.at)
    .slice(0, RECENT_LIMIT);
  if (recent.length === 0) return null;

  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  const routeKey = routeRef ? scopedThreadKey(routeRef) : null;

  return (
    <div className="mt-2 shrink-0" data-fork-recent-threads="">
      <SidebarSectionLabel label="最近" collapsed={collapsed} onToggle={toggle} />
      {collapsed ? null : (
        <ul className="flex flex-col gap-px">
          {recent.map(({ thread }) => {
            const ref = scopeThreadRef(thread.environmentId, thread.id);
            const key = scopedThreadKey(ref);
            const project = projectByKey.get(`${thread.environmentId}:${thread.projectId}`);
            const active = key === routeKey;
            const timestamp = resolveThreadActivityTimestamp(thread) ?? thread.updatedAt;
            return (
              <li key={key} className="list-none">
                <button
                  type="button"
                  aria-current={active ? "page" : undefined}
                  aria-label={project ? `${thread.title} · ${project.title}` : thread.title}
                  onClick={() => {
                    if (active) return;
                    void navigate({
                      to: "/$environmentId/$threadId",
                      params: buildThreadRouteParams(ref),
                    });
                  }}
                  className={cn(
                    "group/sidebar-row flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    active
                      ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
                      : "text-sidebar-foreground hover:bg-sidebar-row-hover",
                  )}
                >
                  <span
                    className={cn(
                      "flex shrink-0 items-center transition-opacity",
                      !active &&
                        "opacity-40 grayscale group-hover/sidebar-row:opacity-100 group-hover/sidebar-row:grayscale-0",
                    )}
                  >
                    {project ? (
                      <ProjectFavicon project={project} className="size-4" />
                    ) : (
                      <MessageSquareIcon className="size-4" />
                    )}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm font-normal">
                    {thread.title}
                  </span>
                  <ThreadRowLeadingStatus thread={thread} />
                  {/* As in project folders, a status takes the time's place: the status renders
                      nothing when there is none, so the time shows only after an empty one. */}
                  <span className="shrink-0 text-xs tabular-nums text-secondary-label [:not(:empty)+&]:hidden">
                    <RecentTimeLabel timestamp={timestamp} />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
