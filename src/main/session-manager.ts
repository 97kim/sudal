// 탭(=세션) 관리. Map<tabId, Session>. 탭마다 AbortController, 이벤트 로그, 대기 중인 권한 요청을 든다.
// provider 어댑터는 이벤트만 흘리고, 이 매니저가 renderer 로 보내는 emit 을 소유한다.
// 동시 실행 상한(기본 4)을 넘으면 큐에 넣고 status=queued 로 알린다.

import type {
  ChatEvent,
  PermissionAnswer,
  PermissionPolicy,
  PermissionRequestEvent,
  SessionStatus,
  ForkPoint,
  TurnResultEvent,
} from "@shared/chat-events";
import { sameCwdOrNull } from "@shared/any-path";
import { readCodexAgentInput } from "@shared/codex-agents";
import { buildDedupeIndex, dropReplayedPrefix, indexEvent, type DedupeIndex, type ReplayCutStats } from "@shared/event-dedupe";
import { buildHandoff, estimateTokens, type Handoff } from "@shared/handoff";
import type { PendingPromptDto, Provider, ProviderRateLimitDto } from "@shared/ipc";
import type { SlashCommandDto } from "@shared/slash-commands";
import type { LiveBackgroundTask, TaskFinishedNote } from "@shared/bg-tasks";
import { storedImageError, type StoredChatImage } from "./chat-attachments";
import type { BackgroundTasksSource } from "./claude-adapter";
import { applyClaudePolicy, closeAllClaudeSessions, closeClaudeSession, interruptClaudeSession, runClaudeTurn, warmClaudeSession, type ClaudeRuntime } from "./claude-adapter";
import { applyCodexGoalSettings, applyCodexPolicy, closeAllCodexSessions, closeCodexSession, hasAmbientCodexTurn, interruptCodexSession, runCodexTurn, runCodexControl, steerCodexTurn, warmCodexSession, type CodexRuntime } from "./codex-adapter";
import { parseGoalAction, type CodexMode, type CodexGoal, type CodexControlCommand, type CodexControlResult } from "@shared/codex-controls";
import { applyAgyPolicy, closeAllAgySessions, closeAgySession, runAgyTurn, warmAgySession, type AgyRuntime } from "./agy-adapter";
import { randomUUID } from "node:crypto";
import { readJsonl } from "./jsonl-reader";
import { CompletionPreview } from "./completion-preview";
import { createHistoryReplay, type SessionHistoryPage } from "@shared/session-history";
import type { HistoryCheckpoint } from "./history-checkpoint";
import {
  isUsageLimitText,
  USAGE_LIMIT_MAX_RETRIES,
  usageLimitRetryAt,
} from "@shared/usage-limit";
import type { LimitWaitDto, QueueInfoDto } from "@shared/ipc";
import fs from "node:fs";
import path from "node:path";
import { CompanionMirror } from "./companion-mirror";
import { appMsg, MsgError, mt } from "./i18n";
import { staleRunEvents, trackStaleRuns } from "@shared/stale-runs";
import {
  TranscriptWatcher,
  findClaudeTranscript,
  findCodexRollout,
  mapClaudeHookLine,
  mapClaudeTranscriptLine,
  mapCodexRolloutLine,
  newMirrorState,
  readCodexRolloutMeta,
  type HookEvent,
} from "./transcript-mirror";
import { CodexApprovalDetector } from "./codex-approval";
import type { PersistedPrompt } from "./persistence";
import { AppServerError } from "./codex-app-server";

/** 세션을 누가 제어하는가. "terminal" 이면 CLI(TUI)가 pty 에서 돌고 앱은 기록 파일을 미러만 한다. */
export type SessionController = "app" | "terminal";

/** 터미널 모드에서 CLI 가 사용자 입력을 기다리는 상황. 지금은 권한 다이얼로그만 (Claude 훅으로 감지). */
export interface TerminalAttention {
  kind: "permission";
  tool: string;
  /** 사람이 읽을 한 줄 요약 (Bash 는 명령, 파일 툴은 경로). */
  summary: string;
  since: number;
}

export interface SessionConfig {
  codexMode?: CodexMode;
  provider: Provider;
  cwd: string | null;
  policy: PermissionPolicy;
  model?: string;
  effort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";
  sessionId?: string | null;
}

export interface SessionSnapshot {
  canSteer: boolean;
  canSteerQueued: boolean;
  codexMode?: CodexMode;
  codexGoal?: CodexGoal | null;
  tabId: string;
  provider: Provider;
  cwd: string | null;
  policy: PermissionPolicy;
  model?: string;
  effort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";
  status: SessionStatus;
  sessionId: string | null;
  /** provider 전환 후 아직 첫 메시지를 보내지 않아 요약이 대기 중이면 true. */
  handoffPending: boolean;
  startedAt: number | null;
  /** 지금 도는 턴이 실제로 시작된 시각(큐 대기 제외). 턴이 끝나면 null. */
  turnStartedAt: number | null;
  controller: SessionController;
  terminalAttention: TerminalAttention | null;
  /** controller=terminal 인데 앱이 띄운 CLI 가 아니라 통합 터미널에서 사용자가 직접 띄운 것이면 true(끊기 버튼 없음). */
  terminalExternal: boolean;
  pendingPrompts: PendingPromptDto[];
  limitWait: LimitWaitDto | null;
  /** status=queued 일 때 왜 기다리는지: 대기 순번, 진행 중 턴 수(승인 대기 포함)와 상한. */
  queueInfo: QueueInfoDto | null;
  /** 지금 도는 턴이 백그라운드 작업이 끝나 CLI 가 스스로 이어간 것이면 true. */
  ambientFromBg: boolean;
}

interface QueuedTurn {
  taskBasePrompt?: string;
  nativeAction?: "compact" | "review";
  text: string;
  prompt: string;
  images: StoredChatImage[];
}

/** 사용자가 턴 진행 중에 써 둔 다음 지시. 턴이 정상 종료되면 순서대로 자동 전송된다. */
/** 큐에 쌓인 프롬프트. 저장하는 모양과 같다. */
export type PendingPrompt = PersistedPrompt;

/** 현재 턴에서만 유효하다. 서버가 직접 시작한 목표 턴도 별개의 객체를 쓴다. */
interface CodexInput {
  mode: "starting" | "ready" | "queueOnly";
  pending: Set<string>;
}

interface DrainOptions {
  /** 오류 직후나 보류 상태에서는 사용자가 직접 선택한 항목만 보낸다. */
  confirmedId?: string;
}

interface Steering {
  id: string;
  discardOnFinish: boolean;
  drain?: DrainOptions;
}

interface Session {
  codexMode?: CodexMode;
  codexGoal?: CodexGoal | null;
  controlBusy?: boolean;
  tabId: string;
  provider: Provider;
  cwd: string | null;
  policy: PermissionPolicy;
  model?: string;
  effort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";
  status: SessionStatus;
  sessionId: string | null;
  abort: AbortController | null;
  /** 우리가 시작하지 않은 턴을 사용자가 끊었다. 뒤늦게 오는 이벤트가 상태를 다시 "도는 중" 으로 올리지 않게 한다. */
  ambientStopped: boolean;
  /** 백그라운드 작업이 끝났다는 알림을 받았다. 곧 CLI 가 그 결과를 들고 스스로 턴을 이어간다. */
  bgTaskFinished: boolean;
  /** 지금 도는 이어받은 턴이 그 백그라운드 결과 때문인가. 확실할 때만 true. */
  ambientFromBg: boolean;
  /** 우리가 시작하지 않은 쪽(백그라운드 하위 에이전트 등)이 권한을 묻기 직전 상태. 답한 뒤 이 상태로 돌린다. */
  ambientBeforePermission: SessionStatus | null;
  /** 그쪽 권한 콜백 중 아직 끝나지 않은 수. 한꺼번에 승인하면 답이 다 나간 뒤에도 콜백들이 차례로 "running" 을 보낸다. */
  ambientPermissionsOpen: number;
  pending: Map<string, (answer: PermissionAnswer) => void>;
  /** 대기 중인 권한 요청 본문(requestId → 이벤트). 교차 리뷰처럼 사람이 안 보는 탭을 main 이 대신 판정할 때 본다. */
  pendingReqs: Map<string, PermissionRequestEvent>;
  /** null 이면 아직 디스크에서 읽지 않았다 (lazy). */
  events: ChatEvent[] | null;
  completionPreview: CompletionPreview;
  historyRestored: boolean;
  historyGeneration: number;
  hasUser: boolean;
  agentToolIds: Set<string>;
  /** 이미 기록한 이벤트의 색인. events 를 읽을 때 같이 만든다. */
  dedupe: DedupeIndex | null;
  /** provider 전환 시 다음 프롬프트 앞에 붙일 요약. 한 번 쓰고 비운다. */
  handoffPrefix: string | null;
  startedAt: number | null;
  /** 지금 도는 턴이 실제로 시작된 시각(큐 대기 제외). 턴이 끝나면 null. */
  turnStartedAt: number | null;
  queued: QueuedTurn | null;
  /** 프롬프트 큐 (턴 진행 중 써 둔 다음 지시들). */
  promptQueue: PendingPrompt[];
  codexInput?: CodexInput;
  /** 응답이 올 때까지 그 항목을 수정·삭제하거나 다음 턴으로도 보내지 않는다. */
  steering?: Steering;
  /** 한도 도달로 실패한 턴의 재시도 예약. */
  limitWait: (LimitWaitDto & { turn: QueuedTurn; timer: ReturnType<typeof setTimeout> | null }) | null;
  /** 재시도 중인 턴의 누적 시도 횟수(재시도 시작 시 limitWait 에서 옮겨 둔다). */
  limitAttempts: number;
  controller: SessionController;
  /** 터미널 모드 동안 기록 파일을 tail 하는 워처. */
  mirror: TranscriptWatcher | null;
  /** 터미널 모드(Claude) 동안 훅 로그를 tail 하는 워처와 그 파일. */
  hookWatcher: TranscriptWatcher<HookEvent> | null;
  hookLog: string | null;
  attention: TerminalAttention | null;
  /** 터미널 모드(Codex) 동안 pty 출력에서 승인 프롬프트를 찾는 감지기. */
  codexApproval: CodexApprovalDetector | null;
  /** 통합 터미널(사용자 셸)에서 직접 띄운 CLI 가 세션을 잡고 있다: 앱이 띄운 게 아니라 끊을 수도, 훅을 걸 수도 없다. 기록 파일 미러만. */
  external: { pid: number; cwd: string; watch: ReturnType<typeof setInterval> | null; since: number } | null;
  /** Skill·Agent 카드가 열려 있는 동안 codex-companion 이 띄운 Codex 의 rollout 을 tail 해 카드에 흘린다(화면 전용). */
  companion: CompanionMirror | null;
}

/** 탭의 살아 있는 provider 프로세스(Claude·Codex)를 모두 내린다. */
function closeProviderSessions(tabId: string) {
  closeClaudeSession(tabId);
  closeCodexSession(tabId);
  closeAgySession(tabId);
}

export interface SessionStore {
  appendEvent(tabId: string, event: ChatEvent): void;
  readEvents(tabId: string): ChatEvent[];
  controlEventCursor?(tabId: string): () => ChatEvent[];
  iterateEvents?(tabId: string, offset?: number): Iterable<ChatEvent>;
  historyCheckpoint?(tabId: string): Promise<HistoryCheckpoint | null>;
  currentHistoryCheckpoint?(tabId: string): HistoryCheckpoint | null;
  resetThread(tabId: string): void;
  /** 프롬프트 큐 영속화(선택). 없으면 큐는 메모리에만 산다. */
  savePromptQueue?(tabId: string, items: PendingPrompt[]): boolean;
  loadPromptQueue?(tabId: string): PendingPrompt[];
  discardPromptImages?(tabId: string, images: StoredChatImage[]): void;
  /** 인계서 영속화(선택). 없으면 앱을 껐다 켤 때 맥락이 사라진다. */
  saveHandoffPrefix?(tabId: string, prefix: string | null): void;
  loadHandoffPrefix?(tabId: string): string | null;
}

export interface SessionManagerDeps {
  taskContext?(tabId: string, cwd: string): string;
  /** 돌고 있는 Codex 턴에 지시를 끼워 넣는다. 테스트에서 바꿔 끼운다(기본: codex-adapter 의 steerCodexTurn). */
  steerCodex?: typeof steerCodexTurn;
  emit(tabId: string, event: ChatEvent, completionPreview?: string): void;
  onResetSession?(tabId: string): void;
  /** tabId: 그 탭의 에이전트 프로세스에 자기 탭 id(SUDAL_TAB_ID)를 알려 준다. */
  claudeRuntime(tabId?: string): Promise<ClaudeRuntime>;
  codexRuntime(tabId?: string): Promise<CodexRuntime>;
  agyRuntime?(tabId?: string): Promise<AgyRuntime>;
  /** 이 폴더를 신뢰했나(묻지 않는다). 예열은 신뢰한 폴더에서만 한다. 없으면 신뢰한 것으로 본다. */
  folderTrusted?(cwd: string): Promise<boolean>;
  /** Claude 턴을 열기 전에 신뢰를 확인하고, 아직이면 사용자에게 묻는다. false 면 띄우지 않는다. */
  ensureFolderTrust?(tabId: string, cwd: string): Promise<boolean>;
  /** 설정의 "새 탭 기본 모델". provider 만 바꾸고 모델을 정하지 않았을 때 쓴다. */
  newTabModel?(provider: Provider): string | undefined;
  store?: SessionStore;
  /** 모르는 tabId 를 만났을 때 영속 모델에서 설정을 가져온다. */
  resolveConfig?(tabId: string): SessionConfig | null;
  /** 제목·sessionId·설정 변경을 영속 모델에 반영하도록 알린다. */
  onMeta?(
    tabId: string,
    patch: {
      title?: string;
      sessionId?: string | null;
      provider?: Provider;
      model?: string;
      effort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";
      codexMode?: CodexMode;
      policy?: PermissionPolicy;
      cwd?: string | null;
    },
  ): void;
  onStatus?(tabId: string, status: SessionStatus): void;
  maxConcurrent?: number;
  log?(tabId: string, line: string): void;
  /** 설정의 예열 스위치. false 면 warm() 은 아무것도 안 한다(턴은 정상 경로로 프로세스를 띄운다). */
  warmEnabled?(): boolean;
  /** Claude 턴 도중 알게 된 슬래시 커맨드 정보를 cwd 별 캐시에 반영한다. */
  onSlashCommands?(
    cwd: string,
    patch: { commands?: SlashCommandDto[]; terminal?: string[] },
  ): void;
  /** 턴 중 관측한 구독 한도(5시간/주간 창). */
  onRateLimit?(provider: Provider, limit: ProviderRateLimitDto): void;
  /** 백그라운드 작업 집합이 바뀌었다(턴 밖에서도 온다 — 턴이 끝난 뒤에도 도는 일이 있다). */
  onBackgroundTasks?(tabId: string, sessionId: string, tasks: LiveBackgroundTask[], source: BackgroundTasksSource): void;
  /** 백그라운드 작업 하나가 끝났다. */
  onTaskFinished?(tabId: string, note: TaskFinishedNote): void;
  /** provider 스트림이 끝났다(정상 종료·크래시·우리가 닫음). */
  onStreamEnded?(tabId: string, reason: string, expected: boolean): void;
  /** 터미널 모드: 이 탭의 pty 에 CLI 를 띄우고(spawn), 강제 종료(kill)한다. 종료는 terminalExited 로 알려 준다. */
  terminalCli?: {
    /** hookLog 가 있으면(Claude) CLI 에 훅을 주입해 그 파일로 이벤트를 남기게 한다. */
    spawn(
      tabId: string,
      provider: Provider,
      cwd: string,
      sessionId: string | null,
      isNew: boolean,
      hookLog: string | null,
    ): Promise<void>;
    kill(tabId: string): void;
  };
  /** 기록 파일 루트 (~/.claude/projects, ~/.codex/sessions). */
  transcriptRoots?: { claude: string; codex: string };
  /** 터미널 모드 훅 로그를 둘 디렉토리. 없으면 권한 대기 힌트를 끈다. */
  hookLogDir?: string;
  /** 컨트롤러 전환처럼 main 쪽에서 스냅샷이 바뀌었을 때 renderer 에 밀어 준다. */
  onSnapshot?(tabId: string, snapshot: SessionSnapshot): void;
}

