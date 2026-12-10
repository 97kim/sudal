import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppInfoDto, ShortcutName } from "@shared/ipc";
import { activeWorkspace, tabCwd } from "@shared/workspace-model";
import { Icon } from "./components/Icon";
import { hasModalDialog } from "./components/Modal";
import { Sidebar, type View } from "./components/Sidebar";
import { SubagentHistory } from './components/SubagentHistory';
import { useSubagentTabs } from './hooks/useSubagentTabs';
import { subagentTabId } from '@shared/subagent-tabs';
import { WorkspaceSwitcher } from "./components/WorkspaceSwitcher";
import { SearchPalette } from "./components/SearchPalette";
import { kvGet, kvSet } from "./kv-store";
import { requestReveal } from "./reveal";
import { browserHasKeys } from "./browser-active";
import { closeTarget } from "./close-target";
import { isBrowserTab } from "./editor-tabs";
import { forgetEditorTabs, getEditorTabs, getLastPane, openBrowserTab, openEditorFile, pruneEditorTabs, reopenClosedEditorTab, setEditorMaximized } from "./editor-tabs";
import { clearComposerDraft, pruneComposerDrafts } from "./composer-draft";
import { pruneTerminalState } from "./terminal-panes";
import { adjacentChatPane, canOpenSplit, CHAT_PANE_NAMES, clampSplitRatio, loadSplit, openSplit, pruneSplit, saveSplit, syncActive, type SplitState } from "./split-view";
import { isChatPaneMoveShortcut, PaneFocusContext, PaneSplitContext } from "./pane-focus";
import { nextAttentionTab } from "@shared/attention-nav";
import { useWorkspaces } from "./hooks/useWorkspaces";
import { ChatView } from "./views/ChatView";
import { SettingsView, type SettingsSection } from "./views/SettingsView";
import { UsageView } from "./views/UsageView";
import { startDrag } from "./drag";
import { IS_MAC, isMod } from "./platform";

interface PaneActivation {
  tabId: string;
  superseded: Set<string>;
}

