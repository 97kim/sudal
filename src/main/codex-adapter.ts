// Codex 실행 어댑터. 기본 경로는 `codex app-server`(codex-app-server.ts): 탭마다 프로세스 하나를 살려 두고 스레드를 이어 가며
// 턴마다 `turn/start` 만 보낸다. 승인(명령 실행·파일 변경)은 서버 요청으로 받아 앱의 권한 카드로 잇는다.
// app-server 를 못 띄우는 옛 CLI 는 SDK exec 경로(턴마다 `codex exec`)로 폴백한다 — 그 경로엔 승인 콜백이 없어 정책을 샌드박스로만 매핑한다.

import { homedir } from "node:os";
import { CODEX_PERMISSION_TOOL } from "@shared/tool-state";
import type { ChatEvent, PermissionAnswer, PermissionPolicy, PermissionRequestEvent } from "@shared/chat-events";
import { buildCodexInput, type StoredChatImage } from "./chat-attachments";
import { mapCodexEvent } from "./codex-events";
import { AppServerError, CodexAppServer, classifyResumeFailure, mapAppServerNotification, mapCodexChildNotification, normalizeFileChanges, resumeConflictMessage, type AppServerTurnContext, type FileChangeDto } from "./codex-app-server";
import { Codex } from "@openai/codex-sdk";
import { codexHasDeveloperInstructions } from "./cli-defaults";
import { launchSpec } from "./cli-launch";
import { appMsg, mainI18n, MsgError, mt } from "./i18n";
import type { Msg } from "@shared/i18n/msg";
import { clearCodexLangReminder, codexLangHookArgs, queueCodexLangReminder, trustCodexLangHooks } from "./codex-lang-hooks";
import { isOffLanguage } from "@shared/language-drift";
import { withTimeout } from "./claude-control";
import { codexMentionsFrom, findCodexMentions, type CodexMention } from "@shared/codex-mentions";
import type { Locale } from "@shared/i18n";
import type { BackgroundJobDto } from "@shared/background-jobs";
import { readCodexAgentInput } from "@shared/codex-agents";
import type { CodexControlCommand, CodexControlResult, CodexGoal, CodexMode } from "@shared/codex-controls";
import { codexCollaborationMode, codexControlError, executeCodexControl } from "./codex-controls";


type ThreadOptions = import("@openai/codex-sdk").ThreadOptions;

export interface CodexRuntime {
  codexPath: string;
  env: Record<string, string>;
  onRateLimitsUpdated?(params: unknown): void;
}

export interface CodexTurnRequest {
  /** 살려 둘 프로세스의 키(탭 id). */
  sessionKey: string;
  cwd: string;
  prompt: string;
  images: StoredChatImage[];
  sessionId: string | null;
  policy: PermissionPolicy;
  /** 지금 탭의 권한. 프로세스·스레드를 여는 동안 바꾼 권한이 첫 턴에도 먹게, 턴을 시작하는 순간에 다시 읽는다. */
  currentPolicy?(): PermissionPolicy;
  model?: string;
  effort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";
  codexMode?: CodexMode;
  nativeAction?: "compact" | "review";
  /** turn/start 응답이나 turn/started 알림으로 턴 ID를 받은 시점. exec에서는 끼워 넣을 수 없다. */
  onSteerReady?(available: boolean): void;
  onGoalChanged?(goal: CodexGoal | null): void;
  requestAmbientPermission?(req: PermissionRequestEvent): Promise<PermissionAnswer>;
  abort: AbortController;
  onEvent(event: ChatEvent): void;
  /** 부모 턴이 끝난 뒤 도착하는 하위 에이전트의 화면 갱신. */
  onAmbientEvent?(event: ChatEvent): void;
  /** app-server 경로에서 승인 요청이 오면 renderer 가 답할 때까지 기다린다. */
  requestPermission?(req: PermissionRequestEvent): Promise<PermissionAnswer>;
  log?(line: string): void;
}

/**
 * app-server 의 정책 매핑: ask 는 신뢰되지 않은 명령·쓰기마다 묻고, auto_edit 은 작업 디렉토리 밖의 쓰기처럼 추가 권한이 필요할 때만 묻고(네트워크는 허용), full 은 묻지 않는다.
 * auto_review 는 auto_edit 과 같은 샌드박스에서, 묻는 대신 Codex 의 검토 에이전트가 판단한다. 나머지는 approvalsReviewer 를 user 로 못박는다 —
 * 스레드·턴에 준 값이 다음 턴까지 이어지므로, 안 넘기면 auto_review 에서 돌아왔을 때 검토 에이전트가 남는다.
 */