const MAX_PROMPT_QUEUE = 20;

/**
 * Claude Code 가 cwd 에 대응시키는 projects/ 하위 디렉토리 이름(claude-agent-sdk 0.3.285 번들의 규칙):
 * 영숫자가 아닌 글자를 모두 - 로("C:\a\b" → "C--a-b"), 200자를 넘으면 앞 200자 + "-" + 경로 해시(36진수).
 */
export function claudeProjectDirName(p: string): string {
  const name = p.replace(/[^a-zA-Z0-9]/g, "-");
  if (name.length <= 200) return name;
  let h = 0;
  for (let i = 0; i < p.length; i++) h = ((h << 5) - h + p.charCodeAt(i)) | 0;
  return `${name.slice(0, 200)}-${Math.abs(h).toString(36)}`;
}

/**
 * cwd 의 Claude 기록 디렉토리 후보. 심링크·정규화 차이를 대비해 realpath 것도 함께 본다.
 * macOS 는 예전 규칙(/ 와 . 만 -)을 먼저 둔다 — 보통 경로는 두 규칙이 같고, 공백·한글 등이 든 경로만 실제 규칙 쪽이 더해진다.
 */
export function claudeProjectDirs(root: string, cwd: string, platform: NodeJS.Platform = process.platform, realpath: (p: string) => string = fs.realpathSync): string[] {
  const p = platform === "win32" ? path.win32 : path.posix;
  const keys = (x: string) => (platform === "win32" ? [claudeProjectDirName(x)] : [x.replace(/[\/.]/g, "-"), claudeProjectDirName(x)]);
  const names = keys(cwd);
  try {
    const real = realpath(cwd);
    if (real !== cwd) names.push(...keys(real));
  } catch {
    /* 없는 경로 */
  }
  return [...new Set(names)].map((n) => p.join(root, n));
}

/** 하위 에이전트를 띄우는 도구 — 이 카드가 열려 있는 동안 companion Codex 를 찾는다. */
const AGENT_TOOLS = new Set(["Skill", "Agent", "Task"]);