export function App({ initialComposerPredictions = false }: { initialComposerPredictions?: boolean }) {
  const { t } = useTranslation();
  const [view, setView] = useState<View>("chat");
  // 사이드바 접힘. 아주 없애지 않고 얇은 띠로 두는 이유는 macOS 신호등 버튼 자리를 지켜야 해서다(Windows 도 같은 띠를 쓴다).
  const [railed, setRailed] = useState(() => kvGet("sidebar.railed") === "1");
  const toggleRail = useCallback(
    () => setRailed((v) => {
      kvSet("sidebar.railed", v ? null : "1");
      return !v;
    }),
    [],
  );
  const [settingsSection, setSettingsSection] =
    useState<SettingsSection>("general");
  const [info, setInfo] = useState<AppInfoDto | null>(null);
  const [composerPredictions, setComposerPredictions] = useState(initialComposerPredictions);
  const [switcher, setSwitcher] = useState(false);
  const [search, setSearch] = useState(false);
  // 짧은 알림(오류 등). 몇 초 뒤 사라진다.
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), notice.error ? 6000 : 3000);
    return () => clearTimeout(t);
  }, [notice]);
  const sourceWs = useWorkspaces();
  const { ws, api, tabs: subagentTabs } = useSubagentTabs(sourceWs, () => setView('chat'), () => setNotice({text:t('nav.subagentHistory.unavailable'),error:true}));
  const activeSubagent = subagentTabs.find(ref => subagentTabId(ref) === ws.model.activeTabId);
  const sidebarWs = activeSubagent ? {...sourceWs,model:{...sourceWs.model,activeTabId:activeSubagent.parentTabId}} : sourceWs;

  useEffect(() => {
    window.sudal.app.info().then(setInfo).catch(console.error);
    return window.sudal.app.onSettingsChanged(s => setComposerPredictions(s.codexComposerPredictions));
  }, []);

  const { model } = ws;
  const activeTab = model.tabs.find((t) => t.id === model.activeTabId) ?? null;
  const sourceActiveTab = sourceWs.model.tabs.find(tab => tab.id === (activeSubagent?.parentTabId ?? model.activeTabId));
  const activeWs = activeTab
    ? (model.workspaces.find((w) => w.id === activeTab.workspaceId) ?? null)
    : null;

  // ===== 채팅 화면 분할 =====
  // undefined 동안에는 앱에서 탭 목록을 받기 전이므로 저장했던 배치를 건드리지 않는다.
  const [savedSplit, setSplit] = useState<SplitState | null | undefined>(undefined);
  const split = savedSplit ?? null;
  const paneCount = split?.tabs.length ?? 1;
  const [splitRatio, setSplitRatio] = useState(50);
  const [rowRatio, setRowRatio] = useState(50);
  const splitArea = useRef<HTMLDivElement>(null);
  const lastActiveTab = useRef(model.activeTabId);
  const pendingPaneActivation = useRef<PaneActivation | null>(null);
  const [acknowledgedPaneActivation, setAcknowledgedPaneActivation] = useState<PaneActivation | null>(null);
  const requestPaneActivation = useCallback((tabId: string) => {
    const pending = pendingPaneActivation.current;
    if (pending?.tabId === tabId || (!pending && model.activeTabId === tabId)) return;
    const request = { tabId, superseded: new Set(pending?.superseded) };
    if (pending) request.superseded.add(pending.tabId);
    pendingPaneActivation.current = request;
    void api.activateTab(tabId).then(() => {
      if (pendingPaneActivation.current === request) setAcknowledgedPaneActivation(request);
    }, (error) => {
      if (pendingPaneActivation.current === request) {
        pendingPaneActivation.current = null;
        setAcknowledgedPaneActivation(request);
      }
      console.error(error);
    });
  }, [api, model.activeTabId]);
  const focusVisiblePane = useCallback((tabId: string) => {
    setSplit((current) => current?.tabs.includes(tabId) ? syncActive(current, tabId) : current);
    requestPaneActivation(tabId);
  }, [requestPaneActivation]);
  /**
   * 분할을 푼 직후 남길 탭. 활성화는 main 을 거쳐 비동기로 돌아오므로, 그동안 활성 탭(빠진 칸)을 그리면
   * 남을 칸이 사라졌다 다시 마운트된다(입력 중이던 글·스크롤이 날아간다). 모델이 따라오면 비운다.
   */
  const [solo, setSolo] = useState<string | null>(null);
  useEffect(() => {
    if (savedSplit !== undefined || model.tabs.length === 0) return;
    const r = loadSplit(model.openTabIds, model.activeTabId);
    setSplit(r.state);
    setSplitRatio(r.ratio);
    setRowRatio(r.rowRatio);
    if (r.state && !r.state.tabs.includes(model.activeTabId ?? "")) requestPaneActivation(r.state.focusedId);
  }, [savedSplit, model.tabs.length, model.openTabIds, model.activeTabId, requestPaneActivation]);
  const applyPrunedSplit = useCallback((state: SplitState | null, keep?: string) => {
    setSplit(state);
    if (keep && (keep !== model.activeTabId || pendingPaneActivation.current)) {
      if (!state) setSolo(keep);
      requestPaneActivation(keep);
    }
  }, [requestPaneActivation, model.activeTabId]);
  useEffect(() => {
    const activeChanged = lastActiveTab.current !== model.activeTabId;
    lastActiveTab.current = model.activeTabId;
    const pending = pendingPaneActivation.current;
    const activeId = model.activeTabId;
    if (pending && (!model.openTabIds.includes(pending.tabId) ||
        (activeId === pending.tabId && acknowledgedPaneActivation === pending))) {
      pendingPaneActivation.current = null;
    }
    if (!split) return;
    // 탭 닫기로 앱이 고른 이웃 탭이 남아 있는 분할 칸을 덮어쓰지 않게 한다.
    const pruned = pruneSplit(split, model.openTabIds);
    if (pruned.state !== split) {
      applyPrunedSplit(pruned.state, pruned.keep);
      return;
    }
    if (!activeChanged || !activeId) return;
    // 나중 요청이 정한 칸을 먼저 보낸 활성화 결과로 교체하지 않는다.
    const latest = pendingPaneActivation.current;
    if (latest && (latest.tabId === activeId || latest.superseded.has(activeId))) return;
    pendingPaneActivation.current = null;
    const next = syncActive(split, activeId);
    if (next !== split) setSplit(next);
  }, [split, model.openTabIds, model.activeTabId, acknowledgedPaneActivation, applyPrunedSplit]);
  useEffect(() => {
    if (solo && (!model.openTabIds.includes(solo) ||
        (model.activeTabId === solo && !pendingPaneActivation.current))) setSolo(null);
  }, [solo, model.activeTabId, model.openTabIds, acknowledgedPaneActivation]);
  useEffect(() => {
    if (savedSplit !== undefined) saveSplit(savedSplit, splitRatio, rowRatio);
  }, [savedSplit, splitRatio, rowRatio]);
  // 표시된 모든 탭을 main에 알려 완료 표시와 알림에 반영한다.
  useEffect(() => {
    const single = solo ?? model.activeTabId;
    const ids = view !== "chat" ? [] : split ? split.tabs : single ? [single] : [];
    api.setVisibleTabs(ids);
  }, [view, split, solo, model.activeTabId, api]);
  // 키보드로 칸을 바꾸면(⌃Tab, ⌘1~9, 응답 필요 이동) DOM 포커스는 이전 칸에 남는다. 거기가 승인 창의 "허용" 버튼이면
  // 다음 Enter 가 엉뚱한 칸을 승인한다 — 포커스가 포커스되지 않은 칸 안에 남아 있으면 풀어 준다.
  useEffect(() => {
    if (!split) return;
    const el = document.activeElement as HTMLElement | null;
    const pane = el?.closest?.("[data-chat-pane]");
    if (pane && pane.getAttribute("data-focused") !== "true") el?.blur();
  }, [split]);
  const openSplitTab = (tabId: string) => {
    const next = openSplit(split, split?.focusedId ?? solo ?? model.activeTabId, tabId);
    if (!next || next === split) return;
    setView("chat");
    setSplit(next);
    requestPaneActivation(tabId);
  };
  const unsplitPane = (id: string) => {
    if (!split) return;
    const { state, keep } = pruneSplit(split, model.openTabIds.filter((openId) => openId !== id));
    applyPrunedSplit(state, keep);
  };
  // ⌘⌥방향키: 해당 칸의 입력창에 포커스를 주면 onFocusCapture가 칸을 활성화한다.
  // 입력창·에디터는 자기 keydown 에서 전파를 막을 수 있어 캡처로 받는다. 터미널은 자기 칸 이동이 먼저라 버블에서,
  // 터미널이 옮겼으면(defaultPrevented) 받지 않는다.
  useEffect(() => {
    if (!split || view !== "chat") return;
    const move = (e: KeyboardEvent) => {
      if (!isChatPaneMoveShortcut(e)) return;
      const requested = split.tabs.indexOf(pendingPaneActivation.current?.tabId ?? "");
      const from = requested >= 0 ? requested : split.tabs.indexOf(split.focusedId);
      const pane = adjacentChatPane(from, split.tabs.length, e.code);
      if (pane === undefined) return;
      e.preventDefault();
      if (hasModalDialog()) return;
      focusVisiblePane(split.tabs[pane]);
      const input = splitArea.current?.querySelector<HTMLTextAreaElement>(`[data-chat-pane='${CHAT_PANE_NAMES[pane]}'] [data-composer] textarea`);
      input?.focus();
    };
    const inTerminal = (e: KeyboardEvent) => e.target instanceof Element && !!e.target.closest(".xterm");
    const onCapture = (e: KeyboardEvent) => {
      if (!inTerminal(e)) move(e);
    };
    const onBubble = (e: KeyboardEvent) => {
      if (inTerminal(e) && !e.defaultPrevented) move(e);
    };
    window.addEventListener("keydown", onCapture, true);
    window.addEventListener("keydown", onBubble);
    return () => {
      window.removeEventListener("keydown", onCapture, true);
      window.removeEventListener("keydown", onBubble);
    };
  }, [split, view, focusVisiblePane]);
  const onSplitDrag = (e: React.MouseEvent, axis: "width" | "height") => {
    e.preventDefault();
    const area = splitArea.current;
    if (!area) return;
    const horizontal = axis === "width";
    const setRatio = horizontal ? setSplitRatio : setRowRatio;
    startDrag((ev) => {
      const rect = area.getBoundingClientRect();
      const position = horizontal ? ev.clientX - rect.left : ev.clientY - rect.top;
      setRatio(clampSplitRatio((position / rect[axis]) * 100));
    }, horizontal ? "col-resize" : "row-resize");
  };

  const newTab = useCallback(async () => {
    const wsId = activeWorkspace(model)?.id;
    if (!wsId) {
      await api.create(t("nav.empty.newWorkspace"));
      setView("chat");
      return;
    }
    await api.createTab(wsId);
    setView("chat");
  }, [model, api, t]);

  const openTab = useCallback(
    async (tabId: string) => {
      const tab = model.tabs.find((t) => t.id === tabId);
      if (!tab) return;
      if (tab.open) await api.activateTab(tabId);
      else await api.reopenTab(tabId);
      setView("chat");
    },
    [model, api],
  );

  const closeTab = useCallback(
    async (tabId: string) => {
      await api.closeTab(tabId);
    },
    [api],
  );

  // 삭제된 탭의 입력창 초안·에디터 상태를 정리한다(삭제가 어느 경로로 일어났든). 모델이 아직 비어 있으면(로딩 전) 건드리지 않는다.
  useEffect(() => {
    if (model.tabs.length === 0) return;
    const live = new Set(model.tabs.map((t) => t.id));
    pruneEditorTabs(live);
    pruneComposerDrafts(live);
    pruneTerminalState(live);
  }, [model.tabs]);

  const pendingWorktreeRequests = useRef(new Set<string>());
  const [creatingWorktrees, setCreatingWorktrees] = useState<ReadonlySet<string>>(() => new Set());
  const newWorktreeIn = useCallback(
    async (wsId: string) => {
      const pending = pendingWorktreeRequests.current;
      if (pending.has(wsId)) return;
      pending.add(wsId);
      setCreatingWorktrees(new Set(pending));
      try {
        const fromTabId = sourceActiveTab?.workspaceId === wsId ? sourceActiveTab.id : null;
        const result = await window.sudal.worktree.create(wsId, fromTabId);
        if (result.ok) {
          await api.activateTab(result.tabId);
          setView("chat");
        } else {
          setNotice({ text: result.error, error: true });
        }
      } catch (error) {
        setNotice({ text: error instanceof Error ? error.message : t("repo.worktree.createFailed"), error: true });
      } finally {
        pending.delete(wsId);
        setCreatingWorktrees(new Set(pending));
      }
    },
    [sourceActiveTab, api, t],
  );

  // 응답 필요(권한 대기·미확인 완료) 세션으로 점프. 열린 탭 순서로 순환.
  const jumpAttention = useCallback(
    (dir: 1 | -1) => {
      const id = nextAttentionTab(model.openTabIds, ws.attention, model.activeTabId, dir);
      if (id) void openTab(id);
    },
    [model.openTabIds, model.activeTabId, ws.attention, openTab],
  );

  // 알림·CLI가 요청한 탭으로 이동한다. 설정·사용량 화면에서도 채팅이 보이게 한다.
  useEffect(
    () =>
      window.sudal.app.onControlOpen((req) => {
        setView("chat"); // 설정·사용량 화면에 있어도 요청한 탭이 보이게
        void api.activateTab(req.tabId);
        if (req.kind === "file") openEditorFile(req.tabId, req.path, req.line ? { line: req.line } : null);
        else if (req.kind === "browser") openBrowserTab(req.tabId, req.url);
        else {
          setEditorMaximized(req.tabId, false);
        }
      }),
    [],
  );

  // 메뉴 단축키 (⌘T/⌘W/⌘K/⌘1~9/⌃Tab)
  useEffect(() => {
    /** 지금 브라우저를 보고 있나 — ⌘F·⌘L·⌘R 을 그쪽으로 보낼지 판단한다. */
    const browserKeysActive = () => {
      const tabId = model.activeTabId;
      if (!tabId) return false;
      const t = getEditorTabs(tabId);
      return browserHasKeys({
        editorShown: t.visible && t.files.length > 0,
        editorMaximized: t.maximized,
        focusInEditor: !!document.activeElement?.closest?.("[data-editor-pane-shell]"),
        lastPane: getLastPane(tabId),
        hasEditorTab: !!t.active,
        activeIsBrowser: !!t.active && isBrowserTab(t.active),
      });
    };
    /** 통합 터미널에 포커스가 있나(xterm 의 입력 textarea 나 찾기 입력창). */
    const terminalFocused = () => !!document.activeElement?.closest?.("[data-terminal-panel]");
    const handle = (name: ShortcutName) => {
      if (hasModalDialog()) return;
      // 터미널 안에서 ⌘W·⌘K·⌘F 는 터미널 관례대로 — 세션 닫기·워크스페이스 전환·대화 검색이 아니라
      // 터미널 닫기·화면 지우기·터미널 안 찾기. 터미널에서 습관처럼 누른 ⌘W 로 세션이 통째로 사라지면 안 된다.
      if ((name === "close-tab" || name === "switch-workspace" || name === "search") && terminalFocused()) {
        const cmd = name === "close-tab" ? "close" : name === "switch-workspace" ? "clear" : "find";
        window.dispatchEvent(new CustomEvent("sudal:terminal-command", { detail: cmd }));
        return;
      }
      if (name === "open-settings") {
        setSettingsSection("general");
        setView("settings");
      } else if (name === "new-tab") void newTab();
      else if (name === "close-tab" && model.activeTabId) {
        const tabId = model.activeTabId;
        const t = getEditorTabs(tabId);
        // 포커스가 에디터 패널 안이면(CodeMirror·브라우저 webview·도구막대) 그 탭을 닫는다.
        // webview 안을 클릭하면 호스트의 activeElement 가 그 <webview> 요소가 되므로 이 검사로 잡힌다.
        const focusInEditor = !!document.activeElement?.closest?.("[data-editor-pane-shell]");
        const where = closeTarget({
          editorShown: t.visible && t.files.length > 0,
          editorMaximized: t.maximized,
          focusInEditor,
          lastPane: getLastPane(tabId),
          hasEditorTab: !!t.active,
        });
        if (where === "editor") window.dispatchEvent(new CustomEvent("sudal:editor-close-active", { detail: tabId }));
        else void closeTab(tabId);
      }
      else if (name === "toggle-sidebar") toggleRail();
      else if (name === "switch-workspace") setSwitcher((s) => !s);
      else if (name === "search") {
        // ⌘F: 브라우저를 보고 있으면 그 페이지에서 찾기, 아니면 대화 검색
        if (browserKeysActive()) window.dispatchEvent(new CustomEvent("sudal:browser-command", { detail: "find" }));
        else setSearch((s) => !s);
      } else if (name === "reopen-tab") {
        if (model.activeTabId) reopenClosedEditorTab(model.activeTabId);
      } else if (name === "browser-address" || name === "browser-reload" || name === "browser-hard-reload") {
        if (browserKeysActive())
          window.dispatchEvent(
            new CustomEvent("sudal:browser-command", {
              detail: name === "browser-address" ? "address" : name === "browser-hard-reload" ? "hard-reload" : "reload",
            }),
          );
      }
      else if (name === "toggle-editor-maximize" && model.activeTabId) {
        const t = getEditorTabs(model.activeTabId);
        // 열린 파일이 없으면 넓힐 것도 없다
        if (t.files.length > 0) setEditorMaximized(model.activeTabId, !t.maximized);
      }
      else if (name === "next-attention" || name === "prev-attention")
        jumpAttention(name === "next-attention" ? 1 : -1);
      else if (name === "next-tab" || name === "prev-tab") {
        const ids = model.openTabIds;
        if (ids.length === 0) return;
        const i = ids.indexOf(model.activeTabId ?? "");
        const next =
          name === "next-tab"
            ? (i + 1) % ids.length
            : (i - 1 + ids.length) % ids.length;
        void api.activateTab(ids[next]);
        setView("chat");
      } else if (name.startsWith("tab-")) {
        const id = model.openTabIds[Number(name.slice(4)) - 1];
        if (id) {
          void api.activateTab(id);
          setView("chat");
        }
      }
    };
    // 네이티브 메뉴 가속기는 자동화로 못 누른다 — e2e 가 같은 경로를 타도록 열어 둔다.
    (window as unknown as { __sudalShortcut?: (n: ShortcutName) => void }).__sudalShortcut = handle;
    // ⌘⇧↓/↑(응답 필요 세션으로)는 입력창·에디터·터미널에 포커스가 있으면 편집 명령("끝까지 선택")이 먼저 처리해
    // 메뉴 가속기까지 오지 않는다. 캡처 단계에서 먼저 받아 막는다 — 막힌 키는 메뉴로도 가지 않으니 두 번 돌지 않는다.
    const onKey = (e: KeyboardEvent) => {
      if (!isMod(e) || !e.shiftKey || e.altKey || (IS_MAC ? e.ctrlKey : e.metaKey)) return;
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      e.stopPropagation();
      handle(e.key === "ArrowDown" ? "next-attention" : "prev-attention");
    };
    window.addEventListener("keydown", onKey, true);
    const off = window.sudal.app.onShortcut(handle);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      off();
    };
  }, [model, newTab, closeTab, api]);

  return (
    <div className="relative flex h-full">
      <Sidebar
        railed={railed}
        onToggleRail={toggleRail}
        view={view}
        onView={setView}
        onOpenUpdate={() => {
          setSettingsSection("general");
          setView("settings");
        }}
        ws={sidebarWs}
        info={info}
        onNewTab={() => void newTab()}
        onOpenTab={(id) => void openTab(id)}
        onNewTabIn={(wsId) =>
          void api.createTab(wsId).then(() => setView("chat"))
        }
        onRemoveWorkspace={(wsId) => void api.remove(wsId)}
        onCloseTab={(id) => void closeTab(id)}
        onRenameTab={(id, title) => void api.renameTab(id, title)}
        onReorderTabs={(ids) => void api.reorderTabs(ids)}
        onReorderWorkspaces={(ids) => void api.reorderWorkspaces(ids)}
        onDeleteTab={(id) =>
          void api.deleteTab(id).then((r) => {
            if (r.ok) {
              forgetEditorTabs(id);
              clearComposerDraft(id);
            }
            else setNotice({ text: r.error, error: true });
          })
        }
        onCreateWorkspace={(name) =>
          void api.create(name).then(() => setView("chat"))
        }
        onRenameWorkspace={(id, name) => void api.update(id, { name })}
        onSetWorkspacePath={(id) =>
          void window.sudal.dialog.pickDirectory().then((dir) => {
            if (dir) void api.update(id, { path: dir });
          })
        }
        onClearWorkspacePath={(id) => void api.update(id, { path: "" })}
        onSwitchWorkspace={() => setSwitcher(true)}
        onSearch={() => setSearch(true)}
        onJumpAttention={() => jumpAttention(1)}
        creatingWorktrees={creatingWorktrees}
        onNewWorktreeIn={(wsId) => void newWorktreeIn(wsId)}
        onExportTab={(id) => void window.sudal.chat.exportMarkdown(id)}
        onSplitTab={openSplitTab}
        splitView={split}
      />

      <main className="flex min-w-0 flex-1 flex-col">
        {view === "chat" && (
          <>
            <div className="min-h-0 flex-1">
              {activeTab && activeWs ? (
                <div
                  ref={splitArea}
                  className="grid h-full min-h-0"
                  style={{
                    gridTemplateColumns: split ? `minmax(0, ${splitRatio}fr) 4px minmax(0, ${100 - splitRatio}fr)` : "minmax(0, 1fr)",
                    gridTemplateRows: paneCount > 2
                      ? `minmax(min(200px, 33%), ${rowRatio}fr) 4px minmax(min(200px, 33%), ${100 - rowRatio}fr)`
                      : "minmax(0, 1fr)",
                  }}
                  data-chat-split={split ? "on" : "off"}
                >
                  {/* 위치만 바뀐 탭의 ChatView, 스크롤, webview를 유지하려고 같은 부모 아래 DOM 순서를 고정한다. */}
                  {(split?.tabs ?? [solo ?? activeTab.id])
                    .slice()
                    .sort()
                    .map((id) => {
                      const t = model.tabs.find((x) => x.id === id);
                      const w = t ? model.workspaces.find((x) => x.id === t.workspaceId) : null;
                      if (!t || !w) return null;
                      const subagentRef = subagentTabs.find(ref => subagentTabId(ref) === t.id);
                      const pane = split?.tabs.indexOf(id) ?? 0;
                      const focused = !split || split.focusedId === id;
                      const activateThis = (event: React.SyntheticEvent) => {
                        if (event.target instanceof Element && event.target.closest("[data-unsplit]")) return;
                        focusVisiblePane(id);
                      };
                      return (
                        <div
                          key={id}
                          className="relative flex min-h-0 min-w-0 flex-col overflow-hidden"
                          style={{ gridColumn: pane % 2 === 0 ? 1 : 3, gridRow: pane >= 2 ? 3 : paneCount === 3 && pane === 1 ? "1 / -1" : 1 }}
                          onMouseDownCapture={split ? activateThis : undefined}
                          onFocusCapture={split ? activateThis : undefined}
                          data-chat-pane={CHAT_PANE_NAMES[pane]}
                          data-focused={focused ? "true" : "false"}
                        >
                          {split && focused && <div className="pointer-events-none absolute inset-x-0 top-0 z-20 h-0.5 bg-accent/60" />}
                          <PaneFocusContext.Provider value={focused}>
                          <PaneSplitContext.Provider value={split ? { index: pane, count: paneCount } : null}>
                          {subagentRef ? <SubagentHistory
                            tab={t}
                            reference={subagentRef}
                            source={sourceWs}
                            ws={ws}
                            showTabStrip={!split || pane === 0}
                            onActivateTab={tid => void api.activateTab(tid)}
                            onCloseTab={tid => void closeTab(tid)}
                            onNewTab={() => void newTab()}
                            onParent={tid => void openTab(tid)}
                            onSplitParent={openSplitTab}
                            canSplitParent={!split || canOpenSplit(split.tabs, subagentRef.parentTabId)}
                            onUnsplit={split ? () => unsplitPane(id) : undefined}
                          /> : <ChatView
                            tab={t}
                            workspace={w}
                            ws={sourceWs}
                            tabBarWs={ws}
                            focused={focused}
                            composerPredictions={composerPredictions}
                            showTabStrip={!split || pane === 0}
                            onUnsplit={split ? () => unsplitPane(id) : undefined}
                            onActivateTab={(tid) => void api.activateTab(tid)}
                            onCloseTab={(tid) => void closeTab(tid)}
                            onNewTab={() => void newTab()}
                            onOpenMcp={() => {
                              setSettingsSection("mcp");
                              setView("settings");
                            }}
                            onOpenSettings={(section) => {
                              setSettingsSection(section ?? "cli");
                              setView("settings");
                            }}
                            creatingWorktree={creatingWorktrees.has(w.id)}
                            onIsolate={() => void newWorktreeIn(w.id)}
                          />}
                          </PaneSplitContext.Provider>
                          </PaneFocusContext.Provider>
                        </div>
                      );
                    })}
                  {split && (
                    <div
                      onMouseDown={(e) => onSplitDrag(e, "width")}
                      onDoubleClick={() => setSplitRatio(50)}
                      className="z-10 cursor-col-resize bg-line/60 hover:bg-accent/40"
                      style={{ gridColumn: 2, gridRow: "1 / -1" }}
                      title={t("nav.empty.resizeHint")}
                      data-chat-split-resizer
                    />
                  )}
                  {paneCount > 2 && (
                    <div
                      onMouseDown={(e) => onSplitDrag(e, "height")}
                      onDoubleClick={() => setRowRatio(50)}
                      className="cursor-row-resize bg-line/60 hover:bg-accent/40"
                      style={{ gridColumn: paneCount === 3 ? 1 : "1 / -1", gridRow: 2 }}
                      title={t("nav.empty.resizeHeightHint")}
                      data-chat-row-resizer
                    />
                  )}
                </div>
              ) : (
                <EmptyState
                  hasWorkspace={model.workspaces.length > 0}
                  onAdd={() =>
                    void api
                      .create(t("nav.empty.newWorkspace"))
                      .then(() => setView("chat"))
                  }
                  onNew={() => void newTab()}
                />
              )}
            </div>
          </>
        )}
        {view === "settings" && (
          <SettingsView
            info={info}
            workspaces={model.workspaces.map((w) => ({ id: w.id, name: w.name }))}
            // MCP 상태는 Claude 가 실제로 도는 디렉토리 기준 — 활성 세션의 cwd 를 먼저, 없으면 워크스페이스 기본 경로.
            workspacePath={
              (sourceActiveTab && tabCwd(sourceWs.model, sourceActiveTab)) ||
              activeWs?.path ||
              model.tabs.find((t) => t.workspaceId === activeWs?.id && t.cwd)?.cwd ||
              null
            }
            section={settingsSection}
            onSection={setSettingsSection}
          />
        )}
        {view === "usage" && <UsageView />}
      </main>

      {(creatingWorktrees.size > 0 || notice) && (
        <div className="pointer-events-none absolute bottom-4 left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-2">
          {creatingWorktrees.size > 0 && (
            <div role="status" className="flex items-center gap-2 rounded-md border border-line bg-panel px-3 py-2 text-[12px] text-fg shadow-lg">
              <Icon name="refresh" size={12} className="shrink-0 motion-safe:animate-spin" />
              {t("repo.worktree.creatingSession")}
            </div>
          )}
          {notice && (
            <div
              className={`rounded-md border px-3 py-2 text-[12px] shadow-lg ${notice.error ? "border-err/40 bg-err-bg text-err" : "border-line bg-panel text-fg"}`}
              data-notice
            >
              {notice.text}
            </div>
          )}
        </div>
      )}
      {search && (
        <SearchPalette
          onClose={() => setSearch(false)}
          onPick={(tabId, blockId) => {
            setSearch(false);
            // 먼저 예약해 두면 그 탭의 MessageList 가 (이미 있든, 새로 마운트되든) 블록이 생기는 순간 이동한다.
            requestReveal(tabId, blockId);
            void openTab(tabId);
          }}
        />
      )}
      {switcher && (
        <WorkspaceSwitcher
          ws={ws}
          onClose={() => setSwitcher(false)}
          onPick={(id) => {
            setSwitcher(false);
            void api.createTab(id).then(() => setView("chat"));
          }}
          onAdd={(name) => {
            setSwitcher(false);
            void api
              .create(name || t("nav.empty.newWorkspace"))
              .then(() => setView("chat"));
          }}
          onRemove={(id) => void api.remove(id)}
        />
      )}
    </div>
  );
}

function EmptyState({
  hasWorkspace,
  onAdd,
  onNew,
}: {
  hasWorkspace: boolean;
  onAdd: () => void;
  onNew: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="drag flex h-full flex-col items-center justify-center gap-4 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-panel text-accent">
        <Icon name="folder" size={22} />
      </div>
      <div>
        <div className="text-[15px] font-semibold">
          {hasWorkspace ? t("nav.empty.noSessions") : t("nav.empty.addWorkspace")}
        </div>
        <p className="mt-1 text-muted">
          {hasWorkspace
            ? t("nav.empty.noSessionsHint")
            : t("nav.empty.addWorkspaceHint")}
        </p>
      </div>
      <button
        onClick={hasWorkspace ? onNew : onAdd}
        className="no-drag flex items-center gap-2 rounded-md bg-primary px-4 py-2 font-medium text-on-primary hover:bg-primary-hover"
      >
        <Icon name={hasWorkspace ? "edit" : "folder"} size={14} />
        {hasWorkspace ? t("nav.empty.newSession") : t("nav.empty.createWorkspace")}
      </button>
    </div>
  );
}