const POLICY_TO_APPSERVER: Record<PermissionPolicy, { approvalPolicy: string; sandbox: string; sandboxPolicy: Record<string, unknown>; approvalsReviewer: "user" | "auto_review" }> = {
  ask: { approvalPolicy: "untrusted", sandbox: "read-only", sandboxPolicy: { type: "readOnly" }, approvalsReviewer: "user" },
  auto_edit: { approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: { type: "workspaceWrite", networkAccess: true }, approvalsReviewer: "user" },
  auto_review: { approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: { type: "workspaceWrite", networkAccess: true }, approvalsReviewer: "auto_review" },
  full: { approvalPolicy: "never", sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" }, approvalsReviewer: "user" },
};

/** exec 폴백의 정책 매핑(승인을 물을 수 없다). */
const POLICY_TO_THREAD: Record<PermissionPolicy, Pick<ThreadOptions, "sandboxMode" | "networkAccessEnabled">> = {
  ask: { sandboxMode: "read-only" },
  auto_edit: { sandboxMode: "workspace-write", networkAccessEnabled: true },
  auto_review: { sandboxMode: "workspace-write", networkAccessEnabled: true },
  full: { sandboxMode: "danger-full-access", networkAccessEnabled: true },
};

export const CODEX_SESSION_IDLE_MS = 10 * 60 * 1000;
let sessionIdleMs = CODEX_SESSION_IDLE_MS;
/** 유휴 시간을 바꾼다. 지금 놀고 있는 프로세스의 타이머도 새 값으로 다시 건다. */
export function setCodexSessionIdleMs(ms: number): void {
  sessionIdleMs = ms;
  for (const s of live.values()) if (!s.turn && s.idleTimer) armIdle(s);
}
const INTERRUPT_GRACE_MS = 8000;

interface TurnCtx {
  ambient?: boolean;
  req: CodexTurnRequest;
  turnId: string | null;
  ctx: AppServerTurnContext;
  resolve(): void;
  reject(e: unknown): void;
  permissionSeq: number;
}

function setTurnId(turn: TurnCtx, id?: string) {
  if (!id || turn.turnId) return;
  turn.turnId = id;
  if (!turn.ambient && !turn.req.nativeAction) turn.req.onSteerReady?.(true);
}

interface LiveCodex {
  onGoalChanged?: CodexTurnRequest["onGoalChanged"];
  goal?: CodexGoal | null;
  goalRevision?: number;
  ambientRequest?: CodexTurnRequest;
  key: string;
  cwd: string;
  runtime: CodexRuntime;
  server: CodexAppServer;
  /** 스레드 start/resume 까지 끝나면 resolve. 예열 중 들어온 첫 턴이 이걸 기다린다. */
  ready: Promise<void>;
  threadId: string | null;
  modelProvider?: string;
  codexAgents: NonNullable<AppServerTurnContext["codexAgents"]>;
  agentStartedAt: Map<string, number>;
  onAmbientEvent?: CodexTurnRequest["onAmbientEvent"];
  /** app-server 가 thread/start·resume 응답으로 알려 준 실제 모델. 고른 모델이 없을 때(기본값) 헤더·사용량에 쓴다. */
  model: string | null;
  /** 화면에 마지막으로 알린 모델. 바뀌면 세션 이벤트를 다시 보낸다(다시 연 탭도 헤더가 채워지게). */
  announcedModel?: string;
  turn: TurnCtx | null;
  /**
   * 지금 권한. 턴을 시작할 때 app-server 에 넘긴 값으로 정하고, 턴 도중 사용자가 바꾸면 applyCodexPolicy 가 갱신한다.
   * app-server 는 턴 중에 정책을 바꿀 수 없어서, 풀어 주는 변경(묻기 → 편집 자동·전부 자동)은 승인 요청에 우리가 대신 답하는 것으로 적용한다.
   */
  policy: PermissionPolicy;
  /** 진행 중인 fileChange 아이템의 변경 내용(itemId → changes). 승인 요청엔 diff 가 없어 item/started 에서 받아 둔 것을 카드에 보여 준다. */
  fileChanges: Map<string, FileChangeDto[]>;
  dead: boolean;
  closedByApp?: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** 이번 턴의 진행 설명이 앱 언어를 벗어났다. 다음 도구 결과 뒤에 언어 리마인더를 넣는다(codex-lang-hooks). */
  langDrift: boolean;
  /** 마지막 언어 리마인더 뒤로 끝난 도구 수. */
  toolsSinceReminder: number;
  log?(line: string): void;
}

/** 언어가 새지 않아도 도구가 이만큼 끝나면 리마인더를 다시 넣는다(Claude 와 같은 값). */
const REMIND_EVERY_TOOLS = 6;
const TOOL_ITEMS = new Set(["commandExecution", "fileChange", "mcpToolCall", "webSearch"]);

const live = new Map<string, LiveCodex>();
const backgroundJobsListeners = new Set<() => void>();
let backgroundJobsSignature = "[]";

/** 살아 있는 app-server가 보고한 작업만 반환한다. 지난 대화의 실행 중 기록은 복원하지 않는다. */
export function currentCodexBackgroundJobs(): BackgroundJobDto[] {
  const jobs: BackgroundJobDto[] = [];
  for (const session of live.values()) {
    if (session.dead || !session.threadId) continue;
    for (const [agentId, entry] of session.codexAgents) {
      const agent = entry.input.agents.find((candidate) => candidate.id === agentId);
      if (!agent || (agent.status !== "running" && agent.status !== "pendingInit")) {
        session.agentStartedAt.delete(agentId);
        continue;
      }
      const startedAt = session.agentStartedAt.get(agentId) ?? Date.now();
      session.agentStartedAt.set(agentId, startedAt);
      jobs.push({
        id: `codex:${session.key}:${agentId}`, sessionId: session.threadId,
        label: "Codex", title: mt("session.bgTask.subagent"),
        summary: entry.input.description, status: agent.status === "pendingInit" ? "queued" : "running",
        startedAt, completedAt: null, root: session.cwd, toolUseId: entry.id,
      });
    }
  }
  return jobs.sort((a, b) => a.startedAt - b.startedAt);
}

export function onCodexBackgroundJobsChanged(listener: () => void): () => void {
  backgroundJobsListeners.add(listener);
  return () => { backgroundJobsListeners.delete(listener); };
}

function publishCodexBackgroundJobs() {
  const signature = JSON.stringify(currentCodexBackgroundJobs());
  if (signature === backgroundJobsSignature) return;
  backgroundJobsSignature = signature;
  for (const listener of backgroundJobsListeners) listener();
}

function emitAgentEvents(events: ChatEvent[], emit?: (event: ChatEvent) => void) {
  for (const event of events) emit?.(event);
  if (events.some((event) => event.type === "tool_use" && readCodexAgentInput(event.input))) publishCodexBackgroundJobs();
}
const opening = new Map<string, Promise<LiveCodex>>();
/** app-server 를 한 번 못 띄웠으면(옛 CLI) 이 실행 동안은 exec 로만 간다. */
let appServerUnavailable: string | null = null;

function hasRunningAgents(s: LiveCodex): boolean {
  return [...s.codexAgents.values()].some((entry) => entry.input.agents.some((agent) => agent.status === "running" || agent.status === "pendingInit"));
}

function finishRunningAgents(s: LiveCodex): void {
  const entries = new Set(s.codexAgents.values());
  const emit = s.onAmbientEvent ?? s.turn?.req.onEvent;
  for (const entry of entries) {
    if (!entry.input.agents.some((agent) => agent.status === "running" || agent.status === "pendingInit")) continue;
    entry.input = { ...entry.input, agents: entry.input.agents.map((agent) => agent.status === "running" || agent.status === "pendingInit" ? { ...agent, status: "interrupted" as const } : agent) };
    emit?.({ type: "tool_use", ts: Date.now(), toolUseId: entry.id, name: "Agent", input: entry.input });
    emit?.({ type: "tool_result", ts: Date.now(), toolUseId: entry.id, output: mt("session.msg.sessionEnded"), outputMsg: { key: "session.msg.sessionEnded" }, isError: true });
  }
}

/** 프로세스가 내려가면 메모리의 실행 예약도 끝낸다. 디스크의 목표 상태는 다음 연결에서 다시 읽는다. */
function releaseActiveGoal(s: LiveCodex): void {
  if (s.goal?.status !== "active") return;
  s.goal = null;
  s.goalRevision = (s.goalRevision ?? 0) + 1;
  s.onGoalChanged?.(null);
}

export function closeCodexSession(key: string): void {
  const s = live.get(key);
  if (!s) {
    // initialize 중에는 아직 live에 없다. 열린 직후 닫아 이후 goal/set까지 진행하지 못하게 한다.
    const pending = opening.get(key);
    if (pending) void pending.then((opened) => {
      if (live.get(key) === opened) closeCodexSession(key);
    }).catch(() => {});
    return;
  }
  finishRunningAgents(s);
  live.delete(key);
  s.closedByApp = true;
  s.dead = true;
  if (s.idleTimer) clearTimeout(s.idleTimer);
  s.server.close();
  s.turn?.reject(new MsgError("session.msg.sessionEnded"));
  s.turn = null;
  releaseActiveGoal(s);
  publishCodexBackgroundJobs();
}

export function closeAllCodexSessions(): void {
  for (const key of new Set([...live.keys(), ...opening.keys()])) closeCodexSession(key);
}

function armIdle(s: LiveCodex) {
  if (s.idleTimer) clearTimeout(s.idleTimer);
  s.idleTimer = null;
  if (s.dead) return;
  if (hasRunningAgents(s) || s.goal?.status === "active") return;
  s.idleTimer = setTimeout(() => {
    if (live.get(s.key) === s && !s.turn && !hasRunningAgents(s)) {
      s.log?.(`[codex ${s.key}] idle ${sessionIdleMs}ms — 프로세스 종료`);
      closeCodexSession(s.key);
    }
  }, sessionIdleMs);
  s.idleTimer.unref?.();
}

function openSession(runtime: CodexRuntime, key: string, cwd: string, log?: (line: string) => void): Promise<LiveCodex> {
  const inflight = opening.get(key);
  if (inflight) return inflight;
  const p = openSessionNow(runtime, key, cwd, log).finally(() => {
    if (opening.get(key) === p) opening.delete(key);
  });
  opening.set(key, p);
  return p;
}

async function openSessionNow(runtime: CodexRuntime, key: string, cwd: string, log?: (line: string) => void): Promise<LiveCodex> {
  const s: LiveCodex = { key, cwd, runtime, server: null as unknown as CodexAppServer, ready: Promise.resolve(), threadId: null, codexAgents: new Map(), agentStartedAt: new Map(), model: null, policy: "ask", turn: null, fileChanges: new Map(), dead: false, idleTimer: null, langDrift: false, toolsSinceReminder: 0, log };
  const server = new CodexAppServer({
    log,
    onNotification: (method, params) => handleNotification(s, method, params),
    onServerRequest: (method, params) => handleServerRequest(s, method, params),
    onExit: (code, error) => {
      finishRunningAgents(s);
      if (live.get(key) === s) live.delete(key);
      s.dead = true;
      if (s.idleTimer) clearTimeout(s.idleTimer);
      const failure = error ? new Error(error) : new MsgError("session.msg.codexExited", { code: code ?? "?" });
      if (s.turn) s.turn.reject(failure);
      else if (s.goal?.status === "active") {
        // 자동 턴 사이에 종료돼도 실패다. 같은 탭의 대기 지시는 자동으로 재전송하지 않는다.
        s.onAmbientEvent?.({ type: "error", ts: Date.now(), fatal: true, message: failure.message });
        s.onAmbientEvent?.({ type: "status", ts: Date.now(), status: "error" });
      }
      s.turn = null;
      releaseActiveGoal(s);
      publishCodexBackgroundJobs();
    },
  });
  s.server = server;
  await server.start(runtime.codexPath, runtime.env, cwd, codexLangHookArgs());
  await trustCodexLangHooks(server, cwd, log);
  if (s.dead || !server.alive) throw new MsgError("session.msg.sessionEnded");
  live.set(key, s);
  return s;
}

function handleNotification(s: LiveCodex, method: string, params: Record<string, unknown>) {
  if (s.dead) return;
  if (method === "account/rateLimits/updated") {
    s.runtime.onRateLimitsUpdated?.(params);
    return;
  }
  if (params.threadId === s.threadId && (method === "thread/goal/updated" || method === "thread/goal/cleared")) {
    const nextGoal = method === "thread/goal/cleared" ? null : params.goal as CodexGoal;
    if (s.goal?.status !== nextGoal?.status || s.goal?.objective !== nextGoal?.objective)
      goalSettingsEpochs.set(s, (goalSettingsEpochs.get(s) ?? 0) + 1);
    s.goal = method === "thread/goal/cleared" ? null : params.goal as CodexGoal;
    s.goalRevision = (s.goalRevision ?? 0) + 1;
    s.onGoalChanged?.(s.goal);
    if (!s.turn) armIdle(s);
    return;
  }
  // /goal은 서버가 직접 턴을 시작하고 이어 간다. 일반 전송과 같은 승인·표시 경로를 쓴다.
  if (!s.turn && method === "turn/started" && params.threadId === s.threadId && s.ambientRequest) {
    // 목표가 이어질 때마다 새 취소 신호를 쓴다. 앞선 작업의 중단이 다음 턴에 전파되지 않게 한다.
    const req = { ...s.ambientRequest, abort: new AbortController() };
    s.turn = { req, ambient: true, turnId: null, ctx: { model: s.model ?? undefined, startedAt: Date.now(), lastUsage: null, codexAgents: s.codexAgents }, permissionSeq: 0,
      resolve() {}, reject(error) { req.onEvent({ type: "error", ts: Date.now(), fatal: true, message: String(error) }); req.onEvent({ type: "status", ts: Date.now(), status: "error" }); } };
    req.onEvent({ type: "status", ts: Date.now(), status: "running" });
  }
  const t = s.turn;
  if (t && method === "turn/started" && params.threadId === s.threadId) setTurnId(t, (params.turn as { id?: string } | undefined)?.id);
  if (method === "thread/started") {
    const th = params.thread as { id?: string; parentThreadId?: string | null; source?: { subAgent?: unknown } } | undefined;
    // 하위 스레드 시작 알림으로 부모 세션 id를 바꾸면 이후 부모 이벤트가 모두 걸러진다.
    if (th?.id && !th.parentThreadId && !th.source?.subAgent && (!s.threadId || s.threadId === th.id)) s.threadId = th.id;
    return;
  }
  const ctx = t?.ctx ?? { startedAt: 0, lastUsage: null, codexAgents: s.codexAgents };
  if (typeof params.threadId === "string" && params.threadId !== s.threadId) {
    const emit = s.onAmbientEvent ?? t?.req.onEvent;
    emitAgentEvents(mapCodexChildNotification(method, params, Date.now(), ctx), emit);
    if (!s.turn) armIdle(s);
    return;
  }
  if ((method === "item/started" || method === "item/completed") && (params.item as { type?: string } | undefined)?.type === "subAgentActivity") {
    const emit = s.onAmbientEvent ?? t?.req.onEvent;
    emitAgentEvents(mapAppServerNotification(method, params, Date.now(), ctx), emit);
    if (!s.turn) armIdle(s);
    return;
  }
  if (!t) return;
  // 이 스레드·이 턴의 알림만. turnId 가 아직 없으면(turn/start 응답 전) 스레드 기준으로 받는다.
  if (params.threadId && s.threadId && params.threadId !== s.threadId) return;
  if (t.turnId && params.turnId && params.turnId !== t.turnId) return;
  trackFileChanges(s, method, params);
  trackLanguage(s, method, params);
  emitAgentEvents(mapAppServerNotification(method, params, Date.now(), t.ctx), t.req.onEvent);
  if (method === "turn/completed") {
    s.turn = null;
    t.resolve();
    if (t.ambient) armIdle(s);
  }
}

/**
 * 한 턴에 도구를 여러 번 부르면 영어 도구 출력이 쌓여 답이 영어로 넘어간다. 넘어간 것이 보이거나 도구가 몇 번 끝나면
 * 다음 도구 결과 뒤에 언어 리마인더를 넣게 한다(Claude 어댑터의 PostToolBatch 와 같은 규칙).
 */
function trackLanguage(s: LiveCodex, method: string, params: Record<string, unknown>) {
  if (method !== "item/completed" || !s.threadId) return;
  const item = params.item as { type?: string; text?: unknown } | undefined;
  if (item?.type === "agentMessage" && typeof item.text === "string" && isOffLanguage(item.text, mainI18n().language as Locale)) s.langDrift = true;
  else if (item?.type && TOOL_ITEMS.has(item.type)) s.toolsSinceReminder++;
  else return;
  if (!s.langDrift && s.toolsSinceReminder < REMIND_EVERY_TOOLS) return;
  s.langDrift = false;
  s.toolsSinceReminder = 0;
  queueCodexLangReminder(s.threadId);
}

/** fileChange 아이템의 변경 내용을 아이템이 사는 동안 기억한다(item/started → patchUpdated → item/completed). */
function trackFileChanges(s: LiveCodex, method: string, params: Record<string, unknown>) {
  if (method === "item/fileChange/patchUpdated") {
    if (typeof params.itemId === "string") s.fileChanges.set(params.itemId, normalizeFileChanges(params.changes));
    return;
  }
  if (method !== "item/started" && method !== "item/completed") return;
  const item = params.item as { type?: string; id?: string; changes?: unknown } | undefined;
  if (item?.type !== "fileChange" || typeof item.id !== "string") return;
  if (method === "item/started") s.fileChanges.set(item.id, normalizeFileChanges(item.changes));
  else s.fileChanges.delete(item.id);
}

/** 승인 요청 → 앱의 권한 카드. 답이 allow 면 accept(always 면 acceptForSession), 아니면 decline. 진행 중인 턴이 없으면 거부. */
async function handleServerRequest(s: LiveCodex, method: string, params: Record<string, unknown>): Promise<unknown> {
  const t = s.turn;
  if (!t || !t.req.requestPermission) throw new Error(mt("prompt.codex.noTurnApprove"));
  const itemId = typeof params.itemId === "string" ? params.itemId : `req-${Date.now()}`;
  const ask = async (tool: string, title: { message: string; msg: Msg }, input: Record<string, unknown>, description?: string) => {
    // 턴 도중 권한을 풀었으면 사람에게 묻지 않고 허용한다(전부 자동은 모두, 편집 자동은 파일 변경만 — Claude 의 acceptEdits 와 같은 뜻).
    if (tool !== "AskUserQuestion" && (s.policy === "full" || (s.policy === "auto_edit" && tool === "ApplyPatch"))) return { behavior: "allow" as const };
    const requestId = `${itemId}#${++t.permissionSeq}`;
    const event: PermissionRequestEvent = {
      type: "permission_request",
      ts: Date.now(),
      requestId,
      toolUseId: itemId,
      tool,
      input,
      title: title.message,
      titleMsg: title.msg,
      description,
      canAlwaysAllow: tool !== "AskUserQuestion",
    };
    t.req.onEvent(event);
    t.req.onEvent({ type: "status", ts: Date.now(), status: "waiting_permission" });
    const answer = await t.req.requestPermission!(event);
    t.req.onEvent({ type: "permission_resolved", ts: Date.now(), requestId, behavior: answer.behavior });
    t.req.onEvent({ type: "status", ts: Date.now(), status: "running" });
    return answer;
  };
  switch (method) {
    case "item/tool/requestUserInput": {
      const questions = (Array.isArray(params.questions) ? params.questions : []) as { id: string; header: string; question: string; options?: { label: string; description: string }[] | null; isOther?: boolean; isSecret?: boolean }[];
      const answer = await ask("AskUserQuestion", appMsg("session.msg.codexControl.question"), { questions: questions.map(q => ({ ...q, answerKey: q.id, options: q.options ?? [], allowOther: q.isOther === true || !q.options?.length })) });
      return { answers: Object.fromEntries(questions.map(q => [q.id, { answers: answer.behavior === "allow" && answer.answers?.[q.id] ? [answer.answers[q.id]] : [] }])) };
    }
    case "item/commandExecution/requestApproval": {
      const a = await ask("Bash", appMsg("session.msg.approval.runCommand"), { command: params.command ?? "", cwd: params.cwd ?? "" }, typeof params.reason === "string" ? params.reason : undefined);
      if (t.req.abort.signal.aborted) return { decision: "cancel" };
      return { decision: a.behavior === "allow" ? (a.always ? "acceptForSession" : "accept") : "decline" };
    }
    case "item/fileChange/requestApproval": {
      // 요청 자체엔 변경 내용이 없다 — 같은 itemId 의 item/started 에서 받아 둔 changes(경로·종류·diff)를 붙인다.
      const changes = s.fileChanges.get(itemId) ?? [];
      const title = changes.length > 0 ? appMsg("session.msg.approval.fileChanges", { count: changes.length }) : appMsg("session.msg.approval.fileChange");
      const a = await ask("ApplyPatch", title, { changes, grantRoot: params.grantRoot ?? "" }, typeof params.reason === "string" ? params.reason : undefined);
      if (t.req.abort.signal.aborted) return { decision: "cancel" };
      return { decision: a.behavior === "allow" ? (a.always ? "acceptForSession" : "accept") : "decline" };
    }
    case "item/permissions/requestApproval": {
      const a = await ask(CODEX_PERMISSION_TOOL, appMsg("session.msg.approval.permissions"), { permissions: params.permissions ?? {} }, typeof params.reason === "string" ? params.reason : undefined);
      if (a.behavior !== "allow") throw new Error(mt("prompt.codex.denied"));
      return { permissions: params.permissions ?? {}, scope: "turn" };
    }
    default:
      // 사용자 입력 요청·MCP elicitation 등은 아직 UI 가 없다 — 거부로 답해 턴이 멈추지 않게 한다.
      throw new Error(mt("prompt.codex.unsupported", { method }));
  }
}

/** 스레드가 맞지 않으면(cwd·세션 id 다름) 내리고 새로 연다. 스레드는 첫 턴 전에 start/resume 해 둔다. */
function bindControlCallbacks(s: LiveCodex, req: CodexWarmRequest) {
  if (req.onGoalChanged) s.onGoalChanged = req.onGoalChanged;
  if (req.onAmbientEvent) {
    s.onAmbientEvent = req.onAmbientEvent;
    s.ambientRequest = { ...req, prompt: "", images: [], abort: new AbortController(), onEvent: req.onAmbientEvent, requestPermission: req.requestAmbientPermission };
  }
}

async function sessionFor(runtime: CodexRuntime, req: CodexWarmRequest): Promise<LiveCodex> {
  const inflight = opening.get(req.sessionKey);
  if (inflight) await inflight.catch(() => {});
  const cur = live.get(req.sessionKey);
  if (cur && !cur.dead) {
    bindControlCallbacks(cur, req);
    await cur.ready.catch(() => {}); // 예열이 스레드를 여는 중이면 끝날 때까지
    const sameThread = req.sessionId === null || cur.threadId === null || req.sessionId === cur.threadId;
    if (cur.cwd === req.cwd && sameThread && cur.threadId) return cur;
    if (cur.turn) return cur;
    closeCodexSession(req.sessionKey);
  }
  const s = await openSession(runtime, req.sessionKey, req.cwd, req.log);
  bindControlCallbacks(s, req);
  if (s.threadId) return s;
  // 스레드 열기를 ready 로 묶는다 — 같은 키의 다른 호출은 위에서 이걸 기다린다.
  s.ready = openThread(s, req).catch((e) => {
    const closedByApp = s.closedByApp;
    // 닫았다가 같은 탭을 다시 열었으면 예전 초기화의 실패로 새 연결까지 닫지 않는다.
    if (live.get(s.key) === s) closeCodexSession(s.key);
    throw closedByApp ? new MsgError("session.msg.sessionEnded") : e;
  });
  await s.ready;
  return s;
}

async function openThread(s: LiveCodex, req: Pick<CodexTurnRequest, "sessionKey" | "cwd" | "sessionId" | "policy" | "model" | "effort" | "log"> & { onEvent?: CodexTurnRequest["onEvent"] }): Promise<void> {
  const map = POLICY_TO_APPSERVER[req.policy];
  // developerInstructions 는 설정의 developer_instructions 를 대신한다(덧붙지 않는다) — 사용자가 정해 둔 것이 있으면 싣지 않는다.
  const ownInstructions = codexHasDeveloperInstructions(process.env, homedir(), req.cwd);
  const base = { cwd: req.cwd, model: req.model ?? null, approvalPolicy: map.approvalPolicy, approvalsReviewer: map.approvalsReviewer, sandbox: map.sandbox, ...(ownInstructions ? {} : { developerInstructions: mt("prompt.codex.instructions") }) };
  if (req.sessionId) {
    try {
      // 기록은 앱이 갖고 있으니 지난 턴 내용은 받지 않는다(전체 히스토리 하이드레이션은 deprecated).
      const r = await s.server.request<CodexOpenedThread>("thread/resume", { ...base, threadId: req.sessionId, excludeTurns: true });
      s.threadId = r.thread?.id ?? req.sessionId;
      s.modelProvider = r.modelProvider ?? r.thread?.modelProvider;
      s.model = r.model || null;
      return;
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      if (classifyResumeFailure(detail) === "conflict") {
        // 다른 Codex 가 스레드를 잡고 있다: 새 스레드로 갈아타면 대화 맥락을 잃으니 턴을 실패시키고 세션 id 는 지킨다.
        req.log?.(`[codex ${req.sessionKey}] resume 충돌(다른 writer): ${detail}`);
        throw new Error(resumeConflictMessage(req.sessionId, detail));
      }
      // 스레드가 정말 없으면 새로 시작한다(기록은 앱 쪽에 남아 있다). 사용자에게는 한 줄 알린다.
      req.log?.(`[codex ${req.sessionKey}] resume 실패 → 새 스레드: ${detail}`);
      req.onEvent?.({ type: "error", ts: Date.now(), fatal: false, ...appMsg("session.msg.codexThreadMissing", { id: req.sessionId.slice(0, 8), detail }) });
    }
  }
  const r = await s.server.request<CodexOpenedThread>("thread/start", base);
  s.threadId = r.thread?.id ?? null;
  s.modelProvider = r.modelProvider ?? r.thread?.modelProvider;
  s.model = r.model || null;
  if (!s.threadId) throw new MsgError("session.msg.codexThreadOpen");
}

interface CodexOpenedThread {
  thread?: { id?: string; modelProvider?: string };
  model?: string;
  modelProvider?: string;
}

export type CodexCredentialStore = "auto" | "file" | "keyring";

/** The separate process ignores user config, so only use it when that preserves
 * the source turn's connection. Carry over the credential store explicitly. */
export async function isolatedCodexPredictionRuntime(key: string, threadId: string): Promise<(CodexRuntime & { credentialStore: CodexCredentialStore }) | null> {
  const s = live.get(key);
  if (!s || s.dead || s.threadId !== threadId || s.modelProvider !== "openai") return null;
  const { config } = await s.server.request<{ config?: Record<string, unknown> }>("config/read", { cwd: s.cwd, includeLayers: false }, 3_000);
  if (!config || live.get(key) !== s || s.dead || s.threadId !== threadId) return null;
  const sameUrl = (value: unknown, expected: string) =>
    value == null || (typeof value === "string" && value.replace(/\/$/, "") === expected);
  if ((config.model_provider != null && config.model_provider !== "openai") ||
      !sameUrl(config.chatgpt_base_url, "https://chatgpt.com/backend-api") ||
      !sameUrl(config.openai_base_url, "https://api.openai.com/v1") ||
      config.forced_login_method != null || config.forced_chatgpt_workspace_id != null ||
      (config.model_providers != null &&
        (typeof config.model_providers !== "object" || Object.hasOwn(config.model_providers, "openai")))) return null;
  const credentialStore = config.cli_auth_credentials_store;
  if (credentialStore !== "auto" && credentialStore !== "file" && credentialStore !== "keyring") return null;
  const env = { ...s.runtime.env };
  delete env.SUDAL_TAB_ID;
  return { ...s.runtime, env, credentialStore };
}

export type CodexWarmRequest = Pick<CodexTurnRequest, "sessionKey" | "cwd" | "sessionId" | "policy" | "model" | "effort" | "log" | "codexMode" | "onGoalChanged" | "onAmbientEvent" | "requestAmbientPermission">;

export async function runCodexControl(runtime: CodexRuntime, req: CodexWarmRequest & Pick<CodexTurnRequest, "codexMode" | "onGoalChanged" | "onAmbientEvent" | "requestAmbientPermission">, command: CodexControlCommand, arg: string): Promise<CodexControlResult & { sessionId: string }> {
  if (appServerUnavailable) throw new MsgError("session.msg.codexControl.appServerRequired");
  const s = await sessionFor(runtime, req);
  s.policy = req.policy;
  try {
    if (command === "goal" && arg && !["status", "pause", "clear"].includes(arg) && !arg.startsWith("budget ")) {
      const policy = POLICY_TO_APPSERVER[req.policy];
      await s.server.request("thread/settings/update", { threadId: s.threadId, approvalPolicy: policy.approvalPolicy, approvalsReviewer: policy.approvalsReviewer, sandboxPolicy: policy.sandboxPolicy, collaborationMode: codexCollaborationMode(req.codexMode ?? "default", req.model || s.model, req.effort) });
    }
    const goalRevision = s.goalRevision;
    const result = await executeCodexControl(s.server, { threadId: s.threadId!, cwd: req.cwd, model: req.model || s.model, mode: req.codexMode, effort: req.effort }, command, arg);
    if (s.dead || live.get(req.sessionKey) !== s) throw new MsgError("session.msg.sessionEnded");
    if ("goal" in result) {
      if (s.goalRevision === goalRevision && command === "goal" && arg && arg !== "status" && !arg.startsWith("budget "))
        goalSettingsEpochs.set(s, (goalSettingsEpochs.get(s) ?? 0) + 1);
      // RPC를 기다리는 동안 도착한 완료·한도 알림을 예전 active 응답으로 되돌리지 않는다.
      if (s.goalRevision === goalRevision) s.goal = result.goal;
      else result.goal = s.goal ?? null;
    }
    return { ...result, sessionId: s.threadId! };
  } catch (error) { throw codexControlError(error); }
  finally { if (!s.turn) armIdle(s); }
}

/** 예열: 프로세스와 스레드를 미리 열어 둔다. app-server 를 못 쓰면 아무것도 안 한다. */
export async function warmCodexSession(runtime: CodexRuntime, req: CodexWarmRequest): Promise<"reused" | "opened" | "unavailable"> {
  if (appServerUnavailable) return "unavailable";
  if (opening.has(req.sessionKey)) return "reused";
  const cur = live.get(req.sessionKey);
  if (cur && !cur.dead && cur.cwd === req.cwd) return "reused";
  try {
    const s = await sessionFor(runtime, req);
    if (req.onGoalChanged) {
      // 일시정지된 목표는 턴을 시작하지 않으므로 재개 알림 대신 조회해서 복원한다. 구형 CLI는 예열을 계속한다.
      try {
        const goalRevision = s.goalRevision;
        const result = await s.server.request<{ goal: CodexGoal | null }>("thread/goal/get", { threadId: s.threadId }, 10_000);
        if (s.dead || live.get(req.sessionKey) !== s) return "unavailable";
        if (s.goalRevision === goalRevision) {
          s.goal = result.goal;
          req.onGoalChanged(result.goal);
        }
      } catch { /* 선택 기능 조회 실패는 예열을 막지 않는다. */ }
    }
    if (s.dead) return "unavailable";
    armIdle(s);
    return "opened";
  } catch (e) {
    markUnavailableIfStartupFailure(e, req.log);
    return "unavailable";
  }
}

function markUnavailableIfStartupFailure(e: unknown, log?: (line: string) => void) {
  const msg = e instanceof Error ? e.message : String(e);
  // 서브커맨드가 없거나(옛 CLI) 프로세스를 못 띄운 경우만 폴백으로 고정. 스레드/턴 오류는 그때그때.
  // 우리 쪽 실패는 code 로, CLI·OS 가 낸 원문은 문구로 판독한다.
  const startup = e instanceof AppServerError && (e.code === "exited" || (e.code === "no_response" && e.method === "initialize"));
  if (startup || /unrecognized subcommand|unexpected argument|ENOENT|spawn/i.test(msg)) {
    appServerUnavailable = msg;
    log?.(`[codex] app-server 를 쓸 수 없어 exec 로 폴백합니다: ${msg}`);
  }
}

export async function runCodexTurn(runtime: CodexRuntime, req: CodexTurnRequest): Promise<void> {
  if (req.abort.signal.aborted) throw new MsgError("session.msg.interrupted");
  if (appServerUnavailable) {
    if (req.codexMode === "plan" || req.nativeAction) throw new MsgError("session.msg.codexControl.appServerRequired");
    return runCodexTurnExec(runtime, req);
  }
  let s: LiveCodex;
  try {
    s = await sessionFor(runtime, req);
  } catch (e) {
    markUnavailableIfStartupFailure(e, req.log);
    if (appServerUnavailable && !req.nativeAction && req.codexMode !== "plan") return runCodexTurnExec(runtime, req);
    throw e;
  }
  if (!s.threadId) throw new MsgError("session.msg.codexThreadOpen");
  s.onAmbientEvent = req.onAmbientEvent;
  s.onGoalChanged = req.onGoalChanged;
  s.ambientRequest = { ...req, prompt: "", images: [], abort: new AbortController(), onEvent: req.onAmbientEvent ?? req.onEvent, requestPermission: req.requestAmbientPermission ?? req.requestPermission };
  if (s.idleTimer) {
    clearTimeout(s.idleTimer);
    s.idleTimer = null;
  }
  // 글 속 `$스킬`·`$앱` 은 Codex CLI 처럼 skill·mention 항목으로도 붙인다 — 글만 보내면 확실히 불리지 않는다.
  // 턴을 준비하기 전에 찾고(유휴 종료는 위에서 멈췄다), 찾는 사이 중단했으면 시작하지 않고 유휴 종료를 다시 건다.
  const input = await codexUserInput(s, req.prompt, req.images);
  if (req.abort.signal.aborted) {
    if (live.get(s.key) === s && !s.dead) armIdle(s);
    throw new MsgError("session.msg.interrupted");
  }
  // 스레드 id 를 세션 id 로 알린다(새 스레드면 이때 처음 알게 된다).
  // 고른 모델이 없으면(CLI 기본값) app-server 가 알려 준 실제 모델을 쓴다 — 헤더에 모델이 안 보이고 사용량이 모델 없이 쌓이지 않게.
  const model = req.model || s.model || undefined;
  if (s.threadId !== req.sessionId || (model && model !== s.announcedModel)) {
    req.onEvent({ type: "session", ts: Date.now(), sessionId: s.threadId, provider: "codex", model });
    s.announcedModel = model;
  }

  // 여는 동안에는 살아 있는 세션이 없어 applyCodexPolicy 가 바꾼 권한을 받을 곳이 없다 — 여기서 다시 읽는다
  const policy = req.currentPolicy?.() ?? req.policy;
  s.policy = policy;
  // 사용자 메시지마다 UserPromptSubmit 훅이 리마인더를 넣으므로 여기서 다시 센다.
  s.langDrift = false;
  s.toolsSinceReminder = 0;
  clearCodexLangReminder(s.threadId);
  const done = new Promise<void>((resolve, reject) => {
    s.turn = { req, turnId: null, ctx: { model, startedAt: Date.now(), lastUsage: null, codexAgents: s.codexAgents, manualCompaction: req.nativeAction === "compact" }, resolve, reject, permissionSeq: 0 };
  });
  const turn = s.turn!;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  const onAbort = () => {
    interruptCodexSession(s.key);
    graceTimer = setTimeout(() => {
      if (s.turn === turn) closeCodexSession(s.key);
    }, INTERRUPT_GRACE_MS);
  };
  req.abort.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const map = POLICY_TO_APPSERVER[policy];
    if (req.nativeAction) await s.server.request("thread/settings/update", {
      threadId: s.threadId,
      approvalPolicy: map.approvalPolicy,
      approvalsReviewer: map.approvalsReviewer,
      sandboxPolicy: map.sandboxPolicy,
      collaborationMode: codexCollaborationMode(req.codexMode ?? "default", req.model || s.model, req.effort),
    });
    const r = await s.server.request<{ turn?: { id?: string } }>(req.nativeAction === "compact" ? "thread/compact/start" : req.nativeAction === "review" ? "review/start" : "turn/start", req.nativeAction ? {
      threadId: s.threadId,
      ...(req.nativeAction === "review" ? { delivery: "inline", target: req.prompt ? { type: "custom", instructions: req.prompt } : { type: "uncommittedChanges" } } : {}),
    } : {
      threadId: s.threadId,
      input,
      cwd: req.cwd,
      model: req.model ?? null,
      effort: req.effort ?? null,
      collaborationMode: codexCollaborationMode(req.codexMode ?? "default", req.model || s.model, req.effort),
      approvalPolicy: map.approvalPolicy,
      approvalsReviewer: map.approvalsReviewer,
      sandboxPolicy: map.sandboxPolicy,
    });
    if (s.turn === turn) setTurnId(turn, r.turn?.id);
    if (req.abort.signal.aborted) onAbort();
    await done;
  } catch (error) {
    throw req.nativeAction || req.codexMode ? codexControlError(error) : error;
  } finally {
    req.abort.signal.removeEventListener("abort", onAbort);
    if (graceTimer) clearTimeout(graceTimer);
    if (s.turn === turn) s.turn = null;
    if (live.get(s.key) === s && !s.dead) armIdle(s);
  }
}

