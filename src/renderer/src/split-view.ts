import { kvGet, kvSet } from "./kv-store";

export const MAX_CHAT_PANES = 4;
export const CHAT_PANE_NAMES = ["left", "right", "bottom-left", "bottom-right"] as const;

export interface SplitState {
  /** 위쪽 왼칸부터 행 순서로 배치한다. 세 칸이면 오른쪽 칸이 두 행을 차지한다. */
  tabs: string[];
  focusedId: string;
}

export function canOpenSplit(tabs: readonly string[], tabId: string): boolean {
  return tabs.length < MAX_CHAT_PANES || tabs.includes(tabId);
}

export function openSplit(state: SplitState | null, activeId: string | null, tabId: string): SplitState | null {
  if (!activeId || tabId === activeId) return state;
  if (!state) return { tabs: [activeId, tabId], focusedId: tabId };
  if (state.tabs.includes(tabId)) return { ...state, focusedId: tabId };
  if (!canOpenSplit(state.tabs, tabId)) return state;
  return { tabs: [...state.tabs, tabId], focusedId: tabId };
}

/** 이미 보이는 탭은 포커스만 옮기고, 다른 탭은 포커스된 칸에서 연다. */
export function syncActive(state: SplitState, activeId: string): SplitState {
  if (activeId === state.focusedId) return state;
  const tabs = state.tabs.includes(activeId)
    ? state.tabs
    : state.tabs.map((id) => id === state.focusedId ? activeId : id);
  return { tabs, focusedId: activeId };
}

export function pruneSplit(state: SplitState, openTabIds: readonly string[]): { state: SplitState | null; keep?: string } {
  const tabs = state.tabs.filter((id) => openTabIds.includes(id));
  if (tabs.length === state.tabs.length) return { state };
  const oldPosition = state.tabs.indexOf(state.focusedId);
  const keep = tabs.includes(state.focusedId) ? state.focusedId : tabs[Math.min(oldPosition, tabs.length - 1)];
  return { state: tabs.length >= 2 ? { tabs, focusedId: keep } : null, keep };
}

/** 터미널에서도 자체 칸 이동이 불가능한 방향이면 채팅 칸으로 이어서 이동한다. */
export function adjacentChatPane(pane: number, count: number, direction: string): number | undefined {
  if (pane < 0 || pane >= count) return;
  switch (direction) {
    case "ArrowLeft": return pane % 2 === 1 ? pane - 1 : undefined;
    case "ArrowRight":
      if (pane % 2 === 1 || count < 2) return;
      return pane === 2 && count === 3 ? 1 : pane + 1;
    case "ArrowUp": return pane >= 2 ? pane - 2 : undefined;
    case "ArrowDown": return pane < 2 && pane + 2 < count ? pane + 2 : undefined;
  }
}

const KEY = "chat.split";
export const clampSplitRatio = (ratio: number): number => Math.min(80, Math.max(20, ratio));

function readRatio(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? clampSplitRatio(value) : 50;
}

export function loadSplit(openTabIds: readonly string[], activeId: string | null) {
  try {
    const raw = kvGet(KEY);
    const v = raw ? JSON.parse(raw) : {};
    const ratio = readRatio(v?.ratio);
    const rowRatio = readRatio(v?.rowRatio);
    // 예전 좌우 배치도 같은 자리와 비율로 복원한다.
    const tabs: unknown = v?.tabs ?? [v?.left, v?.right];
    if (!Array.isArray(tabs) || tabs.length < 2 || tabs.length > MAX_CHAT_PANES ||
        tabs.some((id) => typeof id !== "string") || new Set(tabs).size !== tabs.length) {
      return { state: null, ratio, rowRatio };
    }
    const focusedId = tabs.includes(v.focusedId) ? v.focusedId : tabs[v.focused === 1 ? 1 : 0];
    const restored = pruneSplit({ tabs, focusedId }, openTabIds);
    const state = restored.state && activeId && (!restored.keep || restored.state.tabs.includes(activeId))
      ? syncActive(restored.state, activeId)
      : restored.state;
    return { state, ratio, rowRatio };
  } catch {
    return { state: null, ratio: 50, rowRatio: 50 };
  }
}

export function saveSplit(state: SplitState | null, ratio: number, rowRatio: number): void {
  kvSet(KEY, state ? JSON.stringify({ ...state, ratio: Math.round(ratio), rowRatio: Math.round(rowRatio) }) : null);
}