export const PROVIDER_LABEL: Record<Provider, string> = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
};

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  /** goal RPC가 돌아오기 전부터 자동 목표 실행의 자리를 예약한다. */
  private readonly goalStarts = new Set<Session>();
  private shuttingDown = false;
  private readonly queue: string[] = [];
  private maxConcurrent: number;

  constructor(private readonly deps: SessionManagerDeps) {
    this.maxConcurrent = Math.max(1, deps.maxConcurrent ?? 4);
  }

  /** 동시 실행 상한을 바꾼다. 올리면 기다리던 턴을 바로 시작하고, 내려도 진행 중인 턴은 그대로 둔다(새 시작만 막힘). */
  getMaxConcurrent(): number {
    return this.maxConcurrent;
  }

  /** 동시 작업 수에서 빼는 탭(오케스트레이션 코디네이터 — 인박스를 기다리는 동안 워커 자리를 막지 않게). */
  private exemptTabs = new Set<string>();
  setExemptTabs(ids: Iterable<string>): void {
    this.exemptTabs = new Set(ids);
    this.drain();
  }

  setMaxConcurrent(n: number): void {
    this.maxConcurrent = Math.max(1, Math.round(n));
    this.drain();
    this.broadcastQueued();
  }

  private queueInfo(tabId: string): QueueInfoDto | null {
    const i = this.queue.indexOf(tabId);
    if (i === -1) return null;
    let running = 0;
    let waitingPermission = 0;
    for (const s of this.sessions.values()) {
      if (s.status === "running") running += 1;
      else if (s.status === "waiting_permission") {
        running += 1;
        waitingPermission += 1;
      }
    }
    return { position: i + 1, running, max: this.maxConcurrent, waitingPermission };
  }

  /** 진행 중 수나 대기 순번이 바뀌면 기다리는 탭들의 표시를 갱신한다. */
  private broadcastQueued() {
    for (const tabId of this.queue) this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
  }

  ensure(tabId: string, defaults?: Partial<SessionConfig>): Session {
    let s = this.sessions.get(tabId);
    if (!s) {
      const resolved = this.deps.resolveConfig?.(tabId) ?? null;
      s = {
        tabId,
        provider: defaults?.provider ?? resolved?.provider ?? "claude",
        cwd: defaults?.cwd ?? resolved?.cwd ?? null,
        policy: defaults?.policy ?? resolved?.policy ?? "ask",
        model: defaults?.model ?? resolved?.model,
        effort: defaults?.effort ?? resolved?.effort,
        codexMode: defaults?.codexMode ?? resolved?.codexMode,
        status: "idle",
        sessionId: defaults?.sessionId ?? resolved?.sessionId ?? null,
        abort: null,
        ambientStopped: false,
        bgTaskFinished: false,
        ambientFromBg: false,
        ambientBeforePermission: null,
        ambientPermissionsOpen: 0,
        pending: new Map(),
        pendingReqs: new Map(),
        events: null,
        completionPreview: new CompletionPreview(),
        historyRestored: false,
        historyGeneration: 0,
        hasUser: false,
        agentToolIds: new Set(),
        dedupe: null,
        // 전환·압축 때 만든 인계서. 다음 메시지에 실려 나가기 전에 앱이 꺼졌으면 디스크에서 되살린다.
        handoffPrefix: this.deps.store?.loadHandoffPrefix?.(tabId) ?? null,
        startedAt: null,
        turnStartedAt: null,
        queued: null,
        // 지난 실행(또는 닫았던 탭)에서 남은 대기 지시를 복원한다. 자동으로 보내지는 않고, 다음 턴이 끝나거나 "지금 보내기" 로 나간다.
        promptQueue: this.deps.store?.loadPromptQueue?.(tabId) ?? [],
        limitWait: null,
        limitAttempts: 0,
        controller: "app",
        mirror: null,
        hookWatcher: null,
        hookLog: null,
        attention: null,
        codexApproval: null,
        external: null,
        companion: null,
      };
      this.sessions.set(tabId, s);
    }
    return s;
  }

  /** 한도 대기 중이면 다시 시도할 시각(모르면 null), 아니면 undefined. snapshot 과 달리 세션을 새로 만들지 않는다. */
  limitUntil(tabId: string): number | null | undefined {
    const w = this.sessions.get(tabId)?.limitWait;
    return w ? w.until : undefined;
  }

  snapshot(tabId: string): SessionSnapshot {
    return this.sessionSnapshot(this.ensure(tabId));
  }

  private sessionSnapshot(s: Session): SessionSnapshot {
    const { tabId } = s;
    return {
      tabId,
      provider: s.provider,
      cwd: s.cwd,
      policy: s.policy,
      model: s.model,
      effort: s.effort,
      ...(s.codexMode ? { codexMode: s.codexMode } : {}),
      ...(s.codexGoal !== undefined ? { codexGoal: s.codexGoal } : {}),
      status: s.status,
      sessionId: s.sessionId,
      handoffPending: s.handoffPrefix !== null,
      startedAt: s.startedAt,
      turnStartedAt: s.turnStartedAt,
      controller: s.controller,
      terminalAttention: s.attention,
      terminalExternal: s.external !== null,
      canSteer: this.canAutoSteer(s),
      canSteerQueued: this.canSteer(s) && s.codexInput?.mode === "ready" && !s.steering,
      pendingPrompts: s.promptQueue.map((p) => ({
        id: p.id, text: p.text, hasImages: p.images.length > 0,
        ...(this.isSending(s, p.id) ? { sending: true } : p.hold ? { hold: p.hold } : {}),
      })),
      limitWait: s.limitWait
        ? { until: s.limitWait.until, attempts: s.limitWait.attempts, message: s.limitWait.message }
        : null,
      queueInfo: s.status === "queued" ? this.queueInfo(tabId) : null,
      ambientFromBg: s.ambientFromBg,
    };
  }

  // ===== 사용 한도 도달 → 자동 재시도 =====

  /**
   * 턴이 한도 오류로 끝났다: 그 턴을 보관하고 리셋 시각에 다시 보낸다(사용자 메시지는 다시 기록하지 않음).
   * 리셋 시각을 모르면 예약 없이 배너만 띄운다(수동 재시도). 상한을 넘으면 예약하지 않는다.
   */
  private scheduleLimitRetry(s: Session, turn: QueuedTurn, message: string, rejectedResetsAt: number | null) {
    const attempts = (s.limitWait?.attempts ?? 0) + 1;
    this.clearLimitTimer(s);
    const until = attempts <= USAGE_LIMIT_MAX_RETRIES ? usageLimitRetryAt(message, rejectedResetsAt, Date.now()) : null;
    const tabId = s.tabId;
    s.limitWait = {
      until,
      attempts,
      message: message.split("\n")[0].slice(0, 200),
      turn,
      timer: until ? setTimeout(() => this.limitRetryNow(tabId), until - Date.now() + 5_000) : null,
    };
    this.record(s, {
      type: "error",
      ts: Date.now(),
      fatal: false,
      ...(until
        ? appMsg("session.msg.limit.retryAt", { until, attempts })
        : attempts > USAGE_LIMIT_MAX_RETRIES
          ? appMsg("session.msg.limit.gaveUp", { max: USAGE_LIMIT_MAX_RETRIES })
          : appMsg("session.msg.limit.unknownReset")),
    });
    this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
  }

  private clearLimitTimer(s: Session) {
    if (s.limitWait?.timer) clearTimeout(s.limitWait.timer);
    if (s.limitWait) s.limitWait.timer = null;
  }

  /** 지금 바로 다시 시도 (예약 시각 전이라도). 실행 중이면 무시. */
  limitRetryNow(tabId: string): SessionSnapshot {
    const s = this.sessions.get(tabId);
    if (!s) return this.snapshot(tabId);
    const wait = s.limitWait;
    if (!wait) return this.snapshot(tabId);
    this.clearLimitTimer(s);
    if (this.isBusy(tabId) || s.controller !== "app") {
      // 지금은 보낼 수 없다(다른 턴 실행 중·터미널 모드): 타이머를 짧게 다시 걸어 놓친 채로 남지 않게 한다.
      wait.timer = setTimeout(() => this.limitRetryNow(tabId), 30_000);
      return this.snapshot(tabId);
    }
    // attempts 는 다음 실패 때 이어 세도록 옮겨 두고, limitWait 는 지운다(실패하면 scheduleLimitRetry 가 다시 만든다).
    s.limitAttempts = wait.attempts;
    s.limitWait = null;
    s.queued = wait.turn;
    this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
    // 동시 실행 상한은 일반 전송과 같이 지킨다(예외 탭은 바로 시작).
    if (!this.canStart(tabId)) {
      this.queue.push(tabId);
      this.setStatus(s, "queued");
    } else this.start(s);
    return this.snapshot(tabId);
  }

  limitCancel(tabId: string): SessionSnapshot {
    const s = this.sessions.get(tabId);
    if (!s) return this.snapshot(tabId);
    if (s.limitWait) {
      this.clearLimitTimer(s);
      s.limitWait = null;
      s.limitAttempts = 0;
      this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
    }
    return this.snapshot(tabId);
  }

  // ===== 프롬프트 큐 =====

  private canSteer(s: Session): boolean {
    return s.provider === "codex" && s.controller === "app" && !s.limitWait && !s.abort?.signal.aborted &&
      !!s.codexInput && s.codexInput.mode !== "queueOnly" && (s.status === "running" || s.status === "waiting_permission");
  }

  private isSending(s: Session, id: string): boolean {
    return s.steering?.id === id || !!s.codexInput?.pending.has(id);
  }

  private canAutoSteer(s: Session): boolean {
    // 앞선 턴에서 밀린 입력창 지시는 추월하지 않는다. 예약 작업과 명시적으로 보류된 건은 별도다.
    return this.canSteer(s) && !s.promptQueue.some(p => p.codexFollowUp && !p.hold && !this.isSending(s, p.id));
  }

  /** 디렉터리나 제공자가 달라지면 이전 지시를 새 환경에서 자동 실행하지 않는다. */
  private pauseCodexInput(s: Session) {
    if (s.provider !== "codex") return;
    s.codexInput = undefined;
    s.steering = undefined;
    if (!s.promptQueue.length) return;
    // 예약 작업도 원래 폴더와 제공자에서 실행하도록 대기하던 지시다.
    for (const p of s.promptQueue) p.hold = "contextChanged";
    this.persistQueue(s);
  }

  /** 턴 ID를 기다리거나 연달아 보낸 경우에도 한 건씩, 입력 순서대로 전달한다. */
  private steerNext(s: Session) {
    const input = s.codexInput;
    if (!input?.pending.size || s.steering || input.mode !== "ready" || !this.canSteer(s) ||
        this.shuttingDown || this.sessions.get(s.tabId) !== s) return;
    const next = s.promptQueue.find(p => p.codexFollowUp && !p.hold);
    if (next && input.pending.has(next.id)) void this.queueSteer(s.tabId, next.id);
    else input.pending.clear();
  }

  queueRemove(tabId: string, id: string): SessionSnapshot {
    const s = this.ensure(tabId);
    if (this.isSending(s, id)) return this.snapshot(tabId);
    const index = s.promptQueue.findIndex(p => p.id === id);
    if (index !== -1) {
      const [removed] = s.promptQueue.splice(index, 1);
      this.persistQueue(s, removed.images);
      this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
    }
    return this.snapshot(tabId);
  }

  queueUpdate(tabId: string, id: string, text: string): SessionSnapshot {
    const s = this.ensure(tabId);
    if (this.isSending(s, id)) return this.snapshot(tabId);
    const p = s.promptQueue.find((x) => x.id === id);
    if (p) {
      p.text = text;
      if (p.userEvent.type === "user_message") p.userEvent = { ...p.userEvent, text };
      this.persistQueue(s);
      this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
    }
    return this.snapshot(tabId);
  }

  /**
   * 예열: 탭이 활성화되거나 cwd 가 정해졌을 때 Claude 프로세스를 미리 띄워 첫 턴도 웜으로 시작하게 한다.
   * Claude·앱 제어·cwd 있음·턴 없음일 때만. 실패는 조용히 로그만(다음 턴이 정상 경로로 다시 띄운다).
   */
  async warm(tabId: string): Promise<void> {
    if (this.deps.warmEnabled && !this.deps.warmEnabled()) return;
    const s = this.ensure(tabId);
    if (!s.cwd || s.controller !== "app" || this.isBusy(tabId) || s.steering) return;
    const req = {
      sessionKey: tabId,
      cwd: s.cwd,
      sessionId: s.sessionId,
      policy: s.policy,
      model: s.model,
      effort: s.effort,
      log: (line: string) => this.deps.log?.(tabId, line),
      onGoalChanged: (goal: CodexGoal | null) => this.codexGoalChanged(s, goal),
      onBackgroundTasks: (sessionId: string, tasks: LiveBackgroundTask[], source: BackgroundTasksSource) => this.deps.onBackgroundTasks?.(tabId, sessionId, tasks, source),
      onTaskFinished: (note: TaskFinishedNote) => {
        this.ensure(tabId).bgTaskFinished = true;
        this.deps.onTaskFinished?.(tabId, note);
      },
      onStreamEnded: (reason: string, expected: boolean) => this.deps.onStreamEnded?.(tabId, reason, expected),
      onAmbientEvent: (event: ChatEvent) => this.ambientEvent(tabId, event),
      requestAmbientPermission: (req: PermissionRequestEvent) => this.waitPermission(this.ensure(tabId), req, new AbortController().signal),
    };
    try {
      if (s.provider === "claude") {
        if (this.deps.folderTrusted && !(await this.deps.folderTrusted(s.cwd))) return;
        const r = await warmClaudeSession(await this.deps.claudeRuntime(tabId), req);
        if (r === "opened") this.deps.log?.(tabId, "[claude] 예열 시작");
      } else if (s.provider === "agy") {
        if (!this.deps.agyRuntime) return;
        const r = await warmAgySession(await this.deps.agyRuntime(tabId), req);
        if (r === "opened") this.deps.log?.(tabId, "[agy] 예열 시작");
      } else {
        const runtime = await this.deps.codexRuntime(tabId);
        if (this.shuttingDown || this.sessions.get(tabId) !== s || s.provider !== "codex" || s.cwd !== req.cwd || s.controller !== "app") return;
        const r = await warmCodexSession(runtime, req);
        if (r === "opened") this.deps.log?.(tabId, "[codex] 예열 시작");
      }
    } catch (e) {
      this.deps.log?.(tabId, `[${s.provider}] 예열 실패: ${describeError(e)}`);
    }
  }

  /**
   * Codex 가 작업 중일 때 대기열의 지시 하나를 돌고 있는 턴에 바로 끼워 넣는다(turn/steer).
   * 성공하면 대기열에서 빼고 사용자 메시지로 남긴다. 실패하면(그새 턴이 끝났거나 끼워 넣을 수 없는 턴) 대기열에 그대로 둔다.
   */
  async queueSteer(tabId: string, id: string): Promise<{ ok: true; snapshot: SessionSnapshot } | { ok: false; error: string; snapshot: SessionSnapshot }> {
    const s = this.ensure(tabId);
    const p = s.promptQueue.find((x) => x.id === id);
    const fail = (error: string) => ({ ok: false as const, error, snapshot: this.sessionSnapshot(this.sessions.get(tabId) ?? s) });
    if (!p) return fail(mt("session.error.queueMissing"));
    const input = s.codexInput;
    if (!this.canSteer(s) || input?.mode !== "ready")
      return fail(mt("session.error.steerCodexOnly"));
    if (s.steering) return fail(mt("session.error.steerBusy"));
    const imageError = storedImageError(p.images, s.provider);
    if (imageError) return fail(imageError);
    const previousHold = p.hold;
    const steering: Steering = { id, discardOnFinish: false };
    s.steering = steering;
    // 승인 전에 탭이나 앱이 닫혀도 복원된 요청을 무조건 재실행하지 않는다.
    p.hold = "unconfirmed";
    this.persistQueue(s);
    let error: string | undefined;
    let uncertain = false;
    try {
      await (this.deps.steerCodex ?? steerCodexTurn)(tabId, p.text, p.images);
    } catch (e) {
      // 시간 초과나 프로세스 종료는 서버가 지시를 거절했다는 뜻이 아니다.
      uncertain = e instanceof AppServerError;
      error = describeError(e);
    }
    // 중단·초기화·전환이 이 요청의 소유권을 끊었다. 뒤늦은 성공도 새 대화에 기록하지 않는다.
    if (this.sessions.get(tabId) !== s || s.steering !== steering) {
      if (steering.discardOnFinish) this.deps.store?.discardPromptImages?.(tabId, p.images);
      return fail(mt("session.error.queueMissing"));
    }
    s.steering = undefined;
    const automatic = input.pending.delete(id);
    if (error === undefined) {
      s.promptQueue = s.promptQueue.filter((x) => x.id !== id);
      this.record(s, { ...p.userEvent, ts: Date.now() });
    } else {
      if (!uncertain) p.hold = previousHold;
      if (automatic && s.codexInput === input) {
        input.mode = "queueOnly";
        input.pending.clear();
      }
    }
    this.persistQueue(s);
    this.steerNext(s);
    this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
    if (steering.drain) this.drainPending(s, steering.drain);
    return error === undefined ? { ok: true, snapshot: this.snapshot(tabId) } : fail(error);
  }

  /** 세션이 놀고 있을 때(복원됐거나 오류로 끝난 뒤) 큐 맨 앞을 지금 보낸다. 진행 중이면 아무것도 안 한다. */
  queueSendNext(tabId: string, expectedId?: string): SessionSnapshot {
    const s = this.ensure(tabId);
    // 사용자가 직접 누른 것이므로 오류로 멈춘 상태에서도 보낸다(자동 drain 은 정상 종료 뒤에만).
    const first = s.promptQueue.find(p => !this.isSending(s, p.id));
    if (!first || (expectedId !== undefined && first.id !== expectedId)) return this.snapshot(tabId);
    this.drainPending(s, { confirmedId: first.id });
    return this.snapshot(tabId);
  }

  /** 인계서는 만드는 데 턴 하나가 드는 글이다 — 메모리와 디스크를 같이 움직인다. */
  private setHandoffPrefix(s: Session, prefix: string | null) {
    s.handoffPrefix = prefix;
    this.deps.store?.saveHandoffPrefix?.(s.tabId, prefix);
  }

  private persistQueue(s: Session, discarded: StoredChatImage[] = []) {
    const store = this.deps.store;
    const saved = store?.savePromptQueue?.(s.tabId, s.promptQueue) ?? false;
    if (saved && discarded.length) {
      const remaining = new Set(s.promptQueue.flatMap(p => p.images.map(image => image.filePath)));
      store?.discardPromptImages?.(s.tabId, discarded.filter(image => !remaining.has(image.filePath)));
    }
    return saved;
  }

  /** 정상 종료 뒤에는 자동으로, 오류 뒤에는 "지금 보내기"를 누른 경우에만 큐 맨 앞을 보낸다. */
  private drainPending(s: Session, opts: DrainOptions = {}) {
    // release() 로 내려간 세션 객체(탭 닫기·삭제)는 더 이상 이 매니저의 것이 아니다 — 큐를 소비하지 않고 디스크에 남긴다.
    if (this.sessions.get(s.tabId) !== s) return;
    const manual = opts.confirmedId !== undefined;
    const restable = s.status === "idle" || (manual && s.status === "error");
    if (this.shuttingDown || s.controlBusy || s.controller !== "app" || s.limitWait || !restable || s.promptQueue.length === 0 || this.isBusy(s.tabId)) return;
    // 턴이 먼저 끝나면 승인 여부가 정해진 뒤 한 번만 보낸다. 거절돼도 큐에 갇히지 않는다.
    if (s.steering) {
      // 확인을 기다리는 사이에 사용자가 앞 항목을 삭제하고 다음 항목을 다시 선택할 수 있다.
      if (manual || !s.steering.drain) s.steering.drain = opts;
      return;
    }
    const next = s.promptQueue[0];
    if ((next.hold || s.status === "error") && opts.confirmedId !== next.id) return;
    const imageError = storedImageError(next.images, s.provider);
    if (imageError) {
      this.record(s, {
        type: "error",
        ts: Date.now(),
        fatal: false,
        ...appMsg("session.msg.queueSendFailed", { detail: imageError, text: next.text.slice(0, 200) }),
      });
      return;
    }
    s.promptQueue.shift();
    const removed = this.persistQueue(s);
    const generation = s.historyGeneration;
    this.deps.onSnapshot?.(s.tabId, this.snapshot(s.tabId));
    void this.send(s.tabId, next.text, next.images, { ...next.userEvent, ts: Date.now() }).then((r) => {
      // 보낼 수 없었으면(작업 경로 없음 등) 조용히 버리지 않고 남긴다.
      if (!r.ok) {
        if (this.sessions.get(s.tabId) !== s || s.historyGeneration !== generation) {
          if (removed) this.deps.store?.discardPromptImages?.(s.tabId, next.images);
          return;
        }
        this.persistQueue(s, next.images);
        this.record(s, {
          type: "error",
          ts: Date.now(),
          fatal: false,
          ...appMsg("session.msg.queueSendFailed", { detail: r.error, text: next.text.slice(0, 200) }),
        });
      }
    });
  }

  // ===== 터미널 모드 (하이브리드): 같은 세션 id 를 앱과 CLI 가 번갈아 잡는다 =====

  /**
   * 세션 제어를 터미널로 넘긴다. Claude 는 세션 id 가 없으면 지금 만들어 --session-id 로 넘기고(나중에 SDK resume 가능),
   * Codex 는 새 세션이면 rollout 파일이 생긴 뒤 그 id 를 가져온다. 기록 파일 미러는 CLI 가 종료될 때까지 돈다.
   */
  async attachTerminal(
    tabId: string,
  ): Promise<
    { ok: true; snapshot: SessionSnapshot } | { ok: false; error: string }
  > {
    const s = this.ensure(tabId);
    if (s.provider === "agy") return { ok: false, error: mt("session.error.agyTerminalUnsupported") };
    if (s.controller === "terminal")
      return { ok: true, snapshot: this.snapshot(tabId) };
    if (this.isBusy(tabId) || s.steering)
      return {
        ok: false,
        error: mt("session.error.terminalAfterTurn"),
      };
    if (!s.cwd) return { ok: false, error: mt("session.error.cwdFirst") };
    if (!this.deps.terminalCli)
      return { ok: false, error: mt("session.error.terminalUnavailable") };
    // 같은 세션 id 에 앱의 SDK 프로세스와 CLI 가 동시에 붙으면 안 된다 — 살아 있던 프로세스를 먼저 내린다.
    closeProviderSessions(tabId);
    const isNew = !s.sessionId;
    if (s.provider === "claude" && !s.sessionId) {
      s.sessionId = randomUUID();
      this.deps.onMeta?.(tabId, { sessionId: s.sessionId });
    }
    s.controller = "terminal";
    this.setHandoffPrefix(s, null);
    // 터미널이 세션을 잡는 동안 앱의 자동 재시도는 의미가 없다 — 예약을 지운다(큐는 돌아오면 이어 간다).
    if (s.limitWait) {
      this.clearLimitTimer(s);
      s.limitWait = null;
      s.limitAttempts = 0;
    }
    s.hookLog = this.prepareHookLog(s);
    this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
    try {
      await this.deps.terminalCli.spawn(
        tabId,
        s.provider,
        s.cwd,
        s.sessionId,
        isNew,
        s.hookLog,
      );
    } catch (e) {
      s.controller = "app";
      this.stopHookWatcher(s);
      this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
      return { ok: false, error: describeError(e) };
    }
    this.startMirror(s, isNew);
    this.startHookWatcher(s);
    return { ok: true, snapshot: this.snapshot(tabId) };
  }

  /** Claude 만: 세션 id 이름의 빈 훅 로그를 만든다. id 가 파일 이름으로 안전한 형식(UUID 등)이 아니면 힌트를 끈다. */
  private prepareHookLog(s: Session): string | null {
    const dir = this.deps.hookLogDir;
    if (!dir || s.provider !== "claude" || !s.sessionId) return null;
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(s.sessionId)) return null;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${s.sessionId}.jsonl`);
      fs.writeFileSync(file, "");
      return file;
    } catch {
      return null;
    }
  }

  private startHookWatcher(s: Session) {
    if (!s.hookLog) return;
    // 돌던 워처만 놓는다. stopHookWatcher 는 훅 로그 파일까지 지우므로 여기서 부르면
    // 방금 만들어 둔 로그가 사라져 권한 대기·세션 전환 신호가 영영 오지 않는다.
    s.hookWatcher?.stop();
    s.hookWatcher = null;
    const tabId = s.tabId;
    s.hookWatcher = new TranscriptWatcher<HookEvent>({
      resolveFile: () => s.hookLog,
      map: (line) => mapClaudeHookLine(line),
      skipExisting: false,
      intervalMs: 400,
      onEvents: (events) => {
        const cur = this.sessions.get(tabId);
        if (!cur || cur.controller !== "terminal") return;
        for (const e of events) this.applyHookEvent(cur, e);
      },
    });
    s.hookWatcher.start();
  }

  private applyHookEvent(s: Session, e: HookEvent) {
    if (e.type === "permission_request") {
      this.setAttention(s, {
        kind: "permission",
        tool: e.tool,
        summary: summarizeToolInput(e.tool, e.input),
        since: e.ts,
      });
    } else if (e.type === "tool_done") {
      // 같은 툴이 끝났을 때만 (병렬로 돌던 다른 툴의 종료가 대기 표시를 지우지 않게)
      if (s.attention && s.attention.tool === e.tool) this.setAttention(s, null);
    } else if (e.type === "stop") {
      this.setAttention(s, null);
    } else if (e.type === "session") {
      // TUI 안에서 /resume 등으로 다른 세션에 갈아탔다: 그 세션의 지금까지 대화를 채팅에 불러오고, 그 뒤부터 미러를 이어 간다.
      if (s.provider !== "claude" || e.sessionId === s.sessionId) return;
      const roots = this.deps.transcriptRoots;
      const file =
        e.transcriptPath && fs.existsSync(e.transcriptPath) ? e.transcriptPath : roots ? findClaudeTranscript(roots.claude, e.sessionId) : null;
      this.switchToTranscript(s, e.sessionId, file, e.ts);
    }
  }

  /**
   * 세션을 갈아탄다(TUI 의 /resume, 통합 터미널에서 직접 띄운 CLI 등): 그 세션의 지금까지 기록을 채팅에 불러오고,
   * 안내 한 줄을 사이에 두고, 미러는 읽은 바이트 뒤부터 잇는다. 이 탭의 기존 기록은 지우지 않는다. 탭의 세션 id 는 새 것으로.
   */
  private switchToTranscript(s: Session, sessionId: string, file: string | null, ts: number) {
    s.mirror?.stop();
    s.mirror = null;
    const history = file ? this.readTranscript(file, s.provider) : { events: [], bytes: 0 };
    // 재개처럼 "같은 대화인데 id 만 새로 붙은" 경우가 있다. 이미 가진 것을 빼고 새로 생긴 뒷부분만 받는다.
    const cutStats: ReplayCutStats = { keyed: 0, known: 0, cut: 0, firstMissAt: -1, knownAfterMiss: 0 };
    const fresh = dropReplayedPrefix(this.dedupeIndex(s), history.events, cutStats);
    // 자르기가 첫 미스에서 멈췄는데 그 뒤로도 이미 가진 것이 더 있었다 = 되풀이인데 못 잘랐다.
    // 그만큼이 화면에 한 벌 더 쌓인다. 실측(스레드 20개)에서는 자르기 도입 뒤의 사례가 아직 없어,
    // 짐작으로 열쇠를 늘리기 전에 실제로 생기는지부터 남겨 둔다.
    if (cutStats.knownAfterMiss > 0)
      this.deps.log?.(
        s.tabId,
        `[dedupe] 되풀이를 다 자르지 못했습니다 — 열쇠 ${cutStats.keyed}건 중 아는 것 ${cutStats.known}건, ` +
          `잘라 낸 것 ${cutStats.cut}건, ${cutStats.firstMissAt}번째에서 멈춘 뒤 아는 것이 ${cutStats.knownAfterMiss}건 더 있었습니다`,
      );
    const turns = fresh.filter((h) => h.type === "user_message").length;
    s.sessionId = sessionId;
    this.deps.onMeta?.(s.tabId, { sessionId });
    this.record(s, {
      type: "error",
      ts,
      fatal: false,
      ...appMsg(turns > 0 ? "session.msg.switched.withTurns" : "session.msg.switched.noTurns", { id: sessionId.slice(0, 8), count: turns }),
    });
    for (const h of fresh) this.record(s, h);
    this.record(s, { type: "session", ts, sessionId, provider: s.provider });
    this.startMirror(s, false, file, file ? history.bytes : null);
    this.deps.onSnapshot?.(s.tabId, this.snapshot(s.tabId));
  }

  // ===== 통합 터미널에서 직접 띄운 CLI =====

  /**
   * 사용자 셸(통합 터미널)에서 claude/codex 가 떴다. 탭이 놀고 있고 provider 가 맞으면 터미널 모드(외부)로 들어가
   * 그 CLI 가 쓰는 기록 파일을 찾아 미러한다. 어느 파일인지는 모르므로 "감지 이후에 바뀐 가장 최근 파일" 을 따라간다
   * (/resume 으로 옛 세션을 이어도 첫 프롬프트부터 그 파일이 바뀐다). 파일이 바뀌면 그 세션의 이전 대화를 불러온다.
   */
  externalCliStarted(tabId: string, provider: Provider, cwd: string, pid: number, resumeId: string | null = null): void {
    // agy 기록 동기화는 아직 없다. Claude/Codex 기록을 잘못 붙이지 않는다.
    if (provider === "agy") return;
    const s = this.ensure(tabId);
    if (s.controller !== "app" || this.isBusy(tabId) || s.steering || s.external) return;
    if (s.provider !== provider) {
      // 조용히 넘기면 "터미널에서 띄웠는데 채팅에 아무것도 안 뜬다" 로 보인다 — 이유를 채팅에 남긴다.
      this.record(s, {
        type: "error",
        ts: Date.now(),
        fatal: false,
        ...appMsg("session.msg.providerMismatch", { launched: PROVIDER_LABEL[provider], current: PROVIDER_LABEL[s.provider] }),
      });
      return;
    }
    const roots0 = this.deps.transcriptRoots;
    if (!roots0) return;
    closeProviderSessions(tabId); // 같은 세션에 앱 프로세스와 CLI 가 같이 붙지 않게
    if (s.limitWait) {
      this.clearLimitTimer(s);
      s.limitWait = null;
      s.limitAttempts = 0;
    }
    s.controller = "terminal";
    this.setHandoffPrefix(s, null);
    s.external = { pid, cwd, watch: null, since: Date.now() - 2000 };
    this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
    // 명령에 세션 id 가 있으면(`codex resume <id>`) 바로 그 세션을 붙인다 —
    // 첫 턴을 보내기 전에는 기록 파일이 그대로라 "최근에 바뀐 파일" 로는 찾을 수 없다.
    if (resumeId) {
      const file =
        provider === "codex" ? findCodexRollout(roots0.codex, { sessionId: resumeId }) : findClaudeTranscript(roots0.claude, resumeId);
      if (!file) this.deps.log?.(tabId, `[external] resume 세션 ${resumeId} 의 기록 파일을 찾지 못했습니다`);
      else if (resumeId !== s.sessionId) this.switchToTranscript(s, resumeId, file, Date.now());
      // 이 탭이 이미 붙어 있던 세션을 터미널에서 그대로 이어받았다: 대화는 화면에 있으니 다시 불러오지 않고 뒤만 잇는다.
      // 아래 tick 은 같은 세션이면 넘기므로, 여기서 켜지 않으면 미러가 영영 시작되지 않는다.
      else this.startMirror(s, false, file, null);
    }
    const tick = () => {
      const cur = this.sessions.get(tabId);
      if (!cur || cur.external === null) return;
      const found = this.newestTranscriptSince(cur.provider, cur.external.cwd, cur.external.since);
      if (!found || found.sessionId === cur.sessionId) return;
      this.switchToTranscript(cur, found.sessionId, found.file, Date.now());
    };
    s.external.watch = setInterval(tick, 1000);
    tick();
  }

  /** 그 CLI 프로세스가 끝났다(또는 셸이 닫혔다): 제어를 앱으로 돌린다. 세션 id 는 그대로 — 채팅에서 이어 보내면 그 세션이 계속된다. */
  externalCliExited(tabId: string): void {
    const s = this.sessions.get(tabId);
    if (!s || !s.external) return;
    if (s.external.watch) clearInterval(s.external.watch);
    // 1초 간격 확인 사이에 기록 파일이 생기고 CLI 가 끝났을 수 있다 — 감시를 끄기 전에 한 번 더 본다
    const found = this.newestTranscriptSince(s.provider, s.external.cwd, s.external.since);
    if (found && found.sessionId !== s.sessionId) this.switchToTranscript(s, found.sessionId, found.file, Date.now());
    s.external = null;
    s.mirror?.stop();
    s.mirror = null;
    s.attention = null;
    s.controller = "app";
    this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
    this.deps.onStatus?.(tabId, s.status);
    this.drainPending(s);
  }

  /** 감지 시각 이후에 쓰인 가장 최근 기록 파일. Claude 는 cwd 의 프로젝트 디렉토리, Codex 는 rollout 탐색. */
  private newestTranscriptSince(provider: Provider, cwd: string, since: number): { sessionId: string; file: string } | null {
    const roots = this.deps.transcriptRoots;
    if (!roots) return null;
    if (provider === "codex") {
      const file = findCodexRollout(roots.codex, { cwd, after: since });
      const id = file ? readCodexRolloutMeta(file)?.sessionId : null;
      return file && id ? { sessionId: id, file } : null;
    }
    let best: { sessionId: string; file: string; mtime: number } | null = null;
    for (const dir of claudeProjectDirs(roots.claude, cwd)) {
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const n of names) {
        if (!n.endsWith(".jsonl")) continue;
        const file = path.join(dir, n);
        let mtime: number;
        try {
          mtime = fs.statSync(file).mtimeMs;
        } catch {
          continue;
        }
        if (mtime < since) continue;
        if (!best || mtime > best.mtime) best = { sessionId: n.slice(0, -6), file, mtime };
      }
    }
    return best ? { sessionId: best.sessionId, file: best.file } : null;
  }

  /** 기록 파일 전체를 채팅 이벤트로 바꾼다. bytes 는 읽은 길이 — 미러가 그 뒤부터 잇게. */
  private readTranscript(file: string, provider: Provider): { events: ChatEvent[]; bytes: number } {
    const state = newMirrorState();
    const map = provider === "codex" ? mapCodexRolloutLine : mapClaudeTranscriptLine;
    const events: ChatEvent[] = [];
    let bytes = 0;
    try {
      for (const entry of readJsonl(file, false)) {
        bytes = entry.end;
        if (entry.line.trim()) events.push(...map(entry.line, state));
      }
    } catch {
      // Keep the successfully read prefix; a watcher can retry the remaining bytes.
    }
    return { events, bytes };
  }

  /** 미러된 tool_result 가 대기 중인 툴의 것인지 — 기록의 tool_use 이름으로 대조한다. */
  private resultMatchesAttention(s: Session, toolUseId: string): boolean {
    if (!s.attention) return false;
    const use = (s.events ?? []).find(
      (e) => e.type === "tool_use" && e.toolUseId === toolUseId,
    );
    return !use || (use.type === "tool_use" && use.name === s.attention.tool);
  }

  private setAttention(s: Session, next: TerminalAttention | null) {
    if (s.attention === next) return;
    if (
      s.attention &&
      next &&
      s.attention.tool === next.tool &&
      s.attention.summary === next.summary
    )
      return;
    s.attention = next;
    this.deps.onSnapshot?.(s.tabId, this.snapshot(s.tabId));
  }

  /**
   * 터미널 모드 CLI 의 pty 출력. Codex 는 훅이 없어 화면 문구로 승인 프롬프트를 알아낸다(Claude 는 훅 로그가 담당하므로 무시).
   * "Approved action:" 이 찍히면 답한 것으로 보고 내린다.
   */
  terminalOutput(tabId: string, data: string): void {
    const s = this.sessions.get(tabId);
    if (!s || s.controller !== "terminal" || s.provider !== "codex") return;
    s.codexApproval ??= new CodexApprovalDetector();
    const signal = s.codexApproval.push(data);
    if (!signal) return;
    if (signal.kind === "prompt") this.setAttention(s, signal.attention);
    else this.setAttention(s, null);
  }

  /**
   * 사용자가 CLI pty 에 친 입력. 권한 다이얼로그가 떠 있을 때 Enter/Esc/번호/y/n 은 답한 것으로 보고 힌트를 내린다.
   * 훅은 "떴다" 만 알려 주고 "허용했다" 는 알려 주지 않아서(툴이 끝나야 PostToolUse) 이 휴리스틱으로 빈틈을 메운다.
   */
  terminalInput(tabId: string, data: string): void {
    const s = this.sessions.get(tabId);
    if (!s || s.controller !== "terminal" || !s.attention) return;
    // 단독 ESC 만 취소로 본다 — 방향키(\x1b[A)·마우스 리포트 같은 ESC 시퀀스는 아직 답한 게 아니다.
    if (data === "\x1b" || /[\r\n]/.test(data) || /^[0-9yYnN]$/.test(data))
      this.setAttention(s, null);
  }

  /** 사용자가 "채팅으로 돌아가기" 를 눌렀을 때: CLI 를 끊는다. 실제 복귀는 terminalExited 에서. */
  detachTerminal(tabId: string): void {
    const s = this.sessions.get(tabId);
    if (!s || s.controller !== "terminal" || s.external) return;
    this.deps.terminalCli?.kill(tabId);
  }

  /** pty 의 CLI 프로세스가 끝났다: 마지막으로 기록을 따라잡고 제어를 앱으로 되돌린다. */
  terminalExited(tabId: string): void {
    const s = this.sessions.get(tabId);
    if (!s || s.controller !== "terminal") return;
    s.mirror?.stop();
    const file = s.mirror?.currentFile() ?? null;
    s.mirror = null;
    this.stopHookWatcher(s);
    s.attention = null;
    s.codexApproval = null;
    s.controller = "app";
    // CLI 가 첫 메시지 전에 끝나면 기록 파일이 없다 → 그 id 로 SDK resume 하면 실패하므로 새 세션으로 돌린다.
    if (s.provider !== "agy" && s.sessionId && !file) {
      const roots = this.deps.transcriptRoots;
      const exists =
        roots &&
        (s.provider === "claude"
          ? findClaudeTranscript(roots.claude, s.sessionId) !== null
          : findCodexRollout(roots.codex, { sessionId: s.sessionId }) !== null);
      if (!exists) {
        s.sessionId = null;
        this.deps.onMeta?.(tabId, { sessionId: null });
      }
    }
    this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
    this.deps.onStatus?.(tabId, s.status);
    // 터미널 구간 동안 써 둔 다음 지시가 있으면 이어서 보낸다.
    this.drainPending(s);
  }

  private stopHookWatcher(s: Session) {
    s.hookWatcher?.stop();
    s.hookWatcher = null;
    if (s.hookLog) {
      try {
        fs.rmSync(s.hookLog, { force: true });
      } catch {
        /* 무시 */
      }
      s.hookLog = null;
    }
  }

  /** fileHint: 훅이 알려 준 기록 파일 경로. 있으면 그걸 우선 쓴다(projects/ 아래 어느 키 디렉토리에 있든). startOffset: 그 파일에서 이미 읽어 들인 길이. */
  private startMirror(s: Session, isNew: boolean, fileHint: string | null = null, startOffset: number | null = null) {
    if (s.provider === "agy") return;
    const roots = this.deps.transcriptRoots;
    if (!roots) return;
    // 이미 돌던 워처가 있으면 놓고 간다. 남겨 두면 같은 파일을 둘이 tail 하며 같은 줄을 두 번 옮긴다.
    s.mirror?.stop();
    s.mirror = null;
    const startedAt = Date.now();
    const tabId = s.tabId;
    const onEvents = (events: ChatEvent[]) => {
      const cur = this.sessions.get(tabId);
      if (!cur || cur.controller !== "terminal") return;
      const hadUser = this.hasUserMessage(cur);
      for (const e of events) {
        this.record(cur, e);
        if (!hadUser && e.type === "user_message" && e.text.trim())
          this.deps.onMeta?.(tabId, { title: e.text });
        // 권한을 거절하면 곧바로 tool_result(오류) 가 기록된다 → 대기 힌트를 내린다 (그 툴의 결과일 때만).
        if (e.type === "tool_result" && this.resultMatchesAttention(cur, e.toolUseId))
          this.setAttention(cur, null);
      }
    };
    if (s.provider === "claude") {
      const sessionId = s.sessionId!;
      s.mirror = new TranscriptWatcher({
        resolveFile: () => (fileHint && fs.existsSync(fileHint) ? fileHint : findClaudeTranscript(roots.claude, sessionId)),
        map: mapClaudeTranscriptLine,
        onEvents,
        skipExisting: !isNew,
        ...(startOffset !== null ? { startOffset } : {}),
      });
    } else {
      const cwd = s.cwd;
      s.mirror = new TranscriptWatcher({
        resolveFile: () =>
          fileHint && fs.existsSync(fileHint)
            ? fileHint
            : s.sessionId
              ? findCodexRollout(roots.codex, { sessionId: s.sessionId })
              : findCodexRollout(roots.codex, { cwd, after: startedAt }),
        map: mapCodexRolloutLine,
        onEvents,
        skipExisting: !isNew,
        ...(startOffset !== null ? { startOffset } : {}),
        onFile: (file) => {
          // 새 Codex 세션이면 rollout 의 session_meta 에서 id 를 가져와 나중에 SDK 가 이어받게 한다.
          if (s.sessionId) return;
          const meta = readCodexRolloutMeta(file);
          if (meta?.sessionId) {
            s.sessionId = meta.sessionId;
            this.deps.onMeta?.(tabId, { sessionId: meta.sessionId });
            this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
          }
        },
      });
    }
    s.mirror.start();
  }

  /**
   * "이 턴에서 분기" 의 출발점. 분기할 수 있는지 보고, 새 탭에 옮길 기록(그 턴 끝까지)을 돌려준다.
   * 분기 지점은 탭의 지금 provider 세션 것이어야 한다 — provider 를 바꾸기 전 턴이나 분기로 복사된 턴은 다른 세션을 가리킨다.
   * 팬아웃·리뷰·검증·오케스트레이션 카드는 원래 탭의 작업(worktree 삭제 같은 동작이 딸림)이라 옮기지 않는다.
   */
  forkSource(tabId: string, pointId: string):
    | { ok: true; point: ForkPoint; cwd: string; provider: Provider; model?: string;
  effort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent"; policy: PermissionPolicy; prefix: ChatEvent[] }
    | { ok: false; error: string } {
    const s = this.ensure(tabId);
    if (s.controller !== "app") return { ok: false, error: mt("session.error.forkTerminal") };
    if (this.isBusy(tabId)) return { ok: false, error: mt("session.error.forkBusy") };
    if (!s.cwd) return { ok: false, error: mt("session.error.noCwd") };
    const events = this.events(tabId);
    const idx = events.findIndex((e) => e.type === "turn_result" && e.forkPoint?.pointId === pointId);
    const point = idx >= 0 ? (events[idx] as TurnResultEvent).forkPoint! : null;
    if (!point) return { ok: false, error: mt("session.error.forkPointMissing") };
    if (point.provider !== s.provider || point.sessionId !== s.sessionId)
      return { ok: false, error: mt("session.error.forkNotCurrent") };
    const carried = new Set<ChatEvent["type"]>(["review", "verify", "fanout", "orchestration", "thinking_delta", "subagent_activity"]);
    const prefix = events.slice(0, idx + 1).filter((e) => !carried.has(e.type));
    return { ok: true, point, cwd: s.cwd, provider: s.provider, model: s.model,
      effort: s.effort, policy: s.policy, prefix };
  }

  /** 분기로 만든 새 탭에 새 provider 세션과 옮겨 온 기록을 심는다. 대기열·예약·백그라운드는 물려받지 않는다. */
  adoptFork(tabId: string, cfg: { provider: Provider; cwd: string; model?: string;
  effort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent"; policy: PermissionPolicy; sessionId: string }, prefix: ChatEvent[]): SessionSnapshot {
    const s = this.ensure(tabId);
    closeProviderSessions(tabId);
    s.provider = cfg.provider;
    s.cwd = cfg.cwd;
    s.model = cfg.model;
    s.effort = cfg.effort;
    s.policy = cfg.policy;
    s.sessionId = cfg.sessionId;
    this.deps.onMeta?.(tabId, { provider: cfg.provider, cwd: cfg.cwd, model: cfg.model, effort: cfg.effort, policy: cfg.policy, sessionId: cfg.sessionId });
    const now = Date.now();
    // The new tab reads its copied history through the history API. Only fresh
    // events should reach alerts and other live-event listeners.
    for (const e of prefix) this.record(s, e, "history");
    this.record(s, { type: "session", ts: now, sessionId: cfg.sessionId, provider: cfg.provider, ...(cfg.model ? { model: cfg.model } : {}) });
    this.record(s, { type: "status", ts: now, status: "idle" });
    this.record(s, { type: "notice", ts: now, level: "notice", ...appMsg("session.msg.forked") });
    const snap = this.snapshot(tabId);
    this.deps.onSnapshot?.(tabId, snap);
    return snap;
  }

  /** 앱 기능(교차 리뷰 등)이 탭 기록에 남기는 알림 이벤트. */
  note(tabId: string, event: ChatEvent): void {
    this.record(this.ensure(tabId), event);
  }

  statuses(): Record<string, SessionStatus> {
    const out: Record<string, SessionStatus> = {};
    for (const [id, s] of this.sessions) out[id] = s.status;
    return out;
  }

  private controlHistoryGuard(session: Session) {
    const generation = session.historyGeneration;
    return () => {
      if (this.sessions.get(session.tabId) !== session || session.historyGeneration !== generation)
        throw new MsgError("session.msg.sessionEnded");
    };
  }

  controlEventCursor(tabId: string): () => ChatEvent[] {
    const session = this.ensure(tabId);
    const check = this.controlHistoryGuard(session);
    const cursor = this.deps.store?.controlEventCursor?.(tabId);
    let index = cursor ? 0 : this.events(tabId).length;
    return () => {
      check();
      if (cursor) return cursor();
      const events = this.events(tabId);
      const added = events.slice(index);
      index = events.length;
      return added;
    };
  }

  *iterateControlEvents(tabId: string): Generator<ChatEvent> {
    const session = this.ensure(tabId);
    const check = this.controlHistoryGuard(session);
    const store = this.deps.store;
    const events = store?.iterateEvents?.(tabId) ?? store?.readEvents(tabId) ?? session.events?.slice() ?? [];
    const stale = session.historyRestored ? null : trackStaleRuns(mt);
    for (const event of events) {
      check();
      if (stale) {
        stale.push(event);
        if (!session.historyRestored) this.rememberEvent(session, event);
      }
      yield event;
    }
    check();
    if (stale) {
      const corrections = stale.finish();
      if (!session.historyRestored) {
        session.historyRestored = true;
        for (const event of corrections) {
          if (store) store.appendEvent(tabId, event);
          else (session.events ??= []).push(event);
        }
      }
      for (const event of corrections) { check(); yield event; }
      check();
    }
  }

  events(tabId: string): ChatEvent[] {
    const s = this.ensure(tabId);
    const events = this.loadEvents(s);
    // Persisted raw events need not remain resident alongside the rendered history.
    if (this.deps.store) s.events = null;
    return events;
  }

  private historyReads = new Map<string, symbol>();

  async history(tabId: string, before?: string, includeCompacted = false, onSnapshot?: () => void): Promise<SessionHistoryPage> {
    const s = this.ensure(tabId);
    const token = Symbol();
    this.historyReads.set(tabId, token);
    let count = 0;
    try {
      const checkpoint = !before && !includeCompacted ? await this.deps.store?.historyCheckpoint?.(tabId) : null;
      if (this.sessions.get(tabId) !== s || this.historyReads.get(tabId) !== token) throw new MsgError("session.msg.sessionEnded");
      this.restoreHistory(s);
      const events = this.deps.store?.iterateEvents?.(tabId, checkpoint?.offset ?? 0) ?? this.events(tabId).slice();
      const replay = createHistoryReplay(before, checkpoint?.state, includeCompacted, checkpoint?.loadedStart);
      // Pair the sequence fence with the actual disk snapshot, after asynchronous cache preparation.
      onSnapshot?.();
      for (const event of events) {
        replay.push(event);
        if (++count % 128 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (this.sessions.get(tabId) !== s || this.historyReads.get(tabId) !== token) throw new MsgError("session.msg.sessionEnded");
        }
      }
      const page = replay.finish();
      page.state.status = s.status;
      return page;
    } finally {
      if (this.historyReads.get(tabId) === token) this.historyReads.delete(tabId);
    }
  }

  async codexControl(tabId: string, command: CodexControlCommand, arg: string): Promise<CodexControlResult> {
    const s = this.ensure(tabId);
    if (s.provider !== "codex" || s.controller !== "app") throw new MsgError("session.msg.codexControl.codexOnly");
    if (!s.cwd) throw new Error(mt("session.error.cwdFirst"));
    if (s.controlBusy) throw new MsgError("session.msg.codexControl.busy");
    if ((this.isBusy(tabId) || s.steering) && !["goal", "status", "usage", "ps", "stop", "mcp", "hooks", "plugins", "debug-config"].includes(command)) throw new MsgError("session.msg.codexControl.busy");
    let goalObjective: string | undefined;
    if (command === "goal") {
      try {
        const action = parseGoalAction(arg);
        if (action.action === "set") goalObjective = action.objective;
      } catch (e) {
        throw new MsgError((e as Error).message === "goalLength" ? "session.msg.codexControl.goalLength" : "session.msg.codexControl.goalBudget");
      }
    }
    // 새 목표·재개는 서버가 직접 턴을 시작한다. 일반 채팅과 같은 동시 실행 상한을 지킨다.
    const startsGoal = command === "goal" && !!arg && !["status", "pause", "clear"].includes(arg) && !/^budget(?:\s|$)/.test(arg);
    if (startsGoal && s.status !== "running" && s.status !== "waiting_permission" && !this.canStart(tabId)) throw new MsgError("session.msg.codexControl.busy");
    if (command === "compact" || command === "review") {
      if (command === "compact" && arg) throw new MsgError("session.msg.codexControl.compactUsage");
      if (!this.canStart(tabId)) throw new MsgError("session.msg.codexControl.busy");
      {
        const text = arg.trim() ? `/${command} ${arg.trim()}` : `/${command}`;
        const hadUser = this.hasUserMessage(s);
        this.record(s, { type: "user_message", ts: Date.now(), id: randomUUID(), text });
        if (!hadUser) this.deps.onMeta?.(tabId, { title: arg.trim() || text });
      }
      s.queued = { text: "", prompt: arg, images: [], nativeAction: command };
      this.start(s);
      return {};
    }
    s.controlBusy = true;
    if (startsGoal) this.goalStarts.add(s);
    const goalRequestedAt = Date.now();
    // 목표 변경 알림은 기존 작업에서도 온다. RPC 성공이 확인될 때까지 작업 이벤트만 잠시 보관한다.
    let goalEvents: ChatEvent[] | null = goalObjective ? [] : null;
    const flushGoalEvents = () => {
      const events = goalEvents;
      goalEvents = null;
      if (!events || this.shuttingDown || this.sessions.get(tabId) !== s || s.provider !== "codex") return;
      for (const event of events) this.ambientEvent(tabId, event);
    };
    try {
      const runtime = await this.deps.codexRuntime(tabId);
      if (this.shuttingDown || this.sessions.get(tabId) !== s) throw new MsgError("session.msg.sessionEnded");
      const result = await runCodexControl(runtime, {
        sessionKey: tabId, cwd: s.cwd, sessionId: s.sessionId, policy: s.policy, model: s.model,
      effort: s.effort, codexMode: s.codexMode,
        onAmbientEvent: (event) => {
          if (this.shuttingDown || this.sessions.get(tabId) !== s || s.provider !== "codex") return;
          if (goalEvents) goalEvents.push(event);
          else this.ambientEvent(tabId, event);
        },
        requestAmbientPermission: (request) => this.waitPermission(s, request, new AbortController().signal),
        onGoalChanged: (goal) => this.codexGoalChanged(s, goal),
      }, command, arg);
      if (this.shuttingDown || this.sessions.get(tabId) !== s || s.provider !== "codex") throw new MsgError("session.msg.sessionEnded");
      s.sessionId = result.sessionId;
      this.deps.onMeta?.(tabId, { sessionId: result.sessionId });
      if (goalObjective) {
        const hadUser = this.hasUserMessage(s);
        this.record(s, { type: "user_message", ts: goalRequestedAt, id: randomUUID(), text: `/goal ${goalObjective}` });
        if (!hadUser) this.deps.onMeta?.(tabId, { title: goalObjective });
      }
      if (result.mode) {
        s.codexMode = result.mode;
        this.deps.onMeta?.(tabId, { codexMode: result.mode });
      }
      if ("goal" in result) this.codexGoalChanged(s, result.goal ?? null);
      this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
      return command === "status" ? { ...result, data: { thread: result.data, session: this.snapshot(tabId) } } : result;
    } finally {
      s.controlBusy = false;
      this.goalStarts.delete(s);
      flushGoalEvents();
      this.drain();
      this.drainPending(s);
    }
  }

  configure(tabId: string, patch: Partial<SessionConfig>): SessionSnapshot {
    const s = this.ensure(tabId);
    if (s.controlBusy) throw new MsgError("session.msg.codexControl.busy");
    const meta: Parameters<NonNullable<SessionManagerDeps["onMeta"]>>[1] = {};
    if (patch.provider && patch.provider !== s.provider) {
      // provider 가 바뀌면 이전 provider 의 세션 id 는 의미가 없다. 살아 있던 Claude 프로세스도 내린다.
      this.pauseCodexInput(s);
      closeProviderSessions(tabId);
      s.provider = patch.provider;
      s.effort = undefined; meta.effort = undefined;
      s.codexGoal = null;
      s.sessionId = null;
      meta.provider = patch.provider;
      meta.sessionId = null;
      // 모델 id 는 provider 에 딸린 것이다. 새 탭이 활성 탭의 모델을 물려받은 채 provider 만 바뀌면(CLI `tab new --provider codex`)
      // Codex 가 Claude 모델을 받아 400 으로 거절한다. 같은 patch 에 model 이 있으면 아래에서 그것으로 덮인다.
      // 같은 patch 에 model 이 없으면 새 provider 의 기본 모델로 둔다(CLI `tab new --provider codex`).
      const fallback = "model" in patch ? undefined : this.deps.newTabModel?.(patch.provider);
      if (s.model !== fallback) {
        s.model = fallback;
        meta.model = fallback;
      }
    }
    // 같은 폴더를 다르게 적은 것(Windows 의 C:\Repo 와 c:/repo)은 바뀐 게 아니다 — 세션을 버리지 않는다
    if (patch.cwd !== undefined && !sameCwdOrNull(patch.cwd, s.cwd)) {
      // 작업 경로가 바뀌면 provider 세션은 새로 시작한다 (기록은 그대로). 살아 있던 프로세스는 옛 cwd 것이라 내린다.
      this.pauseCodexInput(s);
      closeProviderSessions(tabId);
      s.cwd = patch.cwd;
      s.codexGoal = null;
      s.sessionId = null;
      meta.sessionId = null;
      meta.cwd = patch.cwd;
    }
    if (patch.policy) {
      const changed = patch.policy !== s.policy;
      s.policy = patch.policy;
      meta.policy = patch.policy;
      if (changed) this.applyPolicyNow(tabId, s, patch.policy);
    }
    if ("model" in patch && patch.model !== s.model) { s.effort = undefined; meta.effort = undefined; }
    if ("effort" in patch) { s.effort = patch.effort; meta.effort = patch.effort; }
    if ("model" in patch) {
      s.model = patch.model || undefined;
      meta.model = s.model;
    }
    if (patch.codexMode) {
      s.codexMode = patch.codexMode;
      meta.codexMode = patch.codexMode;
    }
    if (s.provider === "codex" && s.codexGoal?.status === "active" && ("effort" in patch || "model" in patch || "codexMode" in patch)) {
      void applyCodexGoalSettings(tabId, { model: s.model, effort: s.effort, codexMode: s.codexMode }).catch(error => {
        if (this.sessions.get(tabId) !== s || s.provider !== "codex") return;
        this.record(s, { type: "error", ts: Date.now(), fatal: false, message: describeError(error) });
        this.drain();
      });
    }
    if (Object.keys(meta).length > 0) this.deps.onMeta?.(tabId, meta);
    const snap = this.snapshot(tabId);
    // 설정을 바꾼 호출자 말고도(다른 창·스크립트·마운트 중인 뷰) 모두 새 스냅샷을 받게 한다 — 뷰가 마운트 직후 가져온 옛 값이 남지 않게.
    if (Object.keys(meta).length > 0) this.deps.onSnapshot?.(tabId, snap);
    return snap;
  }

  /**
   * 워크스페이스 기본 경로가 바뀌었을 때, 그 경로를 물려받는 탭(자기 경로가 없는 탭)의 세션 cwd 를 맞춘다.
   * configure 와 달리 탭에 경로를 박아 두지 않는다(계속 워크스페이스 것을 따라야 하므로). 아직 세션이 없는 탭은
   * 다음 ensure 때 새 경로로 만들어지니 손대지 않는다.
   */
  inheritCwd(tabId: string, cwd: string | null): void {
    const s = this.sessions.get(tabId);
    if (!s || sameCwdOrNull(s.cwd, cwd)) return;
    this.pauseCodexInput(s);
    closeProviderSessions(tabId);
    s.cwd = cwd;
    s.sessionId = null;
    this.deps.onMeta?.(tabId, { sessionId: null });
    this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
  }

  /**
   * 압축을 provider 에게 맡길 수 있나. Claude 는 SDK 가 `/compact` 를 처리하고 결과가
   * compact_boundary 로 돌아온다 — 모델이 무엇을 남길지 정하므로 우리가 자르는 것보다 낫다.
   * Codex 는 app-server 에 압축이 없고, 터미널이 세션을 쥔 동안에는 우리가 턴을 보낼 수 없다.
   */
  canCompactNatively(tabId: string): boolean {
    const s = this.sessions.get(tabId);
    if (!s || s.provider !== "claude") return false;
    return !!s.sessionId && s.controller !== "terminal" && !this.isBusy(tabId);
  }

  /** provider 가 압축을 못 할 때의 대비책: 지금까지를 요약해 같은 provider 의 새 세션으로 넘긴다. */
  compactFallback(tabId: string): SessionSnapshot {
    const s = this.ensure(tabId);
    const snapshot = this.switchProvider(tabId, {
      provider: s.provider,
      model: s.model,
      effort: s.effort,
      preserveContext: true,
    });
    this.record(s, { type: "user_message", id: randomUUID(), ts: Date.now(), text: "/compact" });
    this.record(s, { type: "compacted", ts: Date.now(), trigger: "manual" });
    return snapshot;
  }

  /** 전환 모달 미리보기: 지금까지의 이벤트로 요약과 통계를 만든다. */
  handoffPreview(tabId: string): Handoff {
    const s = this.ensure(tabId);
    return buildHandoff(mt, this.events(tabId), {
      cwd: s.cwd,
      fromProvider: PROVIDER_LABEL[s.provider],
    });
  }

  /**
   * provider 전환. 실행 중이면 현재 턴을 중단한다(SDK 에 툴콜 단위 정지가 없다).
   * preserveContext 면 요약을 다음 프롬프트 앞에 붙인다. 화면의 대화는 그대로 남는다.
   */
  switchProvider(
    tabId: string,
    opts: {
      provider: Provider;
      model?: string;
      effort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";
      preserveContext: boolean;
      /** 떠나는 provider 가 직접 쓴 인계서. 있으면 우리가 만든 요약 대신 이걸 넘긴다. */
      summary?: string;
    },
  ): SessionSnapshot {
    const s = this.ensure(tabId);
    if (s.controlBusy) throw new MsgError("session.msg.codexControl.busy");
    this.pauseCodexInput(s);
    if (this.isBusy(tabId)) this.abort(tabId, { keepQueue: s.provider === "codex" });
    const events = this.events(tabId);
    const written = opts.preserveContext ? (opts.summary ?? "").trim() : "";
    const handoff = written
      ? { summary: written, stats: { messages: 0, files: 0, pendingTasks: 0, tokensEstimate: estimateTokens(written) } }
      : opts.preserveContext && events.length > 0
        ? this.handoffPreview(tabId)
        : null;
    const from = s.provider;
    if (s.limitWait) {
      this.clearLimitTimer(s);
      s.limitWait = null;
    }
    s.limitAttempts = 0;
    closeProviderSessions(tabId); // 새 세션으로 시작하므로 살아 있던 프로세스는 내린다
    s.provider = opts.provider;
    s.codexGoal = null;
    s.model = opts.model || undefined;
    s.effort = opts.effort;
    s.sessionId = null;
    this.setHandoffPrefix(s, handoff ? handoff.summary : null);
    this.deps.onMeta?.(tabId, {
      provider: s.provider,
      model: s.model,
      effort: s.effort,
      sessionId: null,
    });
    this.record(s, { type: "session_reset", ts: Date.now() });
    this.record(s, {
      type: "error",
      ts: Date.now(),
      fatal: false,
      ...(from === opts.provider
        ? handoff
          ? appMsg("session.msg.reset.withSummary", { messages: handoff.stats.messages, files: handoff.stats.files })
          : appMsg("session.msg.reset.fresh")
        : handoff
          ? appMsg("session.msg.switchProvider.withSummary", {
              from: PROVIDER_LABEL[from],
              to: PROVIDER_LABEL[opts.provider],
              messages: handoff.stats.messages,
              files: handoff.stats.files,
            })
          : appMsg("session.msg.switchProvider.fresh", { from: PROVIDER_LABEL[from], to: PROVIDER_LABEL[opts.provider] })),
    });
    return this.snapshot(tabId);
  }

  /** 실행 중이거나 큐에 있으면 true. */
  isBusy(tabId: string): boolean {
    const s = this.sessions.get(tabId);
    return !!s && s.status !== "idle" && s.status !== "error";
  }

  /** 자동 검증은 턴 사이의 활성 목표와 대기 중인 후속 작업도 실행 소유로 취급한다. */
  hasActiveWork(tabId: string): boolean {
    const session = this.sessions.get(tabId);
    return !!session && (this.isBusy(tabId) || this.goalStarts.has(session) || session.codexGoal?.status === "active" || session.controlBusy || !!session.limitWait || session.promptQueue.length > 0);
  }

  private runningCount(excludeTabId?: string): number {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.tabId === excludeTabId || this.exemptTabs.has(s.tabId)) continue;
      if (s.status === "running" || s.status === "waiting_permission" || this.goalStarts.has(s) || s.codexGoal?.status === "active") n += 1;
    }
    return n;
  }

  async send(
    tabId: string,
    text: string,
    images: StoredChatImage[],
    userEvent: ChatEvent,
    options: { steerIfBusy?: boolean } = {},
  ): Promise<{ ok: true; queued: boolean; pending?: boolean } | { ok: false; error: string }> {
    const s = this.ensure(tabId);
    const imageError = storedImageError(images, s.provider);
    if (imageError) return { ok: false, error: imageError };
    if (s.controlBusy) return { ok: false, error: mt("session.msg.codexControl.busy") };
    if (s.controller === "terminal")
      return {
        ok: false,
        error: mt("session.error.terminalControlling"),
      };
    if (!s.cwd) return { ok: false, error: mt("session.error.noCwd") };
    if (this.isBusy(tabId) || s.limitWait || s.steering) {
      // 바로 전달할 메시지도 서버가 받을 때까지 저장한다. 실패하면 일반 대기열에 남는다.
      if (s.promptQueue.length >= MAX_PROMPT_QUEUE)
        return { ok: false, error: mt("session.error.queueFull", { max: MAX_PROMPT_QUEUE }) };
      const id = randomUUID();
      const followUp = options.steerIfBusy && s.provider === "codex";
      if (followUp && this.canAutoSteer(s)) s.codexInput?.pending.add(id);
      s.promptQueue.push({ id, text, images, userEvent, ...(followUp ? { codexFollowUp: true } : {}) });
      this.steerNext(s);
      if (s.steering?.id !== id) this.persistQueue(s);
      this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
      return { ok: true, queued: false, pending: true };
    }
    // 사용자가 새 지시를 직접 보내는 것이므로 이전 한도 재시도 예산은 리셋.
    s.limitAttempts = 0;

    // 첫 사용자 메시지가 탭 제목이 된다.
    const hadUser = this.hasUserMessage(s);
    this.record(s, userEvent);
    if (
      !hadUser &&
      userEvent.type === "user_message" &&
      userEvent.text.trim()
    ) {
      this.deps.onMeta?.(tabId, { title: userEvent.text });
    }

    const prompt = s.handoffPrefix
      ? `${s.handoffPrefix}\n\n---\n\n${text}`
      : text;
    this.setHandoffPrefix(s, null);
    s.queued = { text, prompt, images };

    if (!this.canStart(tabId)) {
      this.queue.push(tabId);
      this.setStatus(s, "queued");
      return { ok: true, queued: true };
    }
    this.start(s);
    return { ok: true, queued: false };
  }

  private start(s: Session) {
    const turn = s.queued;
    if (!turn) return;
    s.queued = null;
    turn.taskBasePrompt ??= turn.prompt;
    turn.prompt = turn.taskBasePrompt;
    if (!turn.nativeAction && !turn.text.trim().startsWith("/") && s.cwd)
      turn.prompt += this.deps.taskContext?.(s.tabId, s.cwd) ?? "";
    const abort = new AbortController();
    s.abort = abort;
    const input: CodexInput = { mode: turn.nativeAction ? "queueOnly" : "starting", pending: new Set() };
    if (s.provider === "codex") s.codexInput = input;
    s.ambientStopped = false;
    // 사용자가 새로 말을 걸었다. 이건 이어받은 턴이 아니다 — 지난 백그라운드 표시를 물려주지 않는다.
    s.ambientFromBg = false;
    s.bgTaskFinished = false;
    s.startedAt ??= Date.now();
    s.turnStartedAt = Date.now();
    this.setStatus(s, "running");
    // 턴 시작 시각과 현재 턴에 직접 전송할 수 있는지를 렌더러에 알린다.
    this.deps.onSnapshot?.(s.tabId, this.snapshot(s.tabId));

    // 한도 도달 감지: 오류 텍스트(turn_result/error) + rate_limit_event 의 거절 리셋 시각
    let limitText: string | null = null;
    let rejectedResetsAt: number | null = null;
    // 어댑터는 실패로 끝난 턴(turn_result.isError)도 정상 resolve 한다 — 여기서 기억해 두고 idle 대신 error 로 끝낸다.
    // 그래야 "앞 작업이 됐다" 는 전제로 큐의 다음 지시가 자동으로 나가지 않는다(사용자는 "지금 보내기" 로 이어갈 수 있다).
    let turnFailed = false;
    const emit = (e: ChatEvent) => {
      // 같은 알림 묶음에서 /goal 의 다음 턴이 시작되기도 한다. finally 전에 소유권을 종료한다.
      if (e.type === "turn_result" && s.codexInput === input) s.codexInput = undefined;
      // Skill·Agent 카드가 열리면 companion Codex 의 rollout 을 찾기 시작하고, 그 카드가 끝나면 멈춘다
      if (s.provider === "claude" && e.type === "tool_use" && !e.partial && !e.preview && AGENT_TOOLS.has(e.name) && !s.companion) this.startCompanion(s, e.toolUseId);
      if (e.type === "tool_result" && s.companion?.parentToolUseId === e.toolUseId) this.stopCompanion(s);
      if (e.type === "turn_result" && e.isError) turnFailed = true;
      if (e.type === "turn_result" && e.isError && isUsageLimitText(e.errorText)) limitText = e.errorText ?? "usage limit";
      if (e.type === "error" && isUsageLimitText(e.message)) limitText = e.message;
      if (e.type === "status") s.status = e.status;
      if (e.type === "session" || (e.type === "turn_result" && e.sessionId)) {
        const next = e.sessionId ?? s.sessionId;
        if (next !== s.sessionId) {
          s.sessionId = next;
          this.deps.onMeta?.(s.tabId, { sessionId: next });
        }
      }
      this.record(s, e);
    };

    void (async () => {
      try {
        const imageError = storedImageError(turn.images, s.provider);
        if (imageError) throw new Error(imageError);
        if (s.provider === "agy") {
          if (!this.deps.agyRuntime) throw new Error("agyRuntime is not configured");
          const runtime = await this.deps.agyRuntime(s.tabId);
          await runAgyTurn(runtime, {
            sessionKey: s.tabId,
            cwd: s.cwd!,
            prompt: turn.prompt,
            images: turn.images,
            sessionId: s.sessionId,
            policy: s.policy,
            model: s.model,
            abort,
            onEvent: emit,
            log: (line) => this.deps.log?.(s.tabId, line),
          });
        } else if (s.provider === "codex") {
          const runtime = await this.deps.codexRuntime(s.tabId);
          await runCodexTurn(runtime, {
            sessionKey: s.tabId,
            cwd: s.cwd!,
            prompt: turn.prompt,
            images: turn.images,
            sessionId: s.sessionId,
            policy: s.policy,
            currentPolicy: () => s.policy,
            model: s.model,
            effort: s.effort,
            codexMode: s.codexMode,
            nativeAction: turn.nativeAction,
            onSteerReady: available => {
              if (s.codexInput !== input || abort.signal.aborted || this.sessions.get(s.tabId) !== s) return;
              input.mode = available ? "ready" : "queueOnly";
              if (available) this.steerNext(s);
              else input.pending.clear();
              this.deps.onSnapshot?.(s.tabId, this.snapshot(s.tabId));
            },
            onGoalChanged: (goal) => this.codexGoalChanged(s, goal),
            requestAmbientPermission: (request) => this.waitPermission(s, request, new AbortController().signal),
            abort,
            onEvent: emit,
            onAmbientEvent: (event) => this.ambientEvent(s.tabId, event),
            requestPermission: (req) => this.waitPermission(s, req, abort.signal),
            log: (line) => this.deps.log?.(s.tabId, line),
          });
        } else {
          if (this.deps.ensureFolderTrust && !(await this.deps.ensureFolderTrust(s.tabId, s.cwd!))) throw new MsgError("session.msg.untrustedFolder");
          const runtime = await this.deps.claudeRuntime(s.tabId);
          await runClaudeTurn(runtime, {
            sessionKey: s.tabId,
            cwd: s.cwd!,
            prompt: turn.prompt,
            images: turn.images,
            sessionId: s.sessionId,
            policy: s.policy,
            model: s.model,
            effort: s.effort === "minimal" || s.effort === "ultra" || s.effort === "persistent" ? undefined : s.effort,
            abort,
            onEvent: emit,
            requestPermission: (req) =>
              this.waitPermission(s, req, abort.signal),
            log: (line) => this.deps.log?.(s.tabId, line),
            onCommands: (patch) => this.deps.onSlashCommands?.(s.cwd!, patch),
            onBackgroundTasks: (sessionId, tasks, source) => this.deps.onBackgroundTasks?.(s.tabId, sessionId, tasks, source),
            onTaskFinished: (note) => {
              s.bgTaskFinished = true;
              this.deps.onTaskFinished?.(s.tabId, note);
            },
            onStreamEnded: (reason, expected) => this.deps.onStreamEnded?.(s.tabId, reason, expected),
            onAmbientEvent: (event) => this.ambientEvent(s.tabId, event),
            // 이 턴은 우리가 시작한 게 아니라 끊을 abort 가 없다 — 사용자가 답할 때까지 기다린다.
            requestAmbientPermission: (req) => this.waitPermission(s, req, new AbortController().signal),
            onRateLimit: (limit) => {
              if (limit.rejectedResetsAt) rejectedResetsAt = limit.rejectedResetsAt;
              this.deps.onRateLimit?.("claude", limit);
            },
          });
        }
        // 한도 오류는 finally 의 재시도 예약이 맡는다(그 경로는 idle 을 전제로 한다).
        if (s.provider !== "codex" || !hasAmbientCodexTurn(s.tabId)) this.setStatus(s, turnFailed && !limitText && !abort.signal.aborted ? "error" : "idle");
      } catch (e) {
        if (!abort.signal.aborted && isUsageLimitText(describeError(e))) limitText = describeError(e);
        if (abort.signal.aborted) {
          this.record(s, {
            type: "error",
            ts: Date.now(),
            ...appMsg("session.msg.interrupted"),
            fatal: false,
          });
          this.setStatus(s, "idle");
        } else {
          this.record(s, {
            type: "error",
            ts: Date.now(),
            ...(/ENOENT/.test(describeRaw(e))
              ? appMsg("session.msg.cliNotFound", { detail: describeRaw(e) })
              : e instanceof MsgError
                ? { message: e.message, msg: e.msg }
                : { message: describeError(e) }),
          });
          this.setStatus(s, "error");
        }
      } finally {
        s.abort = null;
        const ambientCodex = s.provider === "codex" && hasAmbientCodexTurn(s.tabId);
        if (!ambientCodex) s.turnStartedAt = null;
        // 탭이 닫히며 release 된 뒤에 늦게 끝난 턴이면 세션이 이미 지워져 있다 —
        // snapshot() 은 ensure() 로 되살리므로, 아직 같은 세션일 때만 알린다.
        if (this.sessions.get(s.tabId) === s) this.deps.onSnapshot?.(s.tabId, this.snapshot(s.tabId));
        this.stopCompanion(s);
        if (!ambientCodex) this.rejectAllPending(s);
        if (limitText && !abort.signal.aborted) {
          // 재시도를 예약한다. 큐는 재시도가 성공할 때까지 멈춰 둔다(연쇄로 같은 한도에 걸리며 유실되는 것을 막는다).
          if (s.limitAttempts > 0) s.limitWait = { until: null, attempts: s.limitAttempts, message: "", turn, timer: null };
          this.scheduleLimitRetry(s, turn, limitText, rejectedResetsAt);
        } else if (!abort.signal.aborted) {
          s.limitAttempts = 0;
        }
        this.drain();
        // 중단된 턴(사용자 중단·탭 닫기·앱 종료) 뒤에는 큐를 자동으로 보내지 않는다 — 닫는 중에 새 턴이 시작되면 안 된다.
        if (!s.limitWait && !abort.signal.aborted) this.drainPending(s);
      }
    })();
  }

  private startCompanion(s: Session, parentToolUseId: string) {
    const roots = this.deps.transcriptRoots;
    if (!roots || !s.cwd) return;
    const tabId = s.tabId;
    s.companion = new CompanionMirror({
      codexRoot: roots.codex,
      cwd: s.cwd,
      since: Date.now(),
      parentToolUseId,
      // 앱 자신의 Codex 탭 세션은 companion 이 아니다
      excludeSessionIds: () => new Set([...this.sessions.values()].filter((x) => x.provider === "codex" && x.sessionId).map((x) => x.sessionId!)),
      onEvents: (events) => {
        const cur = this.sessions.get(tabId);
        if (!cur || cur.companion?.parentToolUseId !== parentToolUseId) return;
        for (const e of events) this.record(cur, e);
      },
    });
    s.companion.start();
    this.deps.log?.(tabId, `[companion] ${parentToolUseId} 카드 동안 Codex rollout 감시 시작 (cwd ${s.cwd})`);
  }

  private stopCompanion(s: Session) {
    if (!s.companion) return;
    const file = s.companion.file();
    s.companion.stop();
    s.companion = null;
    if (file) this.deps.log?.(s.tabId, `[companion] 감시 종료 (${file})`);
  }

  private codexGoalChanged(s: Session, goal: CodexGoal | null): void {
    if (this.shuttingDown || this.sessions.get(s.tabId) !== s || s.provider !== "codex") return;
    const wasActive = s.codexGoal?.status === "active";
    s.codexGoal = goal;
    this.deps.onSnapshot?.(s.tabId, this.snapshot(s.tabId));
    // 목표 상태 알림이 turn/completed보다 늦어도 예약한 자리를 풀고 대기열을 진행한다.
    if (wasActive && goal?.status !== "active") queueMicrotask(() => {
      if (this.shuttingDown || this.sessions.get(s.tabId) !== s) return;
      this.drain();
      if (!s.ambientStopped) this.drainPending(s);
    });
  }

  /** 상한과 무관하게 시작해도 되는지: 예외 탭(코디네이터)이거나 자리가 있으면. */
  private canStart(tabId: string): boolean {
    return this.exemptTabs.has(tabId) || this.runningCount(tabId) < this.maxConcurrent;
  }

  private drain() {
    if (this.shuttingDown) return;
    // 예외 탭은 큐 어디에 있든 먼저 꺼내고, 나머지는 자리가 나는 만큼 순서대로
    for (const tabId of [...this.queue]) {
      if (!this.exemptTabs.has(tabId)) continue;
      this.queue.splice(this.queue.indexOf(tabId), 1);
      const s = this.sessions.get(tabId);
      if (s && s.status === "queued" && s.queued) this.start(s);
    }
    for (const tabId of [...this.queue]) {
      const s = this.sessions.get(tabId);
      if (!s || s.status !== "queued" || !s.queued) { this.queue.splice(this.queue.indexOf(tabId), 1); continue; }
      if (!this.canStart(tabId)) continue;
      this.queue.splice(this.queue.indexOf(tabId), 1);
      this.start(s);
    }
  }

  /**
   * 사용자의 중단은 "멈춰" 라는 뜻: 실행 여부와 무관하게 한도 재시도 예약과 써 둔 다음 지시를 버린다.
   * keepQueue 는 앱 종료·탭 닫기 같은 정리 경로용 — 대기 지시를 디스크에 남겨 다음 실행에서 복원한다.
   */
  abort(tabId: string, opts: { keepQueue?: boolean } = {}): boolean {
    const s = this.sessions.get(tabId);
    if (!s) return false;
    let did = false;
    if (s.limitWait) {
      this.clearLimitTimer(s);
      s.limitWait = null;
      s.limitAttempts = 0;
      did = true;
    }
    s.codexInput = undefined;
    if (s.promptQueue.length > 0 && !opts.keepQueue) {
      const steering = s.steering;
      s.steering = undefined;
      const discarded = s.promptQueue.filter(p => p.id !== steering?.id).flatMap(p => p.images);
      s.promptQueue = [];
      if (this.persistQueue(s, discarded) && steering) steering.discardOnFinish = true;
      did = true;
    }
    if (did) this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
    if (s.status === "queued") {
      const i = this.queue.indexOf(tabId);
      if (i !== -1) this.queue.splice(i, 1);
      s.queued = null;
      this.record(s, {
        type: "error",
        ts: Date.now(),
        ...appMsg("session.msg.queueCancelled"),
        fatal: false,
      });
      this.setStatus(s, "idle");
      return true;
    }
    if (!s.abort) {
      // 우리가 시작하지 않은 턴(백그라운드가 끝나 CLI 가 스스로 이어간 턴)에는 끊을 abort 가 없다.
      // 여기서 그냥 돌아가면 화면은 "도는 중" 인데 중단만 아무 일도 하지 않는다 — 어댑터로 직접 끊는다.
      if (this.isBusy(tabId)) {
        // 살아 있으면 끊는다. 프로세스가 이미 없으면(유령 상태) 끊을 것이 없을 뿐,
        // 화면에 남은 "도는 중" 은 똑같이 정리해 줘야 한다 — 안 그러면 영영 못 멈춘다.
        if (s.provider === "claude") interruptClaudeSession(tabId);
        if (s.provider === "codex") interruptCodexSession(tabId);
        this.rejectAllPending(s);
        s.ambientStopped = true;
        s.turnStartedAt = null;
        this.record(s, { type: "error", ts: Date.now(), ...appMsg("session.msg.interrupted"), fatal: false });
        this.setStatus(s, "idle");
        this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
        return true;
      }
      return did;
    }
    this.rejectAllPending(s);
    s.abort.abort();
    return true;
  }

  /**
   * 권한 변경을 지금 반영한다. 다음 턴까지 기다리면 "계속 물어봐서 바꿨는데 그 턴 내내 계속 묻는" 일이 생긴다.
   * 느슨해지는 방향만 즉시 먹는다 — 조이는 쪽은 프로세스가 우리에게 묻지 않으므로 다음 턴부터다.
   */
  private applyPolicyNow(tabId: string, s: Session, policy: PermissionPolicy): void {
    if (s.provider === "claude") {
      void applyClaudePolicy(tabId, policy)
        .then((r) => {
          if (r !== "none") this.deps.log?.(tabId, `[claude] 권한 ${policy} — ${r === "applied" ? "이번 턴부터" : "다음 턴부터"}`);
        })
        .catch(() => {});
    } else if (s.provider === "agy") {
      const r = applyAgyPolicy(tabId, policy);
      if (r !== "none") this.deps.log?.(tabId, `[codex] 권한 ${policy} — ${r === "applied" ? "이번 턴부터(샌드박스는 다음 턴부터)" : "다음 턴부터"}`);
    } else {
      void applyCodexPolicy(tabId, policy).then((r) => {
        if (r !== "none") this.deps.log?.(tabId, `[codex] 권한 ${policy} — ${r === "applied" ? "이번 턴부터(샌드박스는 다음 턴부터)" : "다음 턴부터"}`);
      }).catch((error) => {
        if (this.sessions.get(tabId) !== s) return;
        this.record(s, { type: "error", ts: Date.now(), fatal: false, ...appMsg("session.msg.codexControl.policyUpdateFailed", { detail: describeError(error) }) });
        this.drain();
      });
    }
    if (policy !== "full") return;
    // 이미 떠 있는 승인 창은 게이트가 지나쳐 버린 요청이라 따로 풀어 준다.
    for (const requestId of [...s.pending.keys()]) {
      // 질문은 권한이 아니다 — 사람이 답해야 한다(빈 답은 거부와 같다).
      if (s.pendingReqs.get(requestId)?.tool === "AskUserQuestion") continue;
      this.answerPermission(tabId, requestId, { behavior: "allow" });
    }
  }

  /**
   * 우리가 시작하지 않은 턴의 이벤트(백그라운드 작업이 끝나 CLI 가 스스로 이어갈 때).
   * 기록·전달은 평소와 같고, 화면이 "도는 중" 으로 보이도록 상태만 우리가 올려 준다.
   */
  private ambientEvent(tabId: string, e: ChatEvent): void {
    const s = this.sessions.get(tabId);
    if (!s) return;
    this.restoreHistory(s);
    if (e.type === "turn_result") {
      this.record(s, e);
      s.turnStartedAt = null;
      // 사용자가 끊은 턴은 오류로 끝난 것처럼 오지만(interrupt), 그건 사고가 아니라 시킨 대로 된 것이다.
      // 우리가 시작한 턴에서도 중단은 idle 로 끝낸다 — 같게 맞춘다.
      const stopped = s.ambientStopped;
      s.ambientStopped = false;
      s.ambientFromBg = false;
      s.bgTaskFinished = false;
      s.ambientBeforePermission = null;
      s.ambientPermissionsOpen = 0;
      this.setStatus(s, e.isError && !stopped ? "error" : "idle");
      this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
      // 어댑터가 이번 턴을 해제하고, 같은 묶음의 다음 자동 턴 알림까지 처리한 뒤 대기열을 연다.
      queueMicrotask(() => {
        if (this.shuttingDown || this.sessions.get(tabId) !== s) return;
        this.drain();
        if (!stopped && !e.isError) this.drainPending(s);
      });
      return;
    }
    if (e.type === "status") {
      // 권한을 물은 쪽이 백그라운드 하위 에이전트면 메인은 쉬고 있었다. 답한 뒤엔 "도는 중" 이 아니라 그 전 상태로 돌린다.
      // 아직 답을 기다리는 요청이 남았으면(병렬로 물은 경우) 권한 대기를 그대로 둔다.
      // 사용자가 끊은 뒤 늦게 오는 상태(끊긴 권한 콜백의 "running" 등)는 상태를 되돌리지 않는다
      if (s.ambientStopped && e.status !== "idle" && e.status !== "error") return;
      let status = e.status;
      if (status === "waiting_permission") {
        if (s.status !== "waiting_permission" && s.ambientBeforePermission === null) s.ambientBeforePermission = s.status;
      } else if (s.ambientBeforePermission !== null) {
        const back = s.ambientBeforePermission === "idle" || s.ambientBeforePermission === "error" ? s.ambientBeforePermission : status;
        // 아직 답을 기다리는 요청이 있으면 권한 대기, 다 답했으면 직전 상태. 마지막 콜백이 끝날 때까지 직전 상태를 기억한다.
        status = s.pendingReqs.size > 0 ? "waiting_permission" : back;
        if (s.ambientPermissionsOpen === 0 && s.pendingReqs.size === 0) s.ambientBeforePermission = null;
      }
      s.status = status;
      if (s.provider === "codex") {
        if (status === "running") {
          s.turnStartedAt ??= Date.now();
          s.codexInput ??= { mode: "ready", pending: new Set() };
        } else if (status === "idle" || status === "error") s.codexInput = undefined;
        this.deps.onStatus?.(tabId, status);
        this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
      }
      this.record(s, status === e.status ? e : { ...e, status });
      return;
    }
    // 백그라운드 하위 에이전트가 일하는 소식은 메인 턴이 끝난 뒤에도 계속 온다. 그건 메인이 다시 도는 게 아니라서
    // "도는 중" 으로 올리지 않는다 — 올리면 하위 에이전트가 일하는 내내 탭이 바빠 보이고, 보낸 말이 대기열로 간다.
    if (e.type === "subagent_activity" || (e.type === "tool_use" && readCodexAgentInput(e.input)) || (e.type === "tool_result" && s.agentToolIds.has(e.toolUseId))) {
      this.record(s, e);
      return;
    }
    // 권한 요청은 상태 이벤트(waiting_permission)보다 먼저 온다. 여기서 "도는 중" 으로 올리면 직전 상태를 잃어,
    // 답한 뒤 쉬던 메인이 바빠 보인다 — 직전 상태만 기억하고 상태는 바로 뒤의 waiting_permission 에 맡긴다.
    if (e.type === "permission_request" || e.type === "permission_resolved") {
      if (e.type === "permission_request") {
        if (s.status !== "waiting_permission" && s.ambientBeforePermission === null) s.ambientBeforePermission = s.status;
        s.ambientPermissionsOpen += 1;
      } else s.ambientPermissionsOpen = Math.max(0, s.ambientPermissionsOpen - 1);
      this.record(s, e);
      return;
    }
    // 사용자가 끊은 턴이 남긴 이벤트다. 기록은 하되 "도는 중" 으로 되돌리지는 않는다.
    if (!s.ambientStopped && (s.status === "idle" || s.status === "error")) {
      s.turnStartedAt = Date.now();
      // 이 턴이 왜 시작됐는지는 여기서만 안다. 백그라운드가 끝났다는 알림을 받은 뒤라면 그 결과를
      // 처리하는 중이다. 알림이 없었으면 이유를 모르므로 평소 표시를 그대로 둔다 — 짐작해서 적지 않는다.
      s.ambientFromBg = s.bgTaskFinished;
      this.setStatus(s, "running");
      this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
    }
    this.record(s, e);
  }

  answerPermission(
    tabId: string,
    requestId: string,
    answer: PermissionAnswer,
  ): boolean {
    const s = this.sessions.get(tabId);
    const resolve = s?.pending.get(requestId);
    if (!s || !resolve) return false;
    s.pending.delete(requestId);
    s.pendingReqs.delete(requestId);
    resolve(answer);
    return true;
  }

  /** 이 provider 세션 id 를 쓰는 탭. 백그라운드 작업 기록처럼 tabId 를 모르는 쪽이 탭을 찾을 때. */
  tabForSessionId(sessionId: string): string | null {
    if (!sessionId) return null;
    for (const [tabId, s] of this.sessions) if (s.sessionId === sessionId) return tabId;
    return null;
  }

  /** 답을 기다리는 권한 요청들. */
  pendingPermissions(tabId: string): PermissionRequestEvent[] {
    return [...(this.sessions.get(tabId)?.pendingReqs.values() ?? [])];
  }

  /** 대화를 비운다. 실행 중이면 중단. provider 세션도 새로 시작한다. */
  /**
   * 탭 기록은 그대로 두고 provider 세션만 새로 시작한다. 예약이 제 탭에 회차를 쌓을 때 쓴다 —
   * 같은 세션을 계속 이어 가면 회차마다 맥락이 누적돼 비용이 매일 오르고 결국 한도에 부딪힌다.
   * 지난 회차는 탭을 스크롤하면 그대로 있으므로 비교에는 지장이 없다.
   *
   * clear() 와 다르다. clear 는 기록까지 지운다 — 그러면 지난 회차를 볼 수 없다.
   * provider 를 바꿀 때 하는 것과 같은 일이다(세션만 새로, 기록은 유지).
   */
  resetSession(tabId: string): void {
    const s = this.sessions.get(tabId);
    if (!s || s.sessionId === null) return;
    this.pauseCodexInput(s);
    closeProviderSessions(tabId);
    s.sessionId = null;
    this.deps.onMeta?.(tabId, { sessionId: null });
    this.deps.onSnapshot?.(tabId, this.snapshot(tabId));
  }

  clear(tabId: string): SessionSnapshot {
    const s = this.ensure(tabId);
    if (s.controlBusy) throw new MsgError("session.msg.codexControl.busy");
    this.deps.onResetSession?.(tabId);
    s.completionPreview.reset();
    s.historyGeneration++;
    s.codexInput = undefined;
    this.historyReads.delete(tabId);
    this.externalCliExited(tabId);
    if (s.controller === "terminal") this.detachTerminal(tabId);
    if (this.isBusy(tabId) || s.steering) this.abort(tabId);
    closeProviderSessions(tabId);
    s.events = this.deps.store ? null : [];
    s.hasUser = false;
    s.agentToolIds.clear();
    s.dedupe = buildDedupeIndex([]);
    s.sessionId = null;
    this.setHandoffPrefix(s, null);
    s.codexGoal = null;
    s.startedAt = null;
    s.promptQueue = [];
    this.persistQueue(s);
    this.clearLimitTimer(s);
    s.limitWait = null;
    s.limitAttempts = 0;
    this.deps.store?.resetThread(tabId);
    this.deps.onMeta?.(tabId, { sessionId: null, title: "" });
    // 대기열·한도 대기가 지워졌다 — 이 탭을 보는 다른 곳(분할의 다른 칸, 수달)도 새 상태를 받게 알린다.
    const snap = this.snapshot(tabId);
    this.deps.onSnapshot?.(tabId, snap);
    return snap;
  }

  /** 탭을 닫을 때: 중단하고 메모리에서 내린다. 디스크의 스레드는 남는다(다시 열기). */
  /** 탭 닫기·삭제: 턴을 멈추고 세션을 내린다. 대기 지시는 디스크에 남긴다(삭제면 스레드와 함께 지워진다). */
  release(tabId: string): void {
    this.deps.onResetSession?.(tabId);
    this.externalCliExited(tabId);
    this.abort(tabId, { keepQueue: true });
    closeProviderSessions(tabId);
    const s = this.sessions.get(tabId);
    if (s) {
      s.mirror?.stop();
      this.stopCompanion(s);
      this.stopHookWatcher(s);
      this.clearLimitTimer(s);
      s.limitWait = null;
    }
    this.sessions.delete(tabId);
    this.drain();
    this.broadcastQueued();
  }

  abortAll(opts: { keepQueue?: boolean } = {}): void {
    for (const tabId of this.sessions.keys()) this.abort(tabId, opts);
  }

  /** 앱 종료: 턴 중단 + 미러·훅 워처 정리(훅 로그 삭제). */
  shutdown(): void {
    this.shuttingDown = true;
    this.abortAll({ keepQueue: true });
    closeAllClaudeSessions();
    closeAllCodexSessions();
    closeAllAgySessions();
    for (const s of this.sessions.values()) {
      s.mirror?.stop();
      s.mirror = null;
      this.stopCompanion(s);
      this.stopHookWatcher(s);
      this.clearLimitTimer(s);
      s.limitWait = null;
    }
  }

  /**
   * 기록을 처음 읽을 때: 지난 실행에서 "진행 중" 으로 남은 카드(verify·fanout·review)는 이 프로세스에 없으므로 닫아 준다.
   *
   * 이미 쌓인 중복도 여기서 걸러 낸다. 예전에 세션을 갈아탔다고 보고 기록을 통째로 다시 불러온 탭이 있어서,
   * 파일에는 같은 말이 두세 벌씩 남아 있다. 파일을 고쳐 쓰지는 않는다 — 대화 기록을 덮어쓰는 위험을
   * 감수할 만큼 아끼는 용량이 아니고, 걸러서 읽으면 화면은 바로 제대로 나온다.
   */
  /** 이 탭이 이미 가진 것들의 색인. 기록을 통째로 불러올 때 대조한다. */
  private dedupeIndex(s: Session): DedupeIndex {
    return (s.dedupe ??= buildDedupeIndex(this.events(s.tabId)));
  }

  private loadEvents(s: Session): ChatEvent[] {
    this.restoreHistory(s);
    if (s.events) return s.events;
    const events = this.deps.store?.readEvents(s.tabId) ?? [];
    s.events = events;
    return events;
  }

  private restoreHistory(s: Session): void {
    if (s.historyRestored) return;
    s.historyRestored = true;
    const checkpoint = this.deps.store?.currentHistoryCheckpoint?.(s.tabId);
    const tail = this.deps.store?.iterateEvents?.(s.tabId, checkpoint?.offset ?? 0) ?? this.deps.store?.readEvents(s.tabId) ?? s.events ?? [];
    const events = checkpoint ? (function* () { yield* checkpoint.restore; yield* tail; })() : tail;
    const tracked = (function* (manager: SessionManager) {
      for (const event of events) { manager.rememberEvent(s, event); yield event; }
    })(this);
    for (const event of staleRunEvents(mt, tracked)) {
      if (this.deps.store) this.deps.store.appendEvent(s.tabId, event);
      else (s.events ??= []).push(event);
    }
  }

  private hasUserMessage(s: Session): boolean {
    this.restoreHistory(s);
    return s.hasUser;
  }

  private rememberEvent(s: Session, event: ChatEvent): void {
    if (event.type === "user_message") s.hasUser = true;
    if (event.type === "tool_use" && readCodexAgentInput(event.input)) s.agentToolIds.add(event.toolUseId);
  }

  private record(s: Session, e: ChatEvent, source: "live" | "history" = "live") {
    this.restoreHistory(s);
    // 생각 조각은 화면에만 흘리고 기록·메모리엔 남기지 않는다(양이 크고 다시 볼 일이 없다).
    if (e.type === "thinking_delta" || e.type === "subagent_activity" || (e.type === "tool_use" && e.preview) || (e.type === "verify" && e.partial)) {
      if (source === "live") this.deps.emit(s.tabId, e);
      return;
    }
    this.rememberEvent(s, e);
    if (!this.deps.store) this.loadEvents(s).push(e);
    else s.events?.push(e);
    // 여기서 거르지는 않는다(길목에서 버리면 정당한 재전송까지 막힌다). 색인만 따라가게 해서,
    // 나중에 기록을 통째로 불러올 때 "이미 가진 것" 에 실시간으로 받은 것도 포함되게 한다.
    if (s.dedupe) indexEvent(s.dedupe, e);
    this.deps.store?.appendEvent(s.tabId, e);
    if (source === "live") this.deps.emit(s.tabId, e, s.completionPreview.observe(e));
  }

  private waitPermission(
    s: Session,
    req: PermissionRequestEvent,
    signal: AbortSignal,
  ): Promise<PermissionAnswer> {
    return new Promise((resolve) => {
      const done = (answer: PermissionAnswer) => {
        signal.removeEventListener("abort", onAbort);
        resolve(answer);
      };
      const onAbort = () => {
        s.pending.delete(req.requestId);
        s.pendingReqs.delete(req.requestId);
        done({ behavior: "deny" });
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      s.pending.set(req.requestId, done);
      s.pendingReqs.set(req.requestId, req);
    });
  }

  private rejectAllPending(s: Session) {
    for (const [id, resolve] of s.pending) {
      s.pending.delete(id);
      s.pendingReqs.delete(id);
      resolve({ behavior: "deny" });
    }
    s.ambientBeforePermission = null;
    s.ambientPermissionsOpen = 0;
  }

  private setStatus(s: Session, status: SessionStatus) {
    if (status === "idle" || status === "error") s.codexInput = undefined;
    s.status = status;
    this.record(s, { type: "status", ts: Date.now(), status });
    this.deps.onStatus?.(s.tabId, status);
    // 진행 중 수·승인 대기 수·대기 순번이 바뀌었을 수 있다 — 기다리는 탭들에 알린다.
    if (this.queue.length > 0) this.broadcastQueued();
  }
}

/** 권한 힌트용 한 줄 요약. 렌더러의 툴카드 요약과 같은 규칙을 최소로 따른다. */
export function summarizeToolInput(
  tool: string,
  input: Record<string, unknown>,
): string {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const firstLine = (v: string) => v.split("\n")[0].trim();
  if (tool === "Bash") return firstLine(str(input.description) || str(input.command));
  if (tool === "AskUserQuestion") {
    const qs = Array.isArray(input.questions) ? (input.questions as { question?: unknown }[]) : [];
    return qs.map((q) => str(q?.question)).filter(Boolean).join(" · ").slice(0, 160);
  }
  const p = str(input.file_path) || str(input.notebook_path) || str(input.path);
  if (p) return p;
  if (str(input.url)) return str(input.url);
  if (str(input.pattern)) return str(input.pattern);
  const keys = Object.keys(input);
  return keys.length ? firstLine(JSON.stringify(input)).slice(0, 120) : "";
}

function describeRaw(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function describeError(e: unknown): string {
  const msg = describeRaw(e);
  if (/ENOENT/.test(msg)) return mt("session.error.cliNotFound", { detail: msg });
  return msg;
}