export function hasAmbientCodexTurn(key: string): boolean { return live.get(key)?.turn?.ambient === true; }

export function interruptCodexSession(key: string): void {
  const s = live.get(key);
  if (!s) return;
  // 스킬·앱 목록을 기다리는 사이 중단됐으면 뒤늦게 turn/steer 를 보내지 않는다.
  if (s.turn?.ambient) s.turn.req.abort.abort();
  if (s.goal?.status === "active") void s.server.request("thread/goal/set", { threadId: s.threadId, origin: "user", status: "paused" }, 10_000).catch(() => {});
  if (s.turn?.turnId) void s.server.request("turn/interrupt", { threadId: s.threadId, turnId: s.turn.turnId }, 10_000).catch(() => {});
  const turn = s.turn;
  if (turn?.ambient) setTimeout(() => { if (s.turn === turn) closeCodexSession(key); }, INTERRUPT_GRACE_MS).unref();
}

/**
 * 스레드를 lastTurnId 턴까지(포함) 복사해 새 스레드를 만들고 그 id 를 돌려준다(app-server thread/fork).
 * 원래 탭의 app-server 에서 하면 fork 가 내는 thread/started 가 그 탭의 threadId 를 덮어쓴다 — 잠깐 쓰는 프로세스를 따로 띄운다.
 * 새 스레드는 디스크에 남으므로, 새 탭은 첫 턴에 평소처럼 thread/resume 으로 이어 간다.
 */
export async function forkCodexThread(
  runtime: CodexRuntime,
  req: { threadId: string; lastTurnId: string; cwd: string; model?: string;
  effort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent"; policy: PermissionPolicy; log?: (line: string) => void },
): Promise<string> {
  const server = new CodexAppServer({
    log: req.log,
    onNotification: () => {},
    onServerRequest: async () => {
      throw new Error(mt("prompt.codex.forkNoRequests"));
    },
    onExit: () => {},
  });
  try {
    await server.start(runtime.codexPath, runtime.env, req.cwd);
    const map = POLICY_TO_APPSERVER[req.policy];
    const r = await server.request<{ thread?: { id?: string } }>(
      "thread/fork",
      { threadId: req.threadId, lastTurnId: req.lastTurnId, cwd: req.cwd, model: req.model ?? null, approvalPolicy: map.approvalPolicy, approvalsReviewer: map.approvalsReviewer, sandbox: map.sandbox, excludeTurns: true },
      30_000,
    );
    const id = r.thread?.id;
    if (!id) throw new Error(mt("session.error.codexForkNoId"));
    return id;
  } finally {
    server.close();
  }
}

/** `$` 목록은 작업 폴더별로 잠깐 재사용한다 — 입력창을 열 때마다, 보낼 때마다 app-server 에 묻지 않게. */
const MENTIONS_TTL_MS = 60_000;
/** complete: 앱 목록까지 받았는지(못 받고 끝났어도 true — 더 기다릴 게 없다). */
const mentionCache = new Map<string, { at: number; list: CodexMention[]; complete: boolean }>();
/**
 * 앱 목록은 스킬보다 훨씬 늦다(실측 28초). 폴더마다 목록 받기는 하나만 돌린다 — 겹쳐 물으면 같은 것을 기다린다.
 * skills 는 스킬만 받은 목록, all 은 앱까지(앱을 못 받으면 스킬만) 받은 목록. 하나의 app-server 로 차례로 묻는다.
 */
const mentionJobs = new Map<string, { skills: Promise<CodexMention[]>; all: Promise<CodexMention[]> }>();
const APPS_TIMEOUT_MS = 60_000;

/** 이 app-server 로 스킬·앱 목록을 묻는다. 앱 목록은 실험 기능이라 실패하거나 늦으면 스킬만 준다. */
async function codexMentions(server: CodexAppServer, cwd: string): Promise<CodexMention[]> {
  const hit = mentionCache.get(cwd);
  if (hit?.complete && Date.now() - hit.at < MENTIONS_TTL_MS) return hit.list;
  const [skills, apps] = await Promise.all([
    server.request("skills/list", { cwds: [cwd] }, 10_000).catch(() => null),
    server.request("app/list", { limit: 200 }, 8_000).catch(() => null),
  ]);
  const list = codexMentionsFrom(skills, apps);
  // 이 턴용 app-server 가 앱까지 못 받았으면 입력창 쪽이 받은 더 긴 목록을 덮지 않는다
  if (apps || !mentionCache.get(cwd)?.complete) mentionCache.set(cwd, { at: Date.now(), list, complete: apps !== null });
  return list;
}

/** 새 턴과 추가 입력에서 첨부 이미지와 스킬·앱을 똑같이 전달한다. */
async function codexUserInput(s: LiveCodex, text: string, images: { filePath: string }[]) {
  const mentions = /\$[A-Za-z0-9_:-]/.test(text) ? findCodexMentions(text, await mentionsForTurn(s.server, s.cwd)) : [];
  return [
    ...images.map(i => ({ type: "localImage", path: i.filePath })),
    { type: "text", text },
    ...mentions.map(m => ({ type: m.kind === "skill" ? "skill" : "mention", name: m.name, path: m.path })),
  ];
}

/**
 * 보낼 때 쓸 `$` 목록. 보내기를 늦추지 않게 캐시가 있으면 오래됐어도 그대로 쓰고 뒤에서 새로 받는다.
 * 캐시가 없으면 빠른 스킬 목록만 잠깐 묻는다 — 앱 목록은 네트워크를 타서 기다리지 않는다.
 */
async function mentionsForTurn(server: CodexAppServer, cwd: string): Promise<CodexMention[]> {
  const hit = mentionCache.get(cwd);
  if (!hit || Date.now() - hit.at >= MENTIONS_TTL_MS) void codexMentions(server, cwd).catch(() => {});
  if (hit) return hit.list;
  const skillsOnly = codexMentionsFrom(await server.request("skills/list", { cwds: [cwd] }, 3_000).catch(() => null), null);
  // 그사이 뒤에서 앱까지 받아졌으면 그걸 쓴다
  return mentionCache.get(cwd)?.list ?? skillsOnly;
}

/** 이 폴더의 목록 받기를 새로 시작한다. app-server 는 앱 목록까지 끝나면(성공·실패·시간 초과) 닫는다. */
function startMentionJob(runtime: CodexRuntime, cwd: string, log?: (line: string) => void) {
  const startedAt = Date.now();
  // app/list 응답은 30초 가까이 걸리지만, 서버는 같은 목록을 app/list/updated 알림으로 1초 안에 먼저 보낸다(0.162.1 실측).
  // 먼저 오는 쪽을 쓴다. 비어 있는 알림(캐시가 빈 첫 실행 등)은 믿지 않고 응답을 기다린다.
  let earlyApps: (apps: unknown) => void = () => {};
  const appsUpdated = new Promise<unknown>((resolve) => (earlyApps = resolve));
  const server = new CodexAppServer({
    log,
    onNotification: (method, params) => {
      const data = (params as { data?: unknown } | null)?.data;
      if (method === "app/list/updated" && Array.isArray(data) && data.length > 0) earlyApps(params);
    },
    onServerRequest: async () => {
      throw new Error("unexpected request");
    },
    onExit: () => {},
  });
  const skillsResp = withTimeout(
    (async () => {
      await server.start(runtime.codexPath, runtime.env, cwd);
      return server.request("skills/list", { cwds: [cwd] }, 10_000).catch(() => null);
    })(),
    20_000,
    "skills/list",
  );
  const skills = skillsResp.then((r) => {
    const list = codexMentionsFrom(r, null);
    // 이미 앱까지 받은 목록(턴 쪽이 받았을 수 있다)을 스킬만으로 덮지 않는다
    if (!mentionCache.get(cwd)?.complete) mentionCache.set(cwd, { at: Date.now(), list, complete: false });
    return list;
  });
  const all = skillsResp
    .then((r) =>
      Promise.race([server.request("app/list", { limit: 200 }, APPS_TIMEOUT_MS), appsUpdated])
        .then((apps) => ({ list: codexMentionsFrom(r, apps), apps: true }))
        .catch(() => ({ list: codexMentionsFrom(r, null), apps: false })),
    )
    .then(({ list, apps }) => {
      // 앱을 못 받았는데 이 받기가 시작된 뒤에 턴 쪽이 앱까지 받아 뒀으면 그것을 지키고 돌려준다(그 전 캐시는 오래돼 새 스킬이 빠져 있다)
      const cur = mentionCache.get(cwd);
      if (!apps && cur?.complete && cur.at >= startedAt) return cur.list;
      mentionCache.set(cwd, { at: Date.now(), list, complete: true });
      return list;
    })
    .finally(() => server.close());
  // 아무도 기다리지 않을 때 실패해도 처리되지 않은 거부로 남지 않게
  skills.catch(() => {});
  all.catch(() => {});
  const job = { skills, all };
  void all.catch(() => {}).finally(() => {
    if (mentionJobs.get(cwd) === job) mentionJobs.delete(cwd);
  });
  return job;
}

/**
 * 입력창의 `$` 목록. 턴을 돌리지 않아 비용이 없다.
 * 스킬(1~2초)이 오면 바로 돌려주고(complete:false), 앱 목록은 같은 app-server 로 뒤에서 마저 받는다.
 * full 이면 앱 목록까지 기다려 돌려준다 — 입력창은 먼저 스킬을 보여 주고 full 로 한 번 더 묻는다.
 */
export async function listCodexMentions(
  runtime: CodexRuntime,
  cwd: string,
  log?: (line: string) => void,
  full = false,
): Promise<{ list: CodexMention[]; complete: boolean }> {
  const hit = mentionCache.get(cwd);
  const fresh = !!hit && Date.now() - hit.at < MENTIONS_TTL_MS;
  if (fresh && hit.complete) return { list: hit.list, complete: true };
  // 오래됐거나 앱까지 못 받은 캐시(턴 쪽이 스킬만 받은 경우 등)면 다시 받는다 — 이미 받는 중이면 그것을 기다린다
  let job = mentionJobs.get(cwd);
  if (!job) {
    job = startMentionJob(runtime, cwd, log);
    mentionJobs.set(cwd, job);
  }
  if (full) return { list: await job.all, complete: true };
  if (fresh) return { list: hit.list, complete: false };
  return { list: await job.skills, complete: false };
}

/**
 * 지금 구독 한도를 묻는다(app-server account/rateLimits/read). 턴을 돌리지 않아 모델 호출·비용이 없다.
 * 기록 파일의 한도는 Codex 로 대화해야 새로 생기므로, 새로고침 버튼은 이걸로 바로 받아 온다.
 */
export async function readCodexRateLimits(runtime: CodexRuntime, cwd: string, log?: (line: string) => void): Promise<unknown> {
  const server = new CodexAppServer({
    log,
    onNotification: () => {},
    onServerRequest: async () => {
      throw new Error("unexpected request");
    },
    onExit: () => {},
  });
  // 시작(initialize)부터 답까지 한꺼번에 시간을 잰다 — 시작이 멈추면 요청별 제한만으로는 2분 넘게 기다린다.
  const run = (async () => {
    await server.start(runtime.codexPath, runtime.env, cwd);
    return server.request("account/rateLimits/read", { excludeResetCreditDetails: true });
  })();
  try {
    return await withTimeout(run, 25_000, "account/rateLimits/read");
  } finally {
    server.close();
  }
}

/**
 * 돌고 있는 턴에 지시를 끼워 넣는다(app-server turn/steer). 턴이 끝나기를 기다리지 않고 모델이 다음 걸음부터 반영한다.
 * expectedTurnId 로 "지금 그 턴" 인지 서버가 확인한다 — 그 사이 턴이 끝났으면 실패하고, 호출자는 대기열에 남긴다.
 * 리뷰·압축 턴은 끼워 넣을 수 없다(activeTurnNotSteerable).
 */
export async function steerCodexTurn(sessionKey: string, text: string, images: { filePath: string }[]): Promise<void> {
  const s = live.get(sessionKey);
  const t = s?.turn;
  if (!s || s.dead || !t?.turnId || !s.threadId) throw new Error(mt("session.error.codexNothingToSteer"));
  const input = await codexUserInput(s, text, images);
  if (s.turn !== t || s.dead || t.req.abort.signal.aborted) throw new Error(mt("session.error.codexNothingToSteer"));
  await s.server.request("turn/steer", { threadId: s.threadId, input, expectedTurnId: t.turnId }, 15_000);
}

/** 폴백: SDK exec 경로. 한 턴 = runStreamed 한 번, thread.started 의 id 로 다음 턴 resumeThread. */
export async function runCodexTurnExec(runtime: CodexRuntime, req: CodexTurnRequest): Promise<void> {
  req.onSteerReady?.(false);
  // SDK 는 실행 파일을 shell 없이 띄운다 — Windows 의 codex.cmd 가 .exe 를 가리키면 그것을 준다.
  // node <js> 나 cmd.exe 를 거쳐야 하는 경우는 SDK 로 띄울 수 없다(.cmd 를 넘기면 EINVAL) — 무엇을 하면 되는지 알려 준다.
  const spec = launchSpec(runtime.codexPath, []);
  if (spec.shell || spec.args.length > 0) throw new Error(mt("main.error.codexCmdUnsupported", { path: runtime.codexPath }));
  const codex = new Codex({ codexPathOverride: spec.command, env: runtime.env });
  const threadOptions: ThreadOptions = {
    workingDirectory: req.cwd,
    skipGitRepoCheck: true,
    approvalPolicy: "never",
    model: req.model,
    modelReasoningEffort: req.effort as ThreadOptions["modelReasoningEffort"],
    ...POLICY_TO_THREAD[req.policy],
  };
  const thread = req.sessionId ? codex.resumeThread(req.sessionId, threadOptions) : codex.startThread(threadOptions);
  const input = req.images.length > 0 ? buildCodexInput(req.images.map((i) => i.filePath), req.prompt) : req.prompt;
  const ctx = { model: req.model, startedAt: Date.now() };
  let streamed = false;
  try {
    const { events } = await thread.runStreamed(input, { signal: req.abort.signal });
    for await (const event of events) {
      streamed = true;
      for (const e of mapCodexEvent(event, Date.now(), ctx)) req.onEvent(e);
    }
  } catch (e) {
    if (req.abort.signal.aborted) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    if (!streamed && /experimental-json|unexpected argument|unrecognized|invalid.*argument/i.test(msg)) {
      throw new MsgError("session.msg.codexOutdated");
    }
    throw e;
  }
  if (typeof thread.id === "string" && thread.id && thread.id !== req.sessionId) {
    req.onEvent({ type: "session", ts: Date.now(), sessionId: thread.id, provider: "codex", model: req.model });
  }
}

/**
 * 진행 중인 턴에 권한 변경을 반영한다. app-server 는 턴 도중 승인 정책·샌드박스를 바꿀 수 없다 —
 * 풀어 주는 변경은 이후 승인 요청에 대신 답하는 것으로 바로 적용하고(샌드박스는 다음 턴부터), 조이는 변경은 다음 턴부터다
 * (턴을 "묻지 않음" 으로 시작했으면 요청이 아예 오지 않는다).
 */
const goalSettingsUpdates = new WeakMap<LiveCodex, Promise<void>>();
const goalSettingsEpochs = new WeakMap<LiveCodex, number>();

/** Goal continuations bypass runCodexTurn; update their server-side defaults in order. */
export function applyCodexGoalSettings(sessionKey: string, settings: Pick<CodexTurnRequest, "model" | "effort" | "codexMode">): Promise<void> {
  const s = live.get(sessionKey);
  if (!s || s.dead || s.goal?.status !== "active" || !s.threadId) return Promise.resolve();
  const epoch = goalSettingsEpochs.get(s);
  const update = (goalSettingsUpdates.get(s) ?? Promise.resolve()).catch(() => {}).then(async () => {
    if (s.dead || live.get(sessionKey) !== s || s.goal?.status !== "active" || goalSettingsEpochs.get(s) !== epoch) return;
    try {
      await s.server.request("thread/settings/update", {
        threadId: s.threadId,
        collaborationMode: codexCollaborationMode(settings.codexMode ?? "default", settings.model || s.model, settings.effort),
      });
    } catch (error) {
      if (s.dead || live.get(sessionKey) !== s || s.goal?.status !== "active" || goalSettingsEpochs.get(s) !== epoch) return;
      s.goal = null;
      s.onGoalChanged?.(null);
      closeCodexSession(sessionKey);
      throw error;
    }
  });
  goalSettingsUpdates.set(s, update);
  return update;
}

export async function applyCodexPolicy(sessionKey: string, policy: PermissionPolicy): Promise<"applied" | "next-turn" | "none"> {
  const s = live.get(sessionKey);
  if (!s || s.dead) return "none";
  const rank: Record<PermissionPolicy, number> = { ask: 0, auto_edit: 1, auto_review: 2, full: 3 };
  // 검토 에이전트는 턴 도중에 붙일 수 없다 — auto_review 로 바꾸면 이번 턴은 지금처럼 사람이 답하고 다음 턴부터 바뀐다.
  const loosening = policy !== "auto_review" && rank[policy] >= rank[s.policy];
  s.policy = policy;
  // 목표의 후속 턴은 runCodexTurn을 거치지 않는다. 서버의 다음 턴 기본값도 지금 바꾼다.
  if (s.goal?.status === "active" && s.threadId) {
    const map = POLICY_TO_APPSERVER[policy];
    try {
      await s.server.request("thread/settings/update", { threadId: s.threadId, approvalPolicy: map.approvalPolicy, approvalsReviewer: map.approvalsReviewer, sandboxPolicy: map.sandboxPolicy });
    } catch (error) {
      if (s.dead || live.get(sessionKey) !== s) return "none";
      // 변경을 거절한 서버가 이전 권한으로 목표를 계속 실행하게 두지 않는다.
      if (s.goal?.status === "active") {
        s.goal = null;
        s.onGoalChanged?.(null);
        closeCodexSession(sessionKey);
      }
      throw error;
    }
  }
  return loosening ? "applied" : "next-turn";
}
