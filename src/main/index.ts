import { HarnessService } from "./harness";
import { confirmationSource } from "./harness-confirmation";
import type { HarnessAction } from "@shared/harness";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { isWithin } from "./path-within";
import { sameCwdOrNull } from "@shared/any-path";
import { existsSync, rmSync, mkdirSync, readdirSync, realpathSync, readFileSync, writeFileSync, chmodSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { homedir, networkInterfaces, tmpdir, userInfo } from "node:os";
import {
  nativeTheme,
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  Notification,
  nativeImage,
  powerMonitor,
  protocol,
  session,
  shell,
  systemPreferences,
  webContents,
  type MenuItemConstructorOptions,
} from "electron";
import { isPermissionPolicy, type PermissionAnswer, type PermissionPolicy } from "@shared/chat-events";
import { CHAT_ATTACHMENT_SCHEME } from "@shared/chat-image-source";
import { CODEX_CONTROL_COMMANDS, type CodexControlCommand } from "@shared/codex-controls";
import { isCodexSlashCommand } from "@shared/app-commands";
import { isThemeMode } from "@shared/theme";
import { accelerator, yieldsToTerminal, type AppShortcut } from "@shared/app-shortcuts";
import { intlLocale, isLanguageSetting, resolveLocale, LANGUAGE_SETTING_DEFAULT, LOCALES, type Locale } from "@shared/i18n/locale";
import { appMsg, mainI18n, mt, setMainLocale } from "./i18n";
import { legacyWorktreeDir, migrateUserData, removeLegacyInstall, type UserDataMigration } from "./legacy-name";
import { msgText, type Msg, type MsgKey } from "@shared/i18n/msg";
import { NOTIFY_ON_DONE_DEFAULT, isNewTabPolicy, isNotifyOnDone, shouldNotifyDone, PROVIDERS, IPC, HTML_PREVIEW_PARTITION, MAX_CONCURRENT_DEFAULT, MAX_CONCURRENT_MAX, MAX_CONCURRENT_MIN, SESSION_IDLE_MINUTES_DEFAULT, SESSION_IDLE_MINUTES_MAX, SESSION_IDLE_MINUTES_MIN, type AppSettingsDto, type AppInfoDto, type UpdateCheckDto, type UpdateRunResult, type UpdateStatusDto, type ChatEventEnvelope, type ChatSendDto, type ChatSendResult, type CompactResult, type ControlOpenDto, type InstallStatusDto, type CliCandidateDto, type CliDiagnosticsDto, type CliStatusDto, type OverrideSetResultDto, type Provider, type RendererErrorDto, type SessionConfigDto, type ShortcutName, type SwitchProviderDto, type UsageSettingsDto, type VerifyStartResult, type FanoutStartDto, type FanoutStartResult, type FanoutCompareDto, type FanoutAdoptResult, type RateLimitWindowDto, type UsageStatusDto, type MobileStatusDto, type WorkspaceStateDto, type ManagedWorktreeDto, SearchResultDto } from "@shared/ipc";
import {
  periodRange,
  summarizeUsage,
  usageCsv,
  type UsageFilter,
} from "@shared/usage";
import { tabCwd, tabTitle, tabsUsingPath, type WorktreeMeta } from "@shared/workspace-model";
import {
  chatAttachmentResponse,
  discardChatImageFiles,
  forkChatAttachments,
  prepareChatImages,
  saveChatImages,
  toHistoryImages,
  type PreparedChatImage,
} from "./chat-attachments";
import { forkClaudeSession, setClaudeSessionIdleMs, type ClaudeRuntime } from "./claude-adapter";
import { buildCliDiscovery, codexSupportsNoDaemon, type CliDiscovery } from "./cli-discovery";
import { claudeExecutableFor } from "./cli-launch";
import { ADD_TO_USER_PATH_PS, appendPathEntry, encodePowerShell, parseUserPathResult, pathListHas, windowsCliBinDir, windowsCmdShim, windowsShShim, type UserPathResult } from "./cli-shim";
import { sanitizeCliEnv } from "./cli-env";
import { ShellCliMonitor } from "./cli-watch";
import { SlashCommandCache } from "./claude-commands";
import { fetchMcpStatus } from "./claude-mcp";
import { currentCodexBackgroundJobs, onCodexBackgroundJobsChanged, forkCodexThread, isolatedCodexPredictionRuntime, listCodexMentions, readCodexRateLimits, setCodexSessionIdleMs, type CodexRuntime } from "./codex-adapter";
import { setAgySessionIdleMs, type AgyRuntime } from "./agy-adapter";
import { setCodexHookDir } from "./codex-lang-hooks";
import { CodexPredictions, generateCodexPrediction } from "./codex-prediction";
import { Dictation } from "./dictation";
import { isDictationModel } from "@shared/dictation";
import { buildReviewPrompt, validateReviewRequest, reviewPermissionDecision, reviewScopeParams, reviewTabTitle } from "@shared/cross-review";
import { handoffBriefPrompt, handoffNotePermission, NOTE_FILE } from "@shared/handoff";
import { lastReplyText } from "@shared/session-state";
import { parseCron } from "@shared/cron";
import { PreviewServer } from "./preview-server";
import { VIDEO_PREVIEW_SCHEME, VideoPreviews } from "./video-preview";
import { HTML_PREVIEW_SCHEME, HtmlPreviews, protectHtmlPreview, readHtmlPreview } from "./html-preview";
import { browserNetFailures, clearBrowserNetFailures, lockBrowserPermissions, watchBrowserNetwork } from "./browser-net";
import { browserConsoleLines, watchBrowserConsole } from "./browser-console";
import type { BrowserRect, KeyInput } from "@shared/browser-control";
import { fetchDocImage, fetchFavicon } from "./browser-favicon";
import { encryptPlaintextCookies, forgetSessionCookies, restoreSessionCookies, saveSessionCookies } from "./browser-cookies";
import { BROWSER_PARTITION } from "./browser-net";
import { attachWebviewHandlers, cancelDownload, probeUrl, showDownload, watchBrowserDownloads } from "./browser-webview";
import { importCookies, importSupported, listSites, listSources } from "./browser-import";
import { BackgroundJobWatcher } from "./background-jobs";
import type { BackgroundJobDto } from "@shared/background-jobs";
import { BackgroundTaskRegistry } from "./bg-tasks";
import { VerifyRunner, suggestForCwd } from "./verify";
import { VerificationFeedbackRunner } from "./verification-feedback";
import { VerificationFeedbackStore } from "./verification-feedback-store";
import { verificationRevision } from "./verification-revision";
import type { FeedbackStartOptions } from "@shared/verification-feedback";
import { invalidateModels, listModels } from "./models";
import { OrchError, Orchestrator, workerSnapshotFrom } from "./orchestration";
import { runSettled, runSummary } from "@shared/orchestration";
import { parseVerifyCommands } from "@shared/verify";
import { FANOUT_PROMPT_EXCERPT, FANOUT_SUMMARY_EXCERPT, allSettled, changeStats, excerpt, fanoutTabTitle, validateFanoutRequest, variantLabel } from "@shared/fanout";
import type { FanoutEvent, FanoutVariant, VerifyEvent } from "@shared/chat-events";
import { ControlServer, controlPipeName } from "./control-server";
import { writeFileView, listDirectory, locateFiles, readFileView, createPath, renamePath, resolveDeletable, realish, repoRoot } from "./files";
import { gitChanges, gitCommit, gitDiffFor, gitInfo, gitRevert } from "./git";
import {
  applyPatch,
  listManagedWorktrees,
  worktreeCreate,
  worktreeMerge,
  worktreePatch,
  worktreeRemove,
  worktreeSnapshot,
  worktreeSlug,
  worktreeStatus,
} from "./worktree";
import { draftCommitMessage } from "./git-draft";
import { ScheduleStore } from "./schedule-store";
import { ScheduleEngine } from "./schedule-engine";
import { runPrecheckCommand } from "./precheck";
import { isScheduleWorkspace, runReason, type Run, type Schedule, type ScheduleTarget } from "@shared/schedules";
import { createFileLogger, type FileLogger } from "./logger";
import { observePerf, performanceNotice, startPerformanceDiagnostics } from "./performance-diagnostics";
import { brewUpgrade, caskVersion, compareVersions, fetchLatestRelease, type UpdateProgress } from "./app-update";
import { winDownloadUpdate, winQuitAndInstall } from "./app-update-win";
import { Store } from "./persistence";
import { readSubagentHistory } from "./subagent-history";
import { RendererState } from "./renderer-state";
import { HOOK_APPEND_SCRIPT, claudeHookCmdFile, claudeHookSettings, shellQuote } from "./transcript-mirror";
import { cmdQuote, nodeCmdWrapper } from "./win-proc";
import { dotBitmap } from "./badge-dot";
import { AttentionTracker } from "./attention";
import { SnippetStore } from "./snippets";
import { LspManager } from "./lsp";
import { isLspServerId } from "@shared/lsp-servers";
import { ChatSearchWorker } from "./chat-search-worker";
import { readCliDefaultModel } from "./cli-defaults";
import {
  eventsToMarkdown,
  exportFileName,
} from "@shared/transcript-search";
import { PROVIDER_LABEL, SessionManager, summarizeToolInput } from "./session-manager";
import { codexRateLimitFromAppServer, UsageScanner, type CodexRateLimit } from "./transcripts";
import { MobilePairing, parseTailscaleSelf, tailscaleAddresses } from "./mobile-access";
import { MobileServer } from "./mobile-server";
import { notificationOptions, notificationTarget } from "./notification-target";
import { mobileRoutes, mobileStatics, MobileStream } from "./mobile-api";
import { TerminalManager } from "./terminals";
import { fetchUsageText } from "./claude-control";
import { AgyQuotaRefresher, fetchAgyQuota } from "./agy-usage";
import { initFolderTrust, isFolderTrusted, trustFolder, trustScope } from "./folder-trust";
import { mergeRateLimit, parseUsageText } from "./claude-events";
import { WorkspaceService } from "./workspaces";
import { OtterWindow } from "./otter-window";
import { OTTER_ROAM_RANGE, otterState, type OtterRoamTuning, type OtterState } from "@shared/otter";

// ===== userData 이관: 앱 이름이 바뀌면(ai-workbench → Atelier → Sudal) 폴더도 바뀐다 =====
// 세션 기록·설정·사용량 캐시를 옛 폴더에서 넘겨받는다(legacy-name.ts). userData 를 읽는 어떤 코드보다 먼저 한다.
{
  let migration: UserDataMigration = { kind: "none" };
  try {
    migration = migrateUserData(app.getPath("userData"), app.getPath("appData"));
  } catch (e) {
    console.error("[app] userData 이관 실패:", e);
  }
  if (migration.kind === "running") {
    // 옛 앱이 쓰는 폴더를 빼낼 수 없다. 빈 상태로 시작하면 다음에는 이관하지 않으므로 여기서 멈춘다.
    setMainLocale(resolveLocale(LANGUAGE_SETTING_DEFAULT, app.getPreferredSystemLanguages()));
    dialog.showErrorBox(mt("main.legacy.runningTitle"), mt("main.legacy.runningBody"));
    app.exit(0);
  }
}

// ===== 크래시 로그: main 콘솔 → userData/logs/main.log =====
// app.getPath("userData") 는 ready 전에도 쓸 수 있으므로 가장 먼저 붙인다.

const logger: FileLogger = createFileLogger(
  join(app.getPath("userData"), "logs"),
);
logger.patchConsole();
let diagnostics: ReturnType<typeof startPerformanceDiagnostics> | undefined;
// Codex 탭의 언어 리마인더 훅 스크립트가 사는 곳(codex-lang-hooks).
setCodexHookDir(join(app.getPath("userData"), "codex-hooks"));
console.log(
  `[app] sudal ${app.getVersion()} start (electron ${process.versions.electron}, ${process.platform}/${process.arch}${app.isPackaged ? "" : ", dev"})`,
);

process.on("uncaughtException", (e) =>
  console.error("[main] uncaughtException:", e),
);
process.on("unhandledRejection", (reason) =>
  console.error("[main] unhandledRejection:", reason),
);
// 정상 종료(clean-exit)와 외부 kill(SIGTERM 등)은 크래시가 아니므로 로그에 남기지 않는다.
const benignExit = (reason: string) =>
  reason === "clean-exit" || reason === "killed";
app.on("render-process-gone", (_e, _contents, details) => {
  if (benignExit(details.reason)) return;
  performanceNotice("renderer-gone", { reason: details.reason, exitCode: details.exitCode });
  console.error(
    `[main] render-process-gone: ${details.reason} (exit ${details.exitCode})`,
  );
});
app.on("child-process-gone", (_e, details) => {
  if (benignExit(details.reason)) return;
  performanceNotice("child-gone", { reason: details.reason, exitCode: details.exitCode });
  console.error(
    `[main] child-process-gone: ${details.type} ${details.reason} (exit ${details.exitCode}) ${details.name ?? ""}`,
  );
});

// ===== CLI discovery (lazy singleton) =====

let discovery: CliDiscovery | null = null;
function cliDiscovery(): CliDiscovery {
  discovery ??= buildCliDiscovery({
    overrideFilePath: join(app.getPath("userData"), "cli-overrides.json"),
  });
  return discovery;
}

let cliDefaultsReady: Promise<void> = Promise.resolve();
function refreshAvailableProviders(): Promise<void> {
  // 탐색은 직렬화한다. 이전 탐색이 늦게 끝나 최신 설정의 결과를 덮어쓰지 않게 한다.
  cliDefaultsReady = cliDefaultsReady.then(async () => {
    cliDiscovery().invalidate();
    const statuses = await Promise.all(PROVIDERS.map(async (provider) => ({ provider, status: await cliDiscovery().find(provider) })));
    workspaces.availableProviders = statuses.filter(({ status }) => status.installed).map(({ provider }) => provider);
  }).catch((error) => console.error("[cli] default provider discovery failed:", error));
  return cliDefaultsReady;
}

async function cliStatus(provider: Provider): Promise<CliStatusDto> {
  const status = await cliDiscovery().find(provider);
  // "기본 (CLI 설정)" 항목에 실제 모델 이름을 붙이기 위해 CLI 설정 파일의 기본 모델도 함께 준다.
  const defaultModel = readCliDefaultModel(provider, app.getPath("home")) ?? undefined;
  if (!status.installed || !status.path) return { ...status, defaultModel };
  // 설정 화면에 버전을 같이 보여주기 위해 후보 목록에서 같은 경로의 --version 결과를 꺼낸다.
  const candidates = await cliDiscovery().listCandidates(provider);
  const hit = candidates.find((c) => c.path === status.path);
  return { ...status, version: hit?.versionOutput, defaultModel };
}

// SDK 가 띄우는 CLI 에 줄 env — 사용자 셸 PATH 를 반영하고 HOME/SHELL 을 보정한다.
// 두 SDK 모두 env 를 지정하면 process.env 를 상속하지 않으므로 완전한 env 를 만들어 넘긴다.
async function sdkEnv(tabId?: string): Promise<Record<string, string>> {
  const baseEnv = await cliDiscovery().buildEnv();
  const home = app.getPath("home");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv))
    if (typeof v === "string") env[k] = v;
  // 앱이 Claude Code·Codex 안의 셸에서 실행됐을 때 상속되는 세션 표식을 뺀다 — CLI 가 중첩 세션으로 여겨 기록 저장을 끄면 터미널 모드 미러가 깨진다.
  const clean = sanitizeCliEnv(env);
  for (const k of Object.keys(env)) if (!(k in clean)) delete env[k];
  env.HOME = env.HOME || home;
  env.USERPROFILE = env.USERPROFILE || home;
  // Windows 에는 /bin/zsh 가 없다 — 넣으면 CLI 가 없는 셸을 띄우려 한다
  if (process.platform !== "win32") env.SHELL = env.SHELL || process.env.SHELL || "/bin/zsh";
  // 탭 안에서 부르는 `sudal` CLI 가 이 인스턴스(이 userData)에 붙게 — 개발·테스트 인스턴스가 사용자 앱을 건드리지 않게
  env.SUDAL_USERDATA = app.getPath("userData");
  // Windows 는 ~/.local/bin 같은 공통 자리가 없어서, 이 인스턴스 전용 shim 폴더를 PATH 앞에 두고 에이전트가 `sudal` 로 부르게 한다
  if (process.platform === "win32") {
    const bin = ensureWorkerShims();
    if (bin) env.PATH = `${bin};${env.PATH ?? ""}`;
  }
  // 탭의 에이전트가 자기 탭을 알 수 있게 — `active` 는 화면에서 고른 탭이지 호출한 에이전트의 탭이 아니다.
  // 탭 없이 띄우는 프로세스에는 남기지 않는다(앱이 다른 Sudal 탭의 셸에서 실행됐을 때 그 값이 새지 않게).
  if (tabId) env.SUDAL_TAB_ID = tabId;
  else delete env.SUDAL_TAB_ID;
  return env;
}

async function claudeRuntime(tabId?: string): Promise<ClaudeRuntime> {
  const cli = await cliDiscovery().find("claude");
  if (!cli.installed || !cli.path)
    throw new Error(cli.error || mt("main.error.claudeCliMissing"));
  const env = await sdkEnv(tabId);
  env.CLAUDE_AGENT_SDK_CLIENT_APP = `sudal/${app.getVersion()}`;
  // SDK 는 실행 파일을 shell 없이 띄워서 Windows 의 claude.cmd 는 못 받는다 — shim 이 가리키는 .exe·.js 를 넘긴다
  const executable = claudeExecutableFor(cli.path);
  if (!executable) throw new Error(mt("main.error.claudeCmdUnsupported", { path: cli.path }));
  return { pathToClaudeCodeExecutable: executable, env };
}

async function codexRuntime(tabId?: string): Promise<CodexRuntime> {
  const cli = await cliDiscovery().find("codex");
  if (!cli.installed || !cli.path)
    throw new Error(cli.error || mt("main.error.codexCliMissing"));
  return { codexPath: cli.path, env: await sdkEnv(tabId), onRateLimitsUpdated: applyLiveCodexRateLimits };
}

async function agyRuntime(tabId?: string): Promise<AgyRuntime> {
  const cli = await cliDiscovery().find("agy");
  if (!cli.installed || !cli.path)
    throw new Error(cli.error || mt("session.error.cli.notFound", { command: "agy" }));
  return { agyPath: cli.path, env: await sdkEnv(tabId) };
}

async function cliDiagnostics(): Promise<CliDiagnosticsDto> {
  const env = await cliDiscovery().buildEnv();
  const shellPathDirs = (env.PATH || "").split(delimiter).filter(Boolean);
  const appPathDirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
  // Windows 경로는 대소문자를 가리지 않는다
  const key = (d: string) => (process.platform === "win32" ? d.toLowerCase() : d);
  const appSet = new Set(appPathDirs.map(key));
  const missingInApp: CliDiagnosticsDto["missingInApp"] = [];
  for (const provider of PROVIDERS) {
    const status = await cliDiscovery().find(provider);
    if (!status.path) continue;
    const dir = dirname(status.path);
    if (!appSet.has(key(dir)) && !missingInApp.some((m) => m.dir === dir))
      missingInApp.push({ dir, provider });
  }
  return {
    // Windows 는 로그인 셸로 PATH 를 모으지 않는다
    loginShell: process.platform === "win32" ? "" : process.env.SHELL || "/bin/zsh",
    shellPathDirs,
    appPathDirs,
    missingInApp,
  };
}

// ===== Broadcast helpers =====

let mainWindow: BrowserWindow | null = null;
const dictation = new Dictation(app.getPath("userData"));
const chatSequences = new Map<string, number>();
let mainWindowReady = false;
/** 살아 있는 메인 창. 닫은 뒤의 객체나 수달 창은 아니다. */
function liveMainWindow(): BrowserWindow | null {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
}
/** 같은 폴더를 여러 탭이 동시에 열어도 한 번만 묻는다. */
const trustAsks = new Map<string, Promise<boolean>>();
/** 대화형 Claude Code 의 신뢰 창과 같다 — 기본 선택은 취소. */
async function ensureFolderTrust(cwd: string): Promise<boolean> {
  if (await isFolderTrusted(cwd)) return true;
  const { root } = await trustScope(cwd);
  let ask = trustAsks.get(root);
  if (!ask) {
    ask = (async () => {
      const opts = {
        type: "warning" as const,
        message: mt("main.trust.message"),
        detail: mt("main.trust.detail", { path: root }),
        buttons: [mt("main.trust.trust"), mt("main.trust.cancel")],
        defaultId: 1,
        cancelId: 1,
      };
      const win = liveMainWindow();
      const { response } = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
      if (response !== 0) return false;
      await trustFolder(root);
      return true;
    })().finally(() => trustAsks.delete(root));
    trustAsks.set(root, ask);
  }
  return ask;
}
/** 메인 창을 앞으로. 닫아 두었으면 새로 만든다(macOS 는 창을 다 닫아도 앱이 살아 있다). */
function showMainWindow(): { win: BrowserWindow; created: boolean } {
  const live = liveMainWindow();
  const win = live ?? (mainWindow = createWindow());
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  return { win, created: !live };
}
let otter: OtterWindow | null = null;
/** 탭마다 끝남(안 본 응답)이 생긴 시각. 수달이 끝남을 언제까지 보여 줄지 정한다. */
const otterDoneAt = new Map<string, number>();
let jobWatcher: BackgroundJobWatcher | null = null;
/** Claude Code 가 백그라운드로 돌리는 일(명령·하위 에이전트). SDK 가 살아 있는 전체 집합을 준다. */
const bgTasks = new BackgroundTaskRegistry();

/** 플러그인·Claude 작업·Codex 하위 에이전트를 같은 백그라운드 작업 줄에 표시한다. */
function allBackgroundJobs(): BackgroundJobDto[] {
  return [...(jobWatcher?.current() ?? []), ...bgTasks.current(), ...currentCodexBackgroundJobs()];
}

function sendBackgroundJobs() {
  const jobs = allBackgroundJobs();
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send(IPC.backgroundJobsChanged, jobs);
}

onCodexBackgroundJobsChanged(sendBackgroundJobs);

function onBackgroundJobFinished(job: BackgroundJobDto) {
  const tabId = sessions.tabForSessionId(job.sessionId);
  // 이 앱이 시킨 작업이 아니면(다른 터미널의 Claude Code) 알리지 않는다
  if (!tabId) return;
  const ok = job.status === "completed";
  attention.backgroundJob(tabId, !ok);
  notify(
    `${ok ? mt("main.notify.bgDone") : mt("main.notify.bgFailed")} · ${tabTitleOf(tabId)}`,
    `${job.label} — ${job.summary || job.title}`,
    tabId,
  );
}

/**
 * 턴이 끝난 뒤에도 도는 작업을 지켜본다. 두 갈래다 —
 * 플러그인 작업(백그라운드 Codex 등)은 프로세스가 앱에서 떨어져 나가 작업 목록 파일이 유일한 단서고,
 * Claude Code 가 백그라운드로 돌린 명령은 대화 이벤트로 시작을 알고 출력 파일 꼬리로 끝을 안다.
 */
let scheduleStore: ScheduleStore | null = null;
let scheduleEngine: ScheduleEngine | null = null;

/** 예약의 작업 경로. 격리 세션을 만들기 전 단계(precheck)는 여기서 돈다. */
/**
 * 예약 결과가 모이는 워크스페이스. 없으면 만든다 — 앱을 처음 깐 사람도 이 칸을 갖고 시작한다.
 * 예약마다 어디에 둘지 묻지 않는다. 결과는 언제나 한곳에 모이는 편이 찾기 쉽다.
 */
/**
 * 예약 워크스페이스의 이름을 지금 언어에 맞춘다. 앱이 만든 자리라 사람이 지은 이름이 아니다 —
 * 다만 사용자가 직접 바꾼 이름(어느 언어의 기본 이름도 아닌 것)은 건드리지 않는다.
 */
function syncScheduleWorkspaceName(): void {
  const ws = workspaces.state().model.workspaces.find((w) => w.builtin === "schedules");
  if (!ws) return;
  const name = mt("schedules.workspaceName");
  if (ws.name === name) return;
  const defaults = LOCALES.map((l) => mainI18n().getFixedT(l)("schedules.workspaceName"));
  if (defaults.includes(ws.name)) workspaces.updateWorkspace(ws.id, { name });
}

function scheduleWorkspaceId(): string | null {
  const found = workspaces.state().model.workspaces.find(isScheduleWorkspace);
  if (found) {
    // 표식이 생기기 전에 만든 것(이름으로 찾은 것)에는 표식을 붙여 둔다 — 그 뒤로는 이름을 바꿔도 찾는다
    if (!found.builtin) workspaces.updateWorkspace(found.id, { builtin: "schedules" });
    syncScheduleWorkspaceName();
    return found.id;
  }
  const made = workspaces.createWorkspace(mt("schedules.workspaceName"), "schedules");
  // 워크스페이스를 만들면 빈 탭이 따라온다. 예약은 제 탭을 따로 만드니 그건 치운다.
  if (made.tabId) workspaces.deleteTab(made.tabId);
  return made.workspaceId;
}

/** 예약이 돌 폴더. 예약에 적힌 것이 먼저고, 없으면(옛 예약) 워크스페이스 기본 경로로 읽는다. */
function cwdForTarget(target: ScheduleTarget): string | null {
  return target.cwd || null;
}

/** 예약 실행을 시작한다. 켜질 때 끝을 못 본 회차부터 정리한다. */
/** 예약 API. CLI 와 화면이 같은 구현을 쓴다 — 둘이 어긋나면 사용자가 본 것과 실제가 달라진다. */
/** 권한을 안 정한 새 예약은 설정의 "새 탭 기본 권한" 을 따른다. inherit 는 따를 탭이 없으니 ask. */
function defaultSchedulePolicy(): PermissionPolicy {
  const p = appSettings().newTabPolicy;
  return p === "inherit" ? "ask" : p;
}

function schedulesApi() {
      const store = scheduleStore;
      const engine = scheduleEngine;
      if (!store || !engine) throw new Error(mt("schedules.error.notReady"));
      return {
        list: () => scheduleSnapshot() as { schedules: (Schedule & { nextRunAt: number | null })[]; runs: Run[] },
        save: (input: Partial<Schedule> & { id?: string }) => {
          const now = Date.now();
          const existing = input.id ? store.schedule(input.id) : null;
          const enabled = input.enabled ?? existing?.enabled ?? true;
          const next: Schedule = {
            id: existing?.id ?? randomUUID(),
            name: input.name ?? existing?.name ?? mt("schedules.defaultName"),
            cron: input.cron ?? existing?.cron ?? "0 9 * * *",
            timezone: input.timezone ?? existing?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
            prompt: input.prompt ?? existing?.prompt ?? "",
            provider: input.provider ?? existing?.provider ?? "claude",
            ...(input.model ?? existing?.model ? { model: input.model ?? existing?.model } : {}),
            policy: input.policy ?? existing?.policy ?? defaultSchedulePolicy(),
            target: input.target ?? existing?.target ?? { kind: "fresh", worktree: false },
            ...(input.precheck ?? existing?.precheck ? { precheck: (input.precheck ?? existing?.precheck)! } : {}),
            enabled,
            missedRunGraceMinutes: input.missedRunGraceMinutes ?? existing?.missedRunGraceMinutes ?? 120,
            createdAt: existing?.createdAt ?? now,
            // 껐다 다시 켜면 그 시점부터 센다 — 꺼 둔 동안의 회차를 만회하지 않는다.
            activeSince: existing && existing.enabled === enabled ? existing.activeSince : now,
          };
          // 화면과 CLI 가 같은 문을 쓰므로 검증도 여기 둔다. 못 도는 예약을 그대로 저장하면
          // 목록에는 있는데 영영 안 도는 것이 되고, 사용자는 기다리다가 알게 된다.
          if (!next.name.trim()) throw new Error(mt("schedules.error.nameRequired"));
          if (!next.prompt.trim()) throw new Error(mt("schedules.error.promptRequired"));
          if (!parseCron(next.cron)) throw new Error(mt("schedules.error.cronInvalid"));
          if (!cwdForTarget(next.target)) throw new Error(mt("schedules.error.folderRequired"));
          store.upsertSchedule(next);
          sendAll(IPC.schedulesChanged, scheduleSnapshot());
          return next;
        },
        remove: (id: string) => {
          const had = store.schedule(id) !== null;
          store.removeSchedule(id);
          sendAll(IPC.schedulesChanged, scheduleSnapshot());
          return had;
        },
        runNow: (id: string) => engine.runNow(id),
        runs: (id: string) => store.runs(id),
      };
    
}

function startSchedules() {
  // 예약을 만들기 전에 칸을 먼저 둔다 — 처음 깐 사람도 사이드바에서 이 자리를 보고 시작한다.
  scheduleWorkspaceId();
  if (scheduleEngine) return;
  scheduleStore = new ScheduleStore(app.getPath("userData"));
  const store = scheduleStore;
  scheduleEngine = new ScheduleEngine({
    store,
    checkTarget: (target) => (cwdForTarget(target) ? null : runReason(mt, "schedules.msg.noFolder")),
    checkBudget: () => {
      const settings = usageSettings();
      if (!settings.monthlyBudgetUsd || settings.monthlyBudgetUsd <= 0) return null;
      const sum = querySummary({ ...periodRange("month", Date.now()), provider: "all" });
      // 예약은 사람이 안 보는 사이에 돈다 — 예산을 넘겼으면 조용히 멈추는 편이 낫다.
      return sum.totals.costUsd >= settings.monthlyBudgetUsd
        ? runReason(mt, "schedules.msg.budgetExceeded", { spent: sum.totals.costUsd.toFixed(2), budget: settings.monthlyBudgetUsd.toFixed(2) })
        : null;
    },
    // 선조건은 예약에 적힌 폴더에서 돈다. 격리 회차의 worktree 는 이 시점에 아직 없다 —
    // "무엇을 할 일이 있나" 는 원본을 보고 판단하는 것이 맞다.
    runPrecheck: async ({ command, timeoutMs, target }) =>
      runPrecheckCommand({ command, timeoutMs, cwd: cwdForTarget(target), env: await cliDiscovery().buildEnv() }),
    dispatch: async ({ schedule, run }) => dispatchSchedule(schedule, run),
    onRunChanged: (run) => {
      sendAll(IPC.schedulesChanged, scheduleSnapshot());
      notifyScheduleRun(run);
    },
    log: (line) => console.log(line),
  });
  scheduleEngine.start();
}

/** 격리 회차의 worktree를 몇 개까지 남길지. 결과를 되돌아볼 만큼은 남기되 무한히 쌓이지는 않게. */
const KEEP_ISOLATED_RUNS = 3;

/**
 * 오래된 격리 회차가 남긴 worktree와 탭을 치운다. 새 격리 회차를 띄우기 직전에 한 번 돈다 —
 * 격리를 안 쓰는 예약에는 아무 일도 일어나지 않는다.
 *
 * 강제로 지운다. 격리 폴더는 거의 항상 더럽다 — 예약이 만든 파일뿐 아니라 도구가 작업 디렉터리에
 * 쓰는 상태(.omc 등)가 매번 남는다. "더러우면 안 치운다" 로 두면 실기기에서 아무것도 치우지 못했다.
 *
 * 커밋된 작업은 그래도 남는다. 폴더만 지우고 브랜치는 `branch -d` 로 지우므로, 회차가 제 결과를
 * 커밋해 뒀으면 병합되지 않은 브랜치라 거부되어 살아남는다 — `git switch sudal/<이름>` 으로 꺼낸다.
 * 잃는 것은 커밋하지 않은 찌꺼기뿐이고, 그것도 최근 세 회차는 손대지 않는다.
 *
 * 돌고 있는 탭은 건드리지 않는다.
 */
async function sweepIsolatedRuns(scheduleId: string): Promise<void> {
  const store = scheduleStore;
  if (!store) return;
  const withTree = store.runs(scheduleId).filter((r) => r.worktree);
  const old = withTree.slice(KEEP_ISOLATED_RUNS);
  if (old.length === 0) return;
  const env = await cliDiscovery().buildEnv();
  for (const r of old) {
    if (r.tabId && sessions.isBusy(r.tabId)) continue;
    const removed = await worktreeRemove(env, r.worktree!, { force: true }).catch((e: unknown) => ({
      ok: false as const,
      error: e instanceof Error ? e.message : String(e),
    }));
    if (!removed.ok) {
      console.log(`[schedule] worktree를 그대로 둡니다(${r.worktree!.path}): ${removed.error}`);
      continue;
    }
    // 폴더가 없어진 탭은 열어 둘 이유가 없다.
    if (r.tabId) workspaces.deleteTab(r.tabId);
    store.updateRun(r.id, { worktree: undefined });
  }
}

/** 예약 한 회차를 실제로 띄운다. 격리 세션이면 worktree 를 만들고, 아니면 정해 둔 탭에 보낸다. */
async function dispatchSchedule(schedule: Schedule, run: Run): Promise<{ tabId: string }> {
  const wsId = scheduleWorkspaceId();
  if (!wsId) throw new Error(mt("schedules.error.workspaceFailed"));
  const base = cwdForTarget(schedule.target);
  if (!base) throw new Error(mt("schedules.msg.noFolder"));
  let tabId: string;
  // 실제로 돌 경로. 격리면 worktree 안, 아니면 예약에 적힌 폴더다.
  // 이걸 안 들고 다니면 configure 가 원본 경로로 덮어써 격리가 풀린다(실제로 그랬다).
  let runCwd = base;
  if (schedule.target.worktree) {
    await sweepIsolatedRuns(schedule.id);
    const env = await cliDiscovery().buildEnv();
    const r = await worktreeCreate(base, env, {
      rootDir: worktreeRootDir(),
      slug: worktreeSlug(schedule.name),
    });
    if (!r.ok) throw new Error(r.error);
    // 제목에 "· 예약" 을 붙이지 않는다. 이 탭은 "예약" 워크스페이스 안에 있어 사이드바에서
    // "예약 > 아침 브리핑 · 예약" 으로 두 번 읽힌다.
    const made = workspaces.createTab(wsId, { cwd: r.worktree.path, worktree: r.worktree, title: schedule.name });
    if (!made) {
      // 탭을 못 만들면 방금 만든 worktree 는 아무도 모르는 디렉터리로 남는다. 되돌린다.
      // 되돌리기까지 실패하면 경로를 사유에 적는다. 조용히 삼키면 사람이 모르는 폴더가 계속 쌓인다.
      const undo = await worktreeRemove(env, r.worktree, { force: true }).catch((e: unknown) => ({
        ok: false as const,
        error: e instanceof Error ? e.message : String(e),
      }));
      throw new Error(
        undo.ok
          ? mt("schedules.error.sessionFailed")
          : mt("schedules.error.sessionFailedUndo", { path: r.worktree.path, detail: undo.error }),
      );
    }
    tabId = made;
    runCwd = r.worktree.path;
    scheduleStore?.updateRun(run.id, { worktree: r.worktree });
  } else {
    // 예약이 잡아 둔 제 탭에 회차를 쌓는다. 사용자가 닫았으면 다시 만든다.
    const pinned = schedule.pinnedTabId && workspaces.tab(schedule.pinnedTabId) ? schedule.pinnedTabId : null;
    if (pinned) {
      tabId = pinned;
      // 맥락은 이어 가지 않는다 — 회차마다 쌓이면 비용이 매일 오르고 결국 한도에 부딪힌다.
      // 지난 회차는 탭 기록에 그대로 남으므로 스크롤해서 비교할 수 있다.
      sessions.resetSession(tabId);
    } else {
      // cwd 를 명시한다. 그냥 만들면 활성 탭의 작업 경로를 물려받아,
      // 선조건은 워크스페이스 기본 경로에서 검사하고 실제 작업은 사용자가 보고 있던
      // 다른 worktree 에서 하는 일이 생긴다.
      const made = workspaces.createTab(wsId, { cwd: base, title: schedule.name });
      if (!made) throw new Error(mt("schedules.error.sessionFailed"));
      tabId = made;
      scheduleStore?.upsertSchedule({ ...schedule, pinnedTabId: made });
    }
  }
  // 어디서 돌았는지 먼저 남긴다. 보내기가 실패해도 만들어 둔 세션을 이력에서 찾아갈 수 있어야 한다.
  scheduleStore?.updateRun(run.id, { tabId });
  // 권한·provider 는 예약에 박아 둔 것을 강제한다. 새로 만든 세션이라 남의 작업에 닿지 않는다.
  // 모델도 예약에 적힌 것으로 못박는다. 비워 두면 활성 탭에서 물려받은 모델로 돈다.
  sessions.configure(tabId, { provider: schedule.provider, policy: schedule.policy, cwd: runCwd, model: schedule.model ?? "" });
  const sent = await handleChatSend(tabId, { text: schedule.prompt, images: [] });
  if (!sent.ok) throw new Error(sent.error);
  return { tabId };
}

/** 화면에 줄 예약 목록(다음 실행 시각과 최근 회차 포함). */
function scheduleSnapshot() {
  const store = scheduleStore;
  const engine = scheduleEngine;
  if (!store || !engine) return { schedules: [], runs: [] };
  return {
    schedules: store.schedules().map((s) => ({ ...s, nextRunAt: engine.nextRunAt(s) })),
    runs: store.schedules().flatMap((s) => store.runs(s.id).slice(0, 10)),
  };
}

/** 끝난 회차를 알린다. 사람이 안 보는 사이에 도는 일이라 결과는 알려 줘야 한다. */
function notifyScheduleRun(run: Run) {
  if (run.status === "completed" || run.status === "pending" || run.status === "running") return;
  const store = scheduleStore;
  const name = store?.schedule(run.scheduleId)?.name ?? mt("schedules.defaultName");
  if (run.status === "needs_action") {
    notify(mt("schedules.notify.needsAction", { name }), run.snapshot.prompt.slice(0, 80), run.tabId ?? undefined);
    return;
  }
  if (run.status.startsWith("skipped_")) return; // 건너뜀은 조용히 — 이력에 남는다
  notify(mt("schedules.notify.failed", { name }), run.reason ? msgText(mainI18n(), run.reasonMsg, run.reason) : run.status, run.tabId ?? undefined);
}

function startBackgroundJobWatcher() {
  if (jobWatcher) return;
  jobWatcher = new BackgroundJobWatcher({ onChanged: () => sendBackgroundJobs(), onFinished: onBackgroundJobFinished });
  void jobWatcher.start();
}

function sendAll(channel: string, ...args: unknown[]) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, ...args);
  }
  // 휴대폰 화면도 같은 대화 이벤트를 받는다. 탭이 바뀌면 목록을 다시 받으라고만 알린다.
  if (mobileStream.size > 0) {
    if (channel === IPC.chatEvent) mobileStream.send("chat", args[0]);
    else if (channel === IPC.wsChanged) mobileStream.send("tabs", null);
  }
}

function notifyIfUnfocused(title: string, body: string, tabId?: string) {
  const focused = BrowserWindow.getAllWindows().some((w) => w.isFocused());
  if (focused) return;
  notify(title, body, tabId);
}

/** 수달 말풍선. 사람이 해야 할 일과 결과만 말한다 — 일하는 중·쉬는 중에는 말하지 않는다. */
function otterBubble(s: OtterState): string | null {
  const many = s.count > 1;
  switch (s.mood) {
    case "waiting":
      return many ? mt("main.otter.bubble.waitingMany", { count: s.count }) : mt("main.otter.bubble.waiting", { title: s.title ?? "" });
    case "error":
      return many ? mt("main.otter.bubble.errorMany", { count: s.count }) : mt("main.otter.bubble.error", { title: s.title ?? "" });
    case "done":
      return many ? mt("main.otter.bubble.doneMany", { count: s.count }) : mt("main.otter.bubble.done", { title: s.title ?? "" });
    case "limit":
      return s.limitUntil
        ? mt("main.otter.bubble.limitAt", { time: new Date(s.limitUntil).toLocaleTimeString(intlLocale(mainI18n().language as Locale), { hour: "2-digit", minute: "2-digit" }) })
        : mt("main.otter.bubble.limit");
    default:
      return null;
  }
}

/**
 * 객체 이벤트를 받기 위해 최근 알림은 붙잡아 둔다. 타임아웃 close 뒤에도 알림 센터에 남을 수 있다.
 * Windows의 이동 대상은 알림 XML에 있어 이 보관 한도나 앱 재시작에 의존하지 않는다.
 */
const liveNotifications: Notification[] = [];

function openNotificationTab(tabId?: string | null) {
  const tab = tabId ? workspaces.tab(tabId) : undefined;
  if (tabId && tab) {
    if (!tab.open) workspaces.reopenTab(tabId);
    workspaces.activateTab(tabId);
    deliverControlOpen({ kind: "tab", tabId });
  }
  showMainWindow();
}

function registerNotificationActivation() {
  if (process.platform !== "win32") return;
  // Electron은 등록 전에 들어온 클릭도 전달한다. 워크스페이스·첫 창 준비 후 등록한다.
  Notification.handleActivation((details) => {
    const tabId = notificationTarget(details);
    if (tabId !== undefined) {
      console.log(`[notify] activate tab=${tabId ?? "none"}`);
      openNotificationTab(tabId);
    }
  });
}

function notify(title: string, body: string, tabId?: string) {
  if (!Notification.isSupported()) {
    console.log(`[notify] 이 환경은 알림을 지원하지 않습니다: ${title}`);
    return;
  }
  console.log(`[notify] ${title} — ${body.slice(0, 60)}`);
  const n = new Notification(notificationOptions(title, body, tabId, process.platform));
  n.on("click", () => {
    const i = liveNotifications.indexOf(n);
    if (i >= 0) liveNotifications.splice(i, 1);
    // Windows는 객체 이벤트와 전역 activation이 함께 오므로 전역 처리에서만 이동한다.
    if (process.platform !== "win32") openNotificationTab(tabId);
  });
  n.on("failed", (_event, error) => console.warn(`[notify] failed: ${error}`));
  liveNotifications.push(n);
  if (liveNotifications.length > 20) liveNotifications.shift();
  n.show();
}

// ===== Persistence + workspaces + sessions =====
// app.getPath 는 ready 전에도 userData 를 돌려주지만, 안전하게 whenReady 뒤에 만든다.

let store: Store;
let rendererState: RendererState;
let workspaces: WorkspaceService;
let sessions: SessionManager;
let usage: UsageScanner;
let terminals: TerminalManager;
let slashCommands: SlashCommandCache;
let attention: AttentionTracker;
let snippets: SnippetStore;
let lsp: LspManager;
let chatSearch: ChatSearchWorker;

// ===== 휴대폰에서 이어 쓰기(Tailscale) =====
// 켜면 Tailscale 주소에만 웹 서버를 연다(mobile-server.ts). Tailscale 이 늦게 켜지거나 주소가 바뀌어도 따라가게 가끔 다시 본다.
const MOBILE_PORT = 47800;
let mobilePairing: MobilePairing;
let mobileServer: MobileServer | null = null;
let mobileError: string | null = null;
let mobileTimer: ReturnType<typeof setInterval> | null = null;
/** 휴대폰 화면의 실시간 스트림. 앱 화면에 보내는 대화 이벤트·탭 변화를 여기에도 흘린다(sendAll). */
const mobileStream = new MobileStream((id) => mobilePairing.has(id));

function mobileStatus(): MobileStatusDto {
  return {
    enabled: appSettings().mobileAccess,
    urls: (mobileServer?.addresses ?? []).map((a) => `http://${a}`),
    error: mobileError,
    code: mobilePairing.activeCode(),
    devices: mobilePairing.list(),
  };
}

/** Tailscale 이 이 기기의 주소라고 하는 것. CLI 를 못 찾거나 Tailscale 이 꺼져 있으면 null. */
async function tailscaleSelfAddresses(): Promise<string[] | null> {
  const candidates =
    process.platform === "win32"
      ? [join(process.env.ProgramFiles ?? "C:\\Program Files", "Tailscale", "tailscale.exe"), "tailscale"]
      : ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale", "tailscale"];
  for (const cli of candidates) {
    if (cli.includes("/") || cli.includes("\\")) {
      if (!existsSync(cli)) continue;
    }
    try {
      const { stdout } = await execFileAsync(cli, ["status", "--json"], { timeout: 4000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
      return parseTailscaleSelf(stdout);
    } catch (e) {
      // 다른 후보를 더 본다 — 끝내 못 읽으면 열지 않는다
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`[mobile] ${cli} status 실패:`, (e as Error).message.slice(0, 200));
    }
  }
  return null;
}

let mobileSyncing: Promise<void> = Promise.resolve();
/** 설정과 Tailscale 주소에 맞춰 서버를 열고 닫는다. 겹쳐 불려도 차례로 한다. */
function syncMobile(): Promise<void> {
  mobileSyncing = mobileSyncing.then(async () => {
    const enabled = appSettings().mobileAccess;
    // 대역만 보지 않고 Tailscale 이 자기 주소라고 한 것과 겹치는 것만 연다(다른 VPN·통신사 망이 같은 대역을 쓴다)
    const local = enabled ? tailscaleAddresses(networkInterfaces()) : [];
    const self = local.length > 0 ? await tailscaleSelfAddresses() : [];
    const hosts = local.filter((ip) => (self ?? []).includes(ip));
    const want = hosts.map((h) => (h.includes(":") ? `[${h}]:${MOBILE_PORT}` : `${h}:${MOBILE_PORT}`));
    const have = mobileServer?.addresses ?? [];
    const same = want.length === have.length && want.every((w) => have.includes(w));
    if (enabled && !mobileTimer) mobileTimer = setInterval(() => void syncMobile(), 15_000);
    if (!enabled && mobileTimer) {
      clearInterval(mobileTimer);
      mobileTimer = null;
    }
    if (same && (enabled ? want.length > 0 : true)) return;
    const before = JSON.stringify(mobileStatus());
    if (!enabled || hosts.length === 0) {
      mobileStream.closeAll();
      await mobileServer?.stop();
      mobileError = !enabled ? null : local.length > 0 && self === null ? "noTailscaleCli" : "noTailscale";
    } else {
      // 닫힌 탭은 목록에 없지만 id 는 남는다 — 예전에 받은 id 로 닫은 탭을 되살려 실행하지 못하게 열린 탭만 받는다
      const openTab = (tabId: string) => workspaces.tab(tabId)?.open === true;
      mobileServer ??= new MobileServer({
        pairing: mobilePairing,
        routes: mobileRoutes(
          {
            tabs: () => {
              const st = workspaces.state();
              return st.model.tabs
                .filter((t) => t.open)
                .map((t) => {
                  const s = sessions.snapshot(t.id);
                  return {
                    id: t.id,
                    title: tabTitle(t, mt("shared.untitledTab")),
                    workspace: st.model.workspaces.find((w) => w.id === t.workspaceId)?.name ?? null,
                    cwd: s.cwd ?? tabCwd(st.model, t),
                    provider: s.provider,
                    status: s.status,
                    waiting: sessions.pendingPermissions(t.id).length > 0,
                  };
                });
            },
            events: (tabId) => (openTab(tabId) ? sessions.events(tabId) : null),
            send: async (tabId, text) => {
              if (!openTab(tabId)) return { ok: false, error: "tab" };
              const r = await handleChatSend(tabId, { text });
              return r.ok ? { ok: true } : { ok: false, error: r.error ?? "send" };
            },
            abort: (tabId) => {
              if (openTab(tabId)) void sessions.abort(tabId);
            },
            answer: (tabId, requestId, allow) => {
              // 이미 답한 요청(앱에서 먼저 답했거나 다른 기기)이면 건드리지 않는다
              if (!openTab(tabId) || !sessions.pendingPermissions(tabId).some((p) => p.requestId === requestId)) return false;
              sessions.answerPermission(tabId, requestId, { behavior: allow ? "allow" : "deny" });
              return true;
            },
          },
          mobileStream,
        ),
        statics: mobileStatics(join(import.meta.dirname, "../renderer"), () => mainI18n().language),
        onPaired: () => {
          // 기기 수 상한으로 가장 오래된 기기가 밀려났을 수 있다 — 그 기기의 스트림도 바로 닫는다
          mobileStream.prune();
          sendAll(IPC.mobileChanged, mobileStatus());
        },
        log: (l) => console.log(l),
      });
      try {
        await mobileServer.start(hosts, MOBILE_PORT);
        mobileError = null;
      } catch (e) {
        mobileError = (e as Error).message;
      }
    }
    if (JSON.stringify(mobileStatus()) !== before) sendAll(IPC.mobileChanged, mobileStatus());
  });
  return mobileSyncing;
}

const unknownCwd = () => mt("main.error.unknownCwd");

/** 외부 브라우저로 넘겨도 되는 URL(http/https/mailto). file:·javascript: 등은 거부. */
function isExternalUrl(url: string): boolean {
  return /^(https?:\/\/|mailto:)/i.test(url);
}

/**
 * 모든 웹뷰는 preload·Node 없이 샌드박스에서 실행한다. 파일 미리보기는 전용 세션과 발급한 URL만 허용한다.
 * 웹뷰가 새 창을 열려 하면 새 브라우저 탭으로 연다(팝업 없음) — browser-webview.ts.
 */
function hardenWebviews() {
  app.on("web-contents-created", (_e, contents) => {
    contents.on("will-attach-webview", (event, prefs, params) => {
      delete prefs.preload;
      prefs.nodeIntegration = false;
      prefs.contextIsolation = true;
      prefs.sandbox = true;
      if (params.partition === HTML_PREVIEW_PARTITION && htmlPreviews.has(params.src ?? "")) return;
      if (params.partition !== BROWSER_PARTITION || !/^https?:\/\//i.test(params.src ?? "")) event.preventDefault();
    });
    if (contents.getType() === "webview") {
      if (contents.session === htmlPreviewSession) {
        protectHtmlPreview(contents);
        return;
      }
      attachWebviewHandlers(contents);
      contents.on("will-navigate", (event, url) => {
        if (!/^https?:\/\//i.test(url)) event.preventDefault();
      });
    }
  });
}
const unapprovedDir = () => mt("main.error.unapprovedDir");

/**
 * 사용자가 실제로 고른 루트 디렉토리들(네이티브 디렉토리 선택 창) + 시작 시 모델에 이미 있던 경로 + 앱이 만드는 worktree 루트.
 * 탭 cwd·워크스페이스 경로를 바꾸는 IPC 는 이 안의 경로만 받는다 — 그래야 knownCwds() 가 렌더러 마음대로 늘어나지 않는다.
 */
const approvedRoots = new Set<string>();
/** 사람이 에이전트 조작을 멈춰 둔 채팅 탭(그 탭의 인앱 브라우저). 앱을 다시 켜면 풀린다. */
const pausedBrowserAgents = new Set<string>();
/** 에디터의 HTML 을 인앱 브라우저로 보여 주는 로컬 정적 서버(처음 쓸 때 뜬다). */
const previewServer = new PreviewServer();
const htmlPreviews = new HtmlPreviews();
const videoPreviews = new VideoPreviews();
let htmlPreviewSession: Electron.Session | undefined;
/** 검증 실행기 — 결과는 verify 이벤트로 탭 기록에 남는다(sessions 가 준비된 뒤 note 로 이어진다). */
const verifyRunner = new VerifyRunner((tabId, event) => sessions?.note(tabId, event));
let feedbackRunner: VerificationFeedbackRunner | undefined;
let harness: HarnessService | undefined;
/** 오케스트레이션(Run/Task/Dispatch). registerIpc 에서 세션·워크스페이스가 준비된 뒤 만든다. */
let orchestrator: Orchestrator | null = null;
/** 완료 알림을 이미 보낸 Run. */
const notifiedRuns = new Set<string>();
/** `sudal` CLI 가 붙는 제어 소켓. registerIpc 뒤(세션·워크스페이스가 준비된 뒤) startControlServer 로 띄운다. */
let controlServer: ControlServer | null = null;

/** 동봉된 CLI 디렉토리(sudal.cjs·skill-guide.md·skill-stub.md). 패키지면 Contents/Resources/cli, 개발 실행이면 저장소의 cli/. */
function cliDir(): string {
  return app.isPackaged ? join(process.resourcesPath, "cli") : join(app.getAppPath(), "cli");
}

async function startControlServer() {
  // 지난 실행이 비정상 종료해 남긴 tmp 소켓: control.json 이 가리키는 것이 소켓 파일이고 아무도 안 받으면 지운다.
  try {
    const old = JSON.parse(readFileSync(join(app.getPath("userData"), "control.json"), "utf8")) as { socket?: string };
    // Windows 의 named pipe 는 파일이 아니라 남지 않는다
    if (process.platform !== "win32" && old.socket && old.socket !== join(app.getPath("userData"), "control.sock") && existsSync(old.socket) && statSync(old.socket).isSocket()) {
      await new Promise<void>((done) => {
        const c = createConnection(old.socket!);
        c.once("connect", () => {
          c.destroy();
          done();
        });
        c.once("error", () => {
          rmSync(old.socket!, { force: true });
          done();
        });
      });
    }
  } catch {
    /* 없거나 못 읽음 */
  }
  const server = new ControlServer(
    {
      version: app.getVersion(),
      state: () => workspaces.state(),
      readyForNewSession: () => cliDefaultsReady,
      addWorkspace: (path) => workspaces.addWorkspace(path),
      createTab: (workspaceId) => workspaces.createTab(workspaceId),
      defaultNewTabProvider: () => workspaces.defaultNewTabProvider(),
      configure: (tabId, patch) => void sessions.configure(tabId, patch),
      renameTab: (tabId, title) => workspaces.renameTab(tabId, title),
      linkAgentTab: (tabId, parentTabId) => workspaces.linkAgentTab(tabId, parentTabId),
      activateTab: (tabId) => workspaces.activateTab(tabId),
      closeTab: (tabId) => workspaces.closeTab(tabId),
      snapshot: (tabId) => {
        const s = sessions.snapshot(tabId);
        return { status: s.status, provider: s.provider, cwd: s.cwd, sessionId: s.sessionId, controller: s.controller, pending: s.pendingPrompts.length, limitWait: s.limitWait !== null };
      },
      controlEventCursor: (tabId) => sessions.controlEventCursor(tabId),
      iterateEvents: (tabId) => sessions.iterateControlEvents(tabId),
      send: sendChatMessage,
      abort: (tabId) => { if (feedbackRunner?.active(tabId)) void feedbackRunner.stop(tabId); else sessions.abort(tabId); },
      verify: (tabId, commands) => startVerify(tabId, commands),
      verifyAbort: (tabId) => { if (feedbackRunner?.active(tabId)) { void feedbackRunner.stop(tabId); return true; } return verifyRunner.abort(tabId); },
      fanout: (tabId, req) => startFanout(tabId, req),
      orchestrator: () => orchestrator!,
      approveRoot: (path) => approveRoot(path),
      openFile: (tabId, path, line) => deliverControlOpen({ kind: "file", tabId, path, line }),
      openBrowser: (tabId, url) => deliverControlOpen({ kind: "browser", tabId, url }),
      runInBrowser: (tabId, script) => runInBrowser(tabId, script),
      // 대상 웹뷰를 함께 싣는다 — 같은 채팅의 다른 브라우저 탭이 남의 명령을 세지 않게.
      browserActivity: (tabId, ev) => sendAll(IPC.browserAgent, { tabId, webContentsId: browserViews.get(tabId)?.id, ...ev, at: Date.now() }),
      browserPaused: (tabId) => pausedBrowserAgents.has(tabId),
      captureBrowser: (tabId, rect) => captureBrowser(tabId, rect),
      pressInBrowser: (tabId, events) => pressInBrowser(tabId, events),
      browserConsole: (tabId) => browserConsoleLines(browserContents(tabId).id),
      browserNet: (tabId) => browserNetFailures(browserContents(tabId).id),
      guide: (name) => {
        if (name !== "sudal-cli") return null;
        try {
          return readFileSync(join(cliDir(), "skill-guide.md"), "utf8");
        } catch {
          return null;
        }
      },
      schedules: () => schedulesApi(),
    },
    process.platform === "win32" ? controlPipeName(app.getPath("userData")) : join(app.getPath("userData"), "control.sock"),
    process.platform === "win32" ? undefined : join(tmpdir(), `sudal-${process.pid}.sock`),
  );
  try {
    await server.start();
    controlServer = server;
    // CLI 는 userData 의 control.json 으로 소켓을 찾는다(소켓이 tmp 로 밀려났을 때·userData 가 다른 인스턴스일 때).
    writeFileSync(join(app.getPath("userData"), "control.json"), JSON.stringify({ socket: server.socketPath, pid: process.pid, version: app.getVersion() }, null, 2));
    console.log("[control] 제어 소켓:", server.socketPath);
  } catch (e) {
    console.error("[control] 제어 소켓을 열지 못했습니다:", e);
  }
}

/** 리뷰 카드에 저장하는 앱 문구: 문장(text)과 사전 키(textMsg)를 함께. */
function reviewText(key: MsgKey): { text: string; textMsg: Msg } {
  const m = appMsg(key);
  return { text: m.message, textMsg: m.msg };
}

/** 팬아웃 세션 카드에 저장하는 앱 문구: 문장(error)과 사전 키(errorMsg)를 함께. */
function fanoutError(key: MsgKey): { error: string; errorMsg: Msg } {
  const m = appMsg(key);
  return { error: m.message, errorMsg: m.msg };
}

/**
 * 교차 리뷰: 이 탭의 작업 트리 diff 를 선택한 리뷰어의 새 탭에 보내고, 그 탭의 첫 답이 오면 이 탭에 review 카드로 남긴다.
 * 리뷰 탭은 화면을 빼앗지 않고(활성 탭 복원) 정책은 ask(읽기 전용에 가깝게). 결과 대기는 main 이 하므로 사용자가 탭을 옮겨도 이어진다.
 */
async function startCrossReview(tabId: string, opts?: unknown, guard?: () => boolean): Promise<{ ok: true; reviewTabId: string; scope: string } | { ok: false; error: string }> {
  const tab = workspaces.tab(tabId);
  if (!tab) return { ok: false, error: mt("main.error.tabNotFound") };
  const snap = sessions.snapshot(tabId);
  if (!snap.cwd) return { ok: false, error: mt("main.error.cwdRequired") };
  const request = validateReviewRequest(mt, opts, snap.provider);
  if (!request.ok) return request;
  const reviewer = request.provider;
  const cli = await cliDiscovery().find(reviewer);
  if (!cli.installed || !cli.path) return { ok: false, error: cli.error || mt("main.review.cliMissing") };
  const cwd = snap.cwd;
  const env = await cliDiscovery().buildEnv();
  const changes = await gitChanges(cwd, env);
  if (changes.length === 0) return { ok: false, error: mt("main.review.noChanges") };
  const diff = await gitDiffFor(cwd, env, changes.map((c) => c.path));
  if (!diff.trim()) return { ok: false, error: mt("main.review.diffUnreadable") };
  if (guard && !guard()) return { ok: false, error: "Invalid evidence target" };
  const originTitle = tabTitleOf(tabId);
  const prevActive = workspaces.state().model.activeTabId;
  const reviewTabId = workspaces.createTab(tab.workspaceId);
  if (!reviewTabId) return { ok: false, error: mt("main.review.tabCreateFailed") };
  // model 을 항상 명시한다 — 기본 선택 시 활성 탭의 모델명을 물려받지 않게 비운다.
  sessions.configure(reviewTabId, { cwd, provider: reviewer, policy: "ask", model: request.model });
  workspaces.renameTab(reviewTabId, reviewTabTitle(mt, originTitle));
  if (prevActive && prevActive !== reviewTabId) workspaces.activateTab(prevActive);
  const scopeParams = reviewScopeParams(changes);
  const scope = mt("main.msg.reviewScope", scopeParams);
  const scopeMsg: Msg = { key: "main.msg.reviewScope", params: scopeParams };
  sessions.note(tabId, { type: "review", ts: Date.now(), reviewer, reviewTabId, status: "requested", text: "", scope, scopeMsg });
  const since = sessions.events(reviewTabId).length;
  const sent = await handleChatSend(reviewTabId, { text: buildReviewPrompt(mt, { originTitle, author: snap.provider, changes: changes.map((c) => ({ path: c.path, kind: c.kind })), diff }) });
  if (!sent.ok) {
    sessions.note(tabId, { type: "review", ts: Date.now(), reviewer, reviewTabId, status: "failed", text: sent.error, scope, scopeMsg });
    return { ok: false, error: sent.error };
  }
  // 심볼릭 링크까지 풀어 저장소 안인지 본다. 없는 경로는 풀 수 없으니 그대로 비교한다.
  const realCwd = (() => {
    try {
      return realpathSync(cwd);
    } catch {
      return resolve(cwd);
    }
  })();
  const insideRepo = (p: string): boolean => {
    const abs = resolve(cwd, p.replace(/^~(?=$|[\\/])/, homedir()));
    let real = abs;
    try {
      real = realpathSync(abs);
    } catch {
      /* 아직 없는 경로 */
    }
    return isWithin(realCwd, real);
  };
  void (async () => {
    // 리뷰 탭의 턴이 끝날 때까지(최대 30분) 기다렸다가 답을 옮겨 적는다
    const started = Date.now();
    for (;;) {
      await new Promise((r) => setTimeout(r, 1000));
      // 리뷰 탭은 사람이 안 본다: 저장소 안을 읽는 요청만 허용하고 나머지는 거부해 리뷰가 멈추지 않게 한다
      for (const req of sessions.pendingPermissions(reviewTabId)) {
        const decision = reviewPermissionDecision(req.tool, req.input, insideRepo);
        console.log(`[review] ${reviewTabId} 권한 자동 판정 ${decision}: ${req.tool} ${JSON.stringify(req.input).slice(0, 120)}`);
        sessions.answerPermission(reviewTabId, req.requestId, { behavior: decision });
      }
      const st = sessions.snapshot(reviewTabId);
      // 사용 한도로 재시도를 기다리는 중(limitWait)도 아직 끝난 게 아니다
      const busy = st.status === "running" || st.status === "queued" || st.status === "waiting_permission" || st.limitWait !== null;
      const turned = sessions.events(reviewTabId).slice(since).some((e) => e.type === "turn_result");
      if (!busy && turned) {
        const text = lastReplyText(sessions.events(reviewTabId));
        const failed = st.status === "error" && !text;
        sessions.note(tabId, { type: "review", ts: Date.now(), reviewer, reviewTabId, status: failed ? "failed" : "done", ...(text ? { text } : reviewText("main.msg.reviewNoReply")), scope, scopeMsg });
        return;
      }
      if (!busy && st.status === "error") {
        sessions.note(tabId, { type: "review", ts: Date.now(), reviewer, reviewTabId, status: "failed", ...reviewText("main.msg.reviewTabError"), scope, scopeMsg });
        return;
      }
      if (Date.now() - started > 30 * 60_000) {
        sessions.note(tabId, { type: "review", ts: Date.now(), reviewer, reviewTabId, status: "failed", ...reviewText("main.msg.reviewTimeout"), scope, scopeMsg });
        return;
      }
    }
  })();
  return { ok: true, reviewTabId, scope };
}

/**
 * 검증: 워크스페이스에 저장한 명령(없으면 commands 인자)을 탭의 cwd 에서 순서대로 돌린다. 결과는 verify 카드로 탭에 남는다.
 * commands 를 주면 그것을 저장하지는 않는다 — 저장은 렌더러가 ws.update 로 따로 한다.
 */
async function startVerify(tabId: string, commands?: string[], guard?: () => boolean): Promise<VerifyStartResult> {
  const tab = workspaces.tab(tabId);
  if (!tab) return { ok: false, error: mt("main.error.tabNotFound") };
  const cwd = sessions.snapshot(tabId).cwd;
  if (!cwd) return { ok: false, error: mt("main.error.cwdRequired") };
  if (!existsSync(cwd)) return { ok: false, error: mt("main.verify.cwdMissing", { cwd }) };
  if (feedbackRunner?.activeCwd(cwd)) return { ok: false, error: mt("chat.feedback.errors.busy") };
  const ws = workspaces.state().model.workspaces.find((w) => w.id === tab.workspaceId);
  const list = commands && commands.length > 0 ? commands : (ws?.verifyCommands ?? []);
  if (list.length === 0) return { ok: false, error: mt("main.verify.noCommands") };
  const env = await cliDiscovery().buildEnv();
  if (feedbackRunner?.activeCwd(cwd)) return { ok: false, error: mt("chat.feedback.errors.busy") };
  if (guard && !guard()) return { ok: false, error: "Invalid evidence target" };
  return verifyRunner.start({ tabId, cwd, commands: list, env });
}

/** 원래 탭 기록에서 fanout 블록(최신 상태)을 찾는다. */
function fanoutBlock(tabId: string, fanoutId: string): FanoutEvent | null {
  const events = sessions.events(tabId);
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === "fanout" && e.fanoutId === fanoutId) return e;
  }
  return null;
}

function noteFanout(tabId: string, e: FanoutEvent, patch: Partial<Omit<FanoutEvent, "type" | "ts">>): FanoutEvent {
  const next: FanoutEvent = { ...e, ...patch, ts: Date.now() };
  sessions.note(tabId, next);
  return next;
}

/**
 * 팬아웃: 지시 하나를 격리 세션(worktree) N개에 동시에 보낸다. 각 탭은 화면을 빼앗지 않고(활성 탭 복원), 결과는 원래 탭의 fanout 카드에.
 * 각 세션이 끝나면 worktree 의 변경 통계와 답변 앞부분을 카드에 적는다. 권한 대기(ask 정책)는 waiting 으로 표시만 한다 — 사람이 그 탭에서 답한다.
 */
async function startFanout(tabId: string, req: FanoutStartDto): Promise<FanoutStartResult> {
  const v = validateFanoutRequest(mt, req);
  if (!v.ok) return v;
  const tab = workspaces.tab(tabId);
  if (!tab) return { ok: false, error: mt("main.error.tabNotFound") };
  const cwd = sessions.snapshot(tabId).cwd;
  if (!cwd) return { ok: false, error: mt("main.error.cwdRequired") };
  const env = await cliDiscovery().buildEnv();
  const prevActive = workspaces.state().model.activeTabId;
  const fanoutId = randomUUID();
  const variants: FanoutVariant[] = [];
  const meta: { tabId: string; since: number }[] = [];
  for (let i = 0; i < v.variants.length; i++) {
    const spec = v.variants[i];
    const label = variantLabel(i);
    const wt = await worktreeCreate(cwd, env, { rootDir: worktreeRootDir(), slug: worktreeSlug(`fanout-${label.toLowerCase()}-${spec.provider}`) });
    if (!wt.ok) {
      // 이미 만든 세션은 되돌린다
      for (const m of meta) {
        const t = workspaces.tab(m.tabId)?.worktree;
        if (t) await worktreeRemove(env, t, { force: true });
        workspaces.deleteTab(m.tabId);
      }
      return { ok: false, error: mt("main.fanout.worktreeFailed", { label, detail: wt.error }) };
    }
    const vTab = workspaces.createTab(tab.workspaceId, { cwd: wt.worktree.path, worktree: wt.worktree, title: fanoutTabTitle(mt, label, spec.provider, tab.title?.trim() || null) });
    if (!vTab) return { ok: false, error: mt("main.fanout.tabCreateFailed") };
    // model 은 항상 명시(없으면 비움) — 활성 탭의 다른 provider 모델명이 물려지지 않게
    sessions.configure(vTab, { cwd: wt.worktree.path, provider: spec.provider, policy: v.policy, model: spec.model });
    variants.push({ tabId: vTab, label, provider: spec.provider, ...(spec.model ? { model: spec.model } : {}), status: "running" });
    meta.push({ tabId: vTab, since: sessions.events(vTab).length });
  }
  if (prevActive && prevActive !== tabId) workspaces.activateTab(prevActive);
  else workspaces.activateTab(tabId);
  let ev: FanoutEvent = { type: "fanout", ts: Date.now(), fanoutId, status: "running", prompt: excerpt(v.prompt, FANOUT_PROMPT_EXCERPT), policy: v.policy, variants };
  sessions.note(tabId, ev);
  for (const m of meta) {
    const sent = await handleChatSend(m.tabId, { text: v.prompt });
    if (!sent.ok) ev = noteFanout(tabId, ev, { variants: ev.variants.map((x) => (x.tabId === m.tabId ? { ...x, status: "failed", error: sent.error } : x)) });
  }
  const started = Date.now();
  void (async () => {
    for (;;) {
      await new Promise((r) => setTimeout(r, 1000));
      const cur = fanoutBlock(tabId, fanoutId) ?? ev;
      if (cur.status !== "running") return;
      let changed = false;
      const next = cur.variants.slice();
      for (let i = 0; i < next.length; i++) {
        const x = next[i];
        if (x.status !== "running" && x.status !== "waiting") continue;
        const m = meta.find((mm) => mm.tabId === x.tabId);
        if (!m) continue;
        const st = sessions.snapshot(x.tabId);
        const busy = st.status === "running" || st.status === "queued" || st.status === "waiting_permission" || st.limitWait !== null;
        const turned = sessions.events(x.tabId).slice(m.since).some((e) => e.type === "turn_result");
        if (st.status === "waiting_permission" && x.status !== "waiting") {
          next[i] = { ...x, status: "waiting" };
          changed = true;
        } else if (busy && st.status !== "waiting_permission" && x.status === "waiting") {
          next[i] = { ...x, status: "running" };
          changed = true;
        } else if (!busy && (turned || st.status === "error")) {
          const wt = workspaces.tab(x.tabId)?.worktree;
          const snap = wt ? await worktreeSnapshot(env, wt) : null;
          const changes = snap?.ok ? snap.changes : [];
          const text = lastReplyText(sessions.events(x.tabId));
          const failed = st.status === "error" && !text;
          next[i] = { ...x, status: failed ? "failed" : "done", ...changeStats(changes), summary: excerpt(text, FANOUT_SUMMARY_EXCERPT), durationMs: Date.now() - started, ...(failed ? fanoutError("main.msg.fanoutSessionError") : {}) };
          changed = true;
        } else if (Date.now() - started > 90 * 60_000) {
          next[i] = { ...x, status: "failed", ...fanoutError("main.msg.fanoutTimeout") };
          changed = true;
        }
      }
      if (!changed) continue;
      // 위의 await 동안 정리(cleanup)·채택이 끝났을 수 있다 — 최신 기록 위에 "아직 진행 중이던" 세션만 덮어쓴다
      const latest = fanoutBlock(tabId, fanoutId) ?? cur;
      if (latest.status !== "running") return;
      const merged = latest.variants.map((lv) => {
        const nv = next.find((n) => n.tabId === lv.tabId);
        return nv && (lv.status === "running" || lv.status === "waiting") ? nv : lv;
      });
      ev = noteFanout(tabId, latest, { variants: merged, ...(allSettled(merged) ? { status: "done" } : {}) });
    }
  })();
  return { ok: true, fanoutId, tabIds: meta.map((m) => m.tabId) };
}

async function fanoutCompare(tabId: string, fanoutId: string): Promise<FanoutCompareDto> {
  const ev = fanoutBlock(tabId, fanoutId);
  if (!ev) throw new Error(mt("main.fanout.recordNotFound"));
  const env = await cliDiscovery().buildEnv();
  const variants: FanoutCompareDto["variants"] = [];
  for (const x of ev.variants) {
    const wt = workspaces.tab(x.tabId)?.worktree;
    const exists = !!wt && existsSync(wt.path);
    // 채택 패치와 같은 기준(merge-base 이후 전부: 커밋 + 작업 트리 + 새 파일). 파일이 아주 많으면 앞의 것만 diff 를 만든다
    const snap = exists ? await worktreeSnapshot(env, wt, { diffs: true, maxDiffFiles: 60 }) : null;
    variants.push({ tabId: x.tabId, label: x.label, provider: x.provider, status: x.status, summary: x.summary, exists, changes: snap?.ok ? snap.changes : [], diffs: snap?.ok ? snap.diffs : {} });
  }
  return { fanoutId, variants };
}

async function fanoutAdopt(tabId: string, fanoutId: string, variantTabId: string): Promise<FanoutAdoptResult> {
  const ev = fanoutBlock(tabId, fanoutId);
  if (!ev) return { ok: false, error: mt("main.fanout.recordNotFound") };
  const x = ev.variants.find((v) => v.tabId === variantTabId);
  if (!x) return { ok: false, error: mt("main.fanout.variantNotFound") };
  if (x.status === "running" || x.status === "waiting") return { ok: false, error: mt("main.fanout.variantBusy") };
  const wt = workspaces.tab(variantTabId)?.worktree;
  if (!wt || !existsSync(wt.path)) return { ok: false, error: mt("main.fanout.variantNoWorktree") };
  const cwd = sessions.snapshot(tabId).cwd;
  if (!cwd) return { ok: false, error: mt("main.fanout.originNoCwd") };
  if (sessions.isBusy(tabId)) return { ok: false, error: mt("main.fanout.originBusy") };
  const env = await cliDiscovery().buildEnv();
  // 팬아웃을 만든 저장소에만 적용한다 — 그 사이 탭의 작업 경로가 다른 저장소로 바뀌었으면 거부
  const top = (await gitInfo(cwd, env))?.root ?? null;
  const same = (a: string | null, b: string) => {
    try {
      return !!a && realpathSync(a) === realpathSync(b);
    } catch {
      return false;
    }
  };
  if (!same(top, wt.repo)) return { ok: false, error: mt("main.fanout.wrongRepo", { repo: wt.repo, cwd }) };
  const p = await worktreePatch(env, wt);
  if (!p.ok) return p;
  const a = await applyPatch(env, cwd, p.patch);
  if (!a.ok) return a;
  noteFanout(tabId, ev, { adoptedTabId: variantTabId });
  return a;
}

async function fanoutCleanup(tabId: string, fanoutId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const ev = fanoutBlock(tabId, fanoutId);
  if (!ev) return { ok: false, error: mt("main.fanout.recordNotFound") };
  const env = await cliDiscovery().buildEnv();
  const errors: string[] = [];
  const variants = ev.variants.slice();
  for (let i = 0; i < variants.length; i++) {
    const x = variants[i];
    if (x.status === "cleaned") continue;
    if (sessions.isBusy(x.tabId)) sessions.abort(x.tabId);
    const wt = workspaces.tab(x.tabId)?.worktree;
    if (wt) {
      const r = await worktreeRemove(env, wt, { force: true });
      if (!r.ok) {
        errors.push(`${x.label}: ${r.error}`);
        continue;
      }
      workspaces.clearWorktree(x.tabId);
      sessions.configure(x.tabId, { cwd: wt.repo });
    }
    workspaces.closeTab(x.tabId);
    variants[i] = { ...x, status: "cleaned" };
  }
  noteFanout(tabId, ev, { variants, ...(variants.every((v) => v.status === "cleaned") ? { status: "cleaned" } : {}) });
  return errors.length ? { ok: false, error: errors.join(" / ") } : { ok: true };
}

/** 저장한 명령이 없을 때 탭 cwd 의 매니페스트에서 추천. */
function verifySuggestions(tabId: string): string[] {
  const cwd = sessions.snapshot(tabId).cwd;
  return cwd && existsSync(cwd) ? suggestForCwd(cwd) : [];
}

let controlOpenReady = false;
const pendingControlOpen: ControlOpenDto[] = [];

/** 새 창·재시작 중의 알림 클릭도 리스너 등록 확인 후 순서대로 전달한다. */
function deliverControlOpen(req: ControlOpenDto) {
  const win = liveMainWindow() ?? (mainWindow = createWindow());
  if (controlOpenReady) win.webContents.send(IPC.controlOpen, req);
  else pendingControlOpen.push(req);
}


/** hint: 설치는 됐지만 PATH 에 없어 할 일이 남았다. warning: 끝났지만 알아 둘 것(빨간 오류로 보이지 않는다). */
type InstallCliResult = { ok: true; path: string; onPath: boolean; hint?: string; warning?: string; pathAdded?: boolean } | { ok: false; error: string };

/**
 * ~/.local/bin/sudal — 앱의 Electron 을 node 로 써서 동봉 CLI 를 실행하는 셸 스크립트.
 * userAction: 사용자가 설정에서 설치를 눌렀다. Windows 는 그때만 사용자 Path 를 고친다.
 */
async function installCliShim(userAction = false): Promise<InstallCliResult> {
  if (process.platform === "win32") return installWindowsCliShim(userAction);
  try {
    const dir = join(app.getPath("home"), ".local", "bin");
    mkdirSync(dir, { recursive: true });
    const target = join(dir, "sudal");
    const script = [
      "#!/bin/sh",
      mt("main.cli.shimComment"),
      // 이 앱의 userData(개발 실행은 이름이 달라 경로도 다르다). 이미 정해 두었으면 그것을 존중한다.
      // 큰따옴표 안의 기본값이라 큰따옴표 규칙으로 감싼다(작은따옴표로 감쌌다 떼면 $ · 백틱이 그대로 풀린다).
      `: "\${SUDAL_USERDATA:=${app.getPath("userData").replace(/[\\"$`]/g, "\\$&")}}"`,
      "export SUDAL_USERDATA",
      `ELECTRON_RUN_AS_NODE=1 exec ${shellQuote(process.execPath)} ${shellQuote(join(cliDir(), "sudal.cjs"))} "$@"`,
      "",
    ].join("\n");
    writeFileSync(target, script, { mode: 0o755 });
    chmodSync(target, 0o755);
    // 설치는 됐어도 로그인 셸 PATH 에 ~/.local/bin 이 없으면 터미널에서 못 찾는다 — 그 자리에서 알려 준다
    const shellPath = (await cliDiscovery().buildEnv()).PATH ?? "";
    const onPath = pathListHas(shellPath, dir, process.platform);
    return {
      ok: true,
      path: target,
      onPath,
      ...(onPath ? {} : { hint: mt("main.cli.pathHint", { dir }) }),
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function shimTarget() {
  return { exe: process.execPath, cjs: join(cliDir(), "sudal.cjs"), userData: app.getPath("userData") };
}

/** dir 에 sudal.cmd(cmd·PowerShell)와 sudal(Git Bash)을 쓴다. 돌려주는 값은 sudal.cmd 경로. */
function writeWindowsShims(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const cmd = join(dir, "sudal.cmd");
  writeFileSync(cmd, windowsCmdShim(shimTarget(), process.env));
  writeFileSync(join(dir, "sudal"), windowsShShim(shimTarget()));
  return cmd;
}

/**
 * Windows: %LOCALAPPDATA%\Sudal\bin 에 설치한다. addToPath 면(사용자가 설정에서 설치를 눌렀을 때만) 사용자 환경 변수 Path 에도 더한다.
 * Windows 사용자는 환경 변수를 손으로 고치는 데 익숙하지 않아 안내만으로는 설치가 끝나지 않았다. 못 더하면 hint 로 이유와 방법을 알린다.
 * 앱을 켤 때 옛 이름 설치를 옮기며 부르는 경우는 shim 만 다시 쓰고 Path 는 건드리지 않는다.
 */
async function installWindowsCliShim(addToPath: boolean): Promise<InstallCliResult> {
  try {
    const dir = windowsCliBinDir(process.env, app.getPath("home"));
    const target = writeWindowsShims(dir);
    if (!addToPath) {
      const onPath = pathListHas((await cliDiscovery().buildEnv()).PATH ?? "", dir, "win32");
      return { ok: true, path: target, onPath, ...(onPath ? {} : { hint: mt("main.cli.pathHintWin", { dir }) }) };
    }
    const r = await (userPathQueue = userPathQueue.then(() => addToUserPath(dir), () => addToUserPath(dir)));
    if (r.ok && (r.status === "present" || r.status === "added")) {
      // 이 앱이 새로 여는 터미널·에이전트도 바로 찾게 한다(이미 열린 터미널은 다시 열어야 한다)
      process.env.PATH = appendPathEntry(process.env.PATH ?? "", dir);
      cliDiscovery().invalidate();
      // 알림을 보냈다고 확인한 때가 아니면(실패·시도도 못 함) 덧붙인다 — 그때는 탐색기가 옛 Path 를 들고 있을 수 있다
      return { ok: true, path: target, onPath: true, ...(r.status === "added" ? { pathAdded: true, ...(r.notified !== true ? { warning: mt("main.cli.pathNotNotifiedWin") } : {}) } : {}) };
    }
    // 길이 초과는 손으로 더하라고 하면 막은 일을 그대로 하게 되므로 따로 안내한다
    if (r.ok && r.status === "tooLong") return { ok: true, path: target, onPath: false, hint: mt("main.cli.pathTooLongWin", { path: target }) };
    const reason = !r.ok ? r.error : mt(r.status === "unsupported" ? "main.cli.pathUnsupportedWin" : "main.cli.pathUnverifiedWin");
    return { ok: true, path: target, onPath: false, hint: mt("main.cli.pathAddFailedWin", { reason, dir }) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 사용자 Path 고치기는 한 번에 하나씩(읽고-고쳐-쓰는 사이에 겹치면 한쪽이 덮인다). */
let userPathQueue: Promise<unknown> = Promise.resolve();

async function addToUserPath(dir: string): Promise<({ ok: true } & UserPathResult) | { ok: false; error: string }> {
  try {
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShell(ADD_TO_USER_PATH_PS)], {
      env: { ...process.env, SUDAL_BIN_DIR: dir },
      timeout: 20_000,
      windowsHide: true,
    });
    const r = parseUserPathResult(stdout);
    return r ? { ok: true, ...r } : { ok: false, error: stdout.trim().slice(0, 300) || "?" };
  } catch (e) {
    console.error("[cli] 사용자 Path 에 더하지 못했습니다:", e);
    // 알림이 늦어 시간 초과로 끊겨도, 그 전에 낸 줄로 저장 여부를 안다
    const out = e as { stdout?: string; stderr?: string };
    const partial = out.stdout ? parseUserPathResult(out.stdout) : null;
    if (partial) return { ok: true, ...partial };
    // 회사 정책으로 PowerShell 이 막혔을 때 stderr 첫머리에 이유가 남는다
    return { ok: false, error: (out.stderr?.trim() || (e instanceof Error ? e.message : String(e))).slice(0, 300) };
  }
}

const execFileAsync = promisify(execFile);

let workerShimDir: string | null | undefined;
/**
 * Windows: 오케스트레이션 워커·탭 안의 에이전트가 쓰는 이 인스턴스 전용 shim(userData\bin). 앱 실행마다 한 번 다시 쓴다 —
 * 사용자가 설치한 shim 은 다른 인스턴스(개발 실행 등)를 가리킬 수 있어서 따로 둔다. 못 쓰면 null.
 */
function ensureWorkerShims(): string | null {
  if (workerShimDir !== undefined) return workerShimDir;
  const dir = join(app.getPath("userData"), "bin");
  try {
    writeWindowsShims(dir);
    workerShimDir = dir;
  } catch (e) {
    console.error("[cli] 워커용 sudal shim 을 쓰지 못했습니다:", e);
    workerShimDir = null;
  }
  return workerShimDir;
}

/**
 * 옛 이름(Atelier)으로 설치해 둔 CLI·스킬을 새 이름으로 바꾸고, 이미 만든 worktree 를 계속 쓰게 한다.
 * 옛 것이 남아 있을 때만 일하므로 매번 불러도 된다. 개발 실행과 userData 를 따로 지정한 검증용 인스턴스는
 * 설치본의 것을 건드리지 않는다.
 */
function adoptLegacyInstall(): void {
  if (!app.isPackaged || dirname(app.getPath("userData")) !== app.getPath("appData")) return;
  try {
    const home = app.getPath("home");
    const found = removeLegacyInstall(home, process.env.CODEX_HOME || join(home, ".codex"));
    if (found.cli) void installCliShim();
    for (const agent of found.skills) installSkillStub(agent);
    const settings = store.loadSettings<Record<string, unknown>>({});
    const worktreeDir = legacyWorktreeDir(home);
    if (settings.worktreeDir === undefined && worktreeDir) store.saveSettings({ ...settings, worktreeDir });
  } catch (e) {
    console.error("[app] 옛 이름 설치 정리 실패:", e);
  }
}

/** 설치 상태: 파일이 있는지, 셸 스크립트가 이 앱을 가리키는지, PATH 에 있는지, 스텁이 동봉본과 같은지. */
async function installStatus(): Promise<InstallStatusDto> {
  const win = process.platform === "win32";
  const dir = win ? windowsCliBinDir(process.env, app.getPath("home")) : join(app.getPath("home"), ".local", "bin");
  const cliPath = join(dir, win ? "sudal.cmd" : "sudal");

  const read = (p: string) => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return null;
    }
  };
  const cliText = read(cliPath);
  const shellPath = (await cliDiscovery().buildEnv()).PATH ?? "";
  const bundledStub = read(join(cliDir(), "skill-stub.md"));
  return {
    cli: {
      path: cliPath,
      installed: cliText !== null,
      // Windows 는 지금 만들 내용과 같으면 최신이다(앱 위치·userData 가 바뀌면 달라진다)
      current: cliText !== null && (win ? cliText === windowsCmdShim(shimTarget(), process.env) : cliText.includes(shellQuote(process.execPath)) && cliText.includes(shellQuote(join(cliDir(), "sudal.cjs")))),
      onPath: pathListHas(shellPath, dir, process.platform),
    },
    skills: skillTargets().map((t) => {
      const text = read(t.path);
      return { agent: t.agent, label: t.label, path: t.path, available: existsSync(t.home), installed: text !== null, current: text !== null && bundledStub !== null && text === bundledStub };
    }),
  };
}

/** 스킬 스텁을 둘 곳: 에이전트마다 자기 홈의 skills 디렉토리. 그 에이전트 홈이 없으면(설치 안 됨) 건너뛴다. */
function skillTargets(): { agent: Provider; label: string; home: string; path: string }[] {
  const home = app.getPath("home");
  const codexHome = process.env.CODEX_HOME || join(home, ".codex");
  return [
    { agent: "claude", label: "Claude Code", home: join(home, ".claude"), path: join(home, ".claude", "skills", "sudal-cli", "SKILL.md") },
    { agent: "codex", label: "Codex CLI", home: codexHome, path: join(codexHome, "skills", "sudal-cli", "SKILL.md") },
    { agent: "agy", label: "Antigravity", home: join(home, ".gemini", "antigravity-cli"), path: join(home, ".gemini", "antigravity-cli", "skills", "sudal-cli", "SKILL.md") },
  ];
}

function installSkillStub(agent?: Provider): { ok: true; paths: string[]; skipped: string[] } | { ok: false; error: string } {
  try {
    const stub = readFileSync(join(cliDir(), "skill-stub.md"), "utf8");
    const paths: string[] = [];
    const skipped: string[] = [];
    for (const t of skillTargets().filter((x) => !agent || x.agent === agent)) {
      if (!existsSync(t.home)) {
        skipped.push(t.label);
        continue;
      }
      mkdirSync(join(t.path, ".."), { recursive: true });
      writeFileSync(t.path, stub);
      paths.push(t.path);
    }
    if (paths.length === 0) return { ok: false, error: mt("main.cli.noAgents") };
    return { ok: true, paths, skipped };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
function approveRoot(dir: string) {
  approvedRoots.add(resolve(dir));
}
function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}
/** 승인된 루트이거나 그 안의 경로인지(심링크는 실제 경로로도 비교). */
function isApprovedDir(dir: string): boolean {
  const p = resolve(dir);
  const pr = realOrSelf(p);
  for (const root of approvedRoots) {
    if (isWithin(root, p) || isWithin(realOrSelf(root), pr)) return true;
  }
  return false;
}

/**
 * 렌더러가 보낸 cwd 가 실제 탭·워크스페이스의 것인지. 파일 쓰기·조작과 언어 서버는 이 cwd 의 저장소를 경계로 삼으므로,
 * 렌더러가 임의의 cwd(예: "/")로 경계를 넓히지 못하게 한다. (탭 cwd 자체는 isApprovedDir 로 걸러 넣는다.)
 */
function isKnownCwd(cwd: string): boolean {
  return workspaces.knownCwds().has(cwd);
}
/** 알려진 cwd 이거나 그 안의 디렉토리인지(파일 트리는 하위 디렉토리를 나열한다). */
function isInsideKnownCwd(dir: string): boolean {
  const p = resolve(dir);
  const pr = realOrSelf(p);
  for (const k of workspaces.knownCwds()) if (isWithin(k, p) || isWithin(realOrSelf(k), pr)) return true;
  return false;
}

/** 지난 실행이 남긴 훅 로그(비정상 종료 등)를 시작 시 비운다. 디렉토리 경로를 그대로 돌려준다. */
function cleanHookLogDir(dir: string): string {
  try {
    if (existsSync(dir)) for (const f of readdirSync(dir)) rmSync(join(dir, f), { force: true });
  } catch {
    /* 무시 */
  }
  return dir;
}

/** 터미널 모드 Claude 의 훅 명령: 훅 입력을 hookLog 끝에 붙인다. 준비하지 못하면 null(훅 없이 띄운다). */
function claudeHookCommand(hookLog: string): string | null {
  if (process.platform !== "win32") return `cat >> ${shellQuote(hookLog)}`;
  // Windows: 셸 문법에 기대지 않게 .cmd 경로 하나만 넘긴다(transcript-mirror 의 HOOK_APPEND_SCRIPT 참고).
  const cmdFile = claudeHookCmdFile(hookLog);
  if (!cmdFile) return null;
  try {
    writeFileSync(join(dirname(hookLog), "hook-append.cjs"), HOOK_APPEND_SCRIPT);
    writeFileSync(cmdFile, nodeCmdWrapper(process.execPath, `"%~dp0hook-append.cjs"`, [`"%~dpn0.jsonl"`]));
  } catch {
    return null;
  }
  return cmdQuote(cmdFile);
}

/** 응답 필요 세션 수를 Dock 배지로. 0 이면 지운다. */
function updateDockBadge() {
  const n = attention.count();
  if (process.platform === "win32") {
    // Windows 는 Dock 이 없다 — 작업 표시줄 단추에 빨간 점(오버레이 아이콘)을 얹는다.
    liveMainWindow()?.setOverlayIcon(n > 0 ? (badgeDot ??= nativeImage.createFromBitmap(dotBitmap(16), { width: 16, height: 16 })) : null, n > 0 ? String(n) : "");
    return;
  }
  app.dock?.setBadge(n > 0 ? String(n) : "");
}
let badgeDot: Electron.NativeImage | null = null;

// ===== 사용량 =====

const agyQuotaRefresh = new AgyQuotaRefresher(async () => {
  try {
    const quota = await fetchAgyQuota(await agyRuntime(), app.getPath("home"));
    store.saveRateLimit("agy", quota);
    sendAll(IPC.usageChanged, null);
  } catch {
    // CLI 없음·로그아웃·네트워크 오류에는 마지막 정상 관측값을 유지한다.
    console.warn("[usage] Antigravity quota refresh unavailable");
  }
});
function refreshAgyQuota(force = false): Promise<void> {
  return agyQuotaRefresh.request(force);
}

function currentCodexRateLimit(fromTranscript: CodexRateLimit | null, fromServer: CodexRateLimit | undefined) {
  return fromServer && (!fromTranscript || fromServer.observedAt >= fromTranscript.observedAt) ? fromServer : fromTranscript;
}

const codexLiveWindowRevision = { session: 0, weekly: 0 };
let codexRateLimitRequest = 0;

function sameRateLimitWindow(a: RateLimitWindowDto | null | undefined, b: RateLimitWindowDto | null) {
  if (!a || !b) return !a && !b;
  return a.usedPercent === b.usedPercent && a.windowMinutes === b.windowMinutes && a.resetsAt === b.resetsAt;
}

function applyLiveCodexRateLimits(params: unknown): void {
  const next = codexRateLimitFromAppServer(params, Date.now());
  if (!next) return;
  const previous = currentCodexRateLimit(usage.getStatus().codexRateLimit, store.loadRateLimits().codex);
  const retained = (window: RateLimitWindowDto | null | undefined) =>
    window && (!window.resetsAt || window.resetsAt * 1000 > next.observedAt) ? window : null;
  const merged = { ...next, session: next.session ?? retained(previous?.session), weekly: next.weekly ?? retained(previous?.weekly) };
  const sessionChanged = !sameRateLimitWindow(previous?.session, merged.session);
  const weeklyChanged = !sameRateLimitWindow(previous?.weekly, merged.weekly);
  // The same account update can be reported by several live Codex tabs.
  if (!sessionChanged && !weeklyChanged) return;
  if (sessionChanged && next.session) codexLiveWindowRevision.session++;
  if (weeklyChanged && next.weekly) codexLiveWindowRevision.weekly++;
  store.saveRateLimit("codex", merged);
  sendAll(IPC.usageChanged, "limits");
}

function usageStatus(): UsageStatusDto {
  const { codexRateLimit, ...scan } = usage.getStatus();
  const pricing = usage.getPricing();
  const saved = store.loadRateLimits();
  return {
    ...scan,
    rateLimits: {
      claude: saved.claude ?? null,
      codex: currentCodexRateLimit(codexRateLimit, saved.codex),
      agy: saved.agy ?? null,
    },
    customPricing: pricing.custom,
    pricing: pricing.entries,
  };
}

function usageSettings(): UsageSettingsDto & { budgetAlertedMonth?: string } {
  return store.loadSettings<UsageSettingsDto & { budgetAlertedMonth?: string }>(
    { monthlyBudgetUsd: null },
  );
}

/** 앱 동작 설정. 파일의 값이 이상하면(범위 밖·모르는 값) 기본값으로 읽는다. */
/** 격리 세션·팬아웃·워커·예약이 worktree 를 만드는 곳. 사용자가 보고 에디터로 여는 코드라 보이는 곳에 둔다(설정에서 바꿀 수 있다). */
function worktreeRootDir(): string {
  const v = store.loadSettings<{ worktreeDir?: unknown }>({}).worktreeDir;
  return typeof v === "string" && isAbsolute(v) ? v : defaultWorktreeRootDir();
}
function defaultWorktreeRootDir(): string {
  return join(homedir(), "sudal", "worktrees");
}

const codexPredictions = new CodexPredictions();
let composerPredictionsEnabled = false;

function appSettings(): AppSettingsDto {
  const raw = store.loadSettings<Partial<AppSettingsDto>>({});
  const clamp = (v: unknown, min: number, max: number, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };
  const language = isLanguageSetting(raw.language) ? raw.language : LANGUAGE_SETTING_DEFAULT;
  return {
    theme: isThemeMode(raw.theme) ? raw.theme : "system",
    language,
    // "시스템 따라가기"는 앱 로케일(app.getLocale)이 아니라 macOS 의 선호 언어 목록을 본다
    resolvedLocale: resolveLocale(language, app.getPreferredSystemLanguages()),
    warmTarget: raw.warmTarget === "off" ? "off" : "active",
    sessionIdleMinutes: clamp(raw.sessionIdleMinutes, SESSION_IDLE_MINUTES_MIN, SESSION_IDLE_MINUTES_MAX, SESSION_IDLE_MINUTES_DEFAULT),
    // 환경변수는 설정 파일에 값이 없을 때의 기본값으로만 쓴다.
    maxConcurrent: clamp(raw.maxConcurrent, MAX_CONCURRENT_MIN, MAX_CONCURRENT_MAX, Number(process.env.SUDAL_MAX_CONCURRENT) || MAX_CONCURRENT_DEFAULT),
    notifyOnDone: isNotifyOnDone(raw.notifyOnDone) ? raw.notifyOnDone : NOTIFY_ON_DONE_DEFAULT,
    codexComposerPredictions: raw.codexComposerPredictions === true,
    dictationModel: isDictationModel(raw.dictationModel) ? raw.dictationModel : dictation.defaultModel,
    newTabPolicy: isNewTabPolicy(raw.newTabPolicy) ? raw.newTabPolicy : "inherit",
    newTabModel: { claude: modelSetting(raw.newTabModel?.claude), codex: modelSetting(raw.newTabModel?.codex), agy: modelSetting(raw.newTabModel?.agy) },
    otter: raw.otter === true,
    otterRoam: raw.otterRoam === true,
    otterRoamPauseSec: roamValue(raw.otterRoamPauseSec, "pauseSec"),
    otterRoamRunPct: roamValue(raw.otterRoamRunPct, "runPct"),
    otterRoamDistancePct: roamValue(raw.otterRoamDistancePct, "distancePct"),
    keepBrowserLogin: raw.keepBrowserLogin !== false,
    mobileAccess: raw.mobileAccess === true,
    worktreeDir: worktreeRootDir(),
    worktreeDirCustom: typeof raw.worktreeDir === "string" && isAbsolute(raw.worktreeDir),
    dataDir: app.getPath("userData"),
  };
}

/** 모델 id 는 CLI 가 판단한다 — 여기선 모양만 본다. 이상하면 CLI 기본(""). */
function modelSetting(v: unknown): string {
  return typeof v === "string" && /^[\w.:\[\]-]{1,100}$/.test(v.trim()) ? v.trim() : "";
}

/** 돌아다니기 슬라이더 값: 숫자가 아니면 기본값, 범위 밖이면 끝값, 눈금에 맞춰 반올림. */
function roamValue(v: unknown, key: keyof OtterRoamTuning): number {
  const r = OTTER_ROAM_RANGE[key];
  const n = typeof v === "number" && Number.isFinite(v) ? v : r.default;
  return Math.min(r.max, Math.max(r.min, Math.round(n / r.step) * r.step));
}

function applyAppSettings(s: AppSettingsDto) {
  composerPredictionsEnabled = s.codexComposerPredictions;
  if (!composerPredictionsEnabled) codexPredictions.clear();
  // 네이티브 UI(다이얼로그·컨텍스트 메뉴·스크롤바)도 같은 테마로. 렌더러는 자기 설정값으로 따로 칠한다.
  nativeTheme.themeSource = s.theme;
  otter?.setEnabled(s.otter);
  otter?.setRoam(s.otterRoam, { pauseSec: s.otterRoamPauseSec, runPct: s.otterRoamRunPct, distancePct: s.otterRoamDistancePct });
  otter?.refresh();
  const prevLanguage = mainI18n().language;
  setMainLocale(s.resolvedLocale);
  // 메뉴는 만들 때의 언어로 굳는다 — 언어가 바뀌면 다시 만든다(앱 시작 전 첫 호출에서는 아직 메뉴가 없다)
  if (mainI18n().language !== prevLanguage) {
    if (menuBuilt) {
      buildMenu();
      syncScheduleWorkspaceName();
    }
    // CLI 탐색 결과에는 번역된 오류 문구가 들어 있다 — 다음 조회에서 지금 언어로 다시 만든다
    discovery?.invalidate();
  }
  setClaudeSessionIdleMs(s.sessionIdleMinutes * 60_000);
  setCodexSessionIdleMs(s.sessionIdleMinutes * 60_000);
  setAgySessionIdleMs(s.sessionIdleMinutes * 60_000);
  sessions.setMaxConcurrent(s.maxConcurrent);
}

function querySummary(filter: UsageFilter) {
  // 인앱 세션 = 마킹 파일 + 현재 모델의 탭 sessionId (마킹 도입 전 세션도 포함되게).
  const inApp = store.loadInAppSessions();
  for (const t of workspaces.state().model.tabs)
    if (t.sessionId) inApp.add(t.sessionId);
  return summarizeUsage(usage.records(), filter, {
    pricing: usage.getPricing().entries,
    inAppSessionIds: inApp,
  });
}

/** 스캔이 끝날 때마다: 이번 달 추정 비용이 예산의 80% 를 넘으면 한 달에 한 번 알린다. */
function checkBudget() {
  const settings = usageSettings();
  if (!settings.monthlyBudgetUsd || settings.monthlyBudgetUsd <= 0) return;
  const now = Date.now();
  const month = new Date(now).toISOString().slice(0, 7);
  if (settings.budgetAlertedMonth === month) return;
  const s = querySummary({ ...periodRange("month", now), provider: "all" });
  const ratio = s.totals.costUsd / settings.monthlyBudgetUsd;
  if (ratio < 0.8) return;
  store.saveSettings({ ...settings, budgetAlertedMonth: month });
  if (Notification.isSupported()) {
    new Notification({
      title: mt("main.notify.budgetTitle"),
      body: mt("main.notify.budgetBody", { cost: s.totals.costUsd.toFixed(2), budget: settings.monthlyBudgetUsd.toFixed(2) }),
    }).show();
  }
}

function bootstrap() {
  store = new Store(app.getPath("userData"));
  mobilePairing = new MobilePairing(join(app.getPath("userData"), "mobile-devices.json"));
  initFolderTrust(join(app.getPath("userData"), "trusted-folders.json"));
  adoptLegacyInstall();
  workspaces = new WorkspaceService(store, (state: WorkspaceStateDto) => {
    codexPredictions.cancelExcept(state.model.activeTabId);
    sendAll(IPC.wsChanged, state);
    feedbackRunner?.reconcile();
  });
  slashCommands = new SlashCommandCache(
    join(app.getPath("userData"), "slash-commands.json"),
    (cwd) => sendAll(IPC.chatCommandsChanged, cwd),
    (line) => console.log(`[commands] ${line}`),
  );
  chatSearch = new ChatSearchWorker(join(app.getPath("userData"), "chat-search-v1.sqlite"));
  const resetAgents = store.onThreadReset;
  store.onThreadReset = (tabId) => {
    resetAgents?.(tabId);
    void chatSearch.forget(tabId).catch(error => console.warn("[search] cache invalidation failed", error));
  };
  // 지난 실행에서 사용자가 골랐던 경로들은 이미 승인된 것. worktree 는 앱이 그 루트 아래에 만든다.
  for (const c of workspaces.knownCwds()) approveRoot(c);
  // 예전(1.0 전)엔 worktree 를 앱 데이터 폴더 안에 만들었다 — 이미 만든 것도 계속 쓸 수 있게 옛 위치도 승인한다
  approveRoot(join(app.getPath("userData"), "worktrees"));
  approveRoot(worktreeRootDir());
  // 검증·개발용: PATH 처럼 구분한(macOS :, Windows ;) 추가 루트(선택 창 없이 스크립트로 탭 cwd 를 정할 때)
  for (const r of (process.env.SUDAL_APPROVED_ROOTS ?? "").split(delimiter)) if (r) approveRoot(r);
  lsp = new LspManager({
    env: () => sdkEnv(),
    resolveRoot: async (cwd) => repoRoot(cwd, await cliDiscovery().buildEnv()),
    // 설정: lspServerPaths[serverId]
    loadOverride: (serverId) => store.loadSettings<{ lspServerPaths?: Record<string, string | null> }>({}).lspServerPaths?.[serverId] ?? null,
    saveOverride: (serverId, path) => {
      const st = store.loadSettings<{ lspServerPaths?: Record<string, string | null> }>({});
      store.saveSettings({ ...st, lspServerPaths: { ...(st.lspServerPaths ?? {}), [serverId]: path } });
    },
    onMessage: (id, message) => sendAll(IPC.lspMessage, id, message),
    onExit: (id) => sendAll(IPC.lspExit, id),
    log: (line) => console.log(line),
    // 검증용: 유휴 종료 대기 시간을 줄일 수 있다(기본 3분)
    idleMs: Number(process.env.SUDAL_LSP_IDLE_MS) > 0 ? Number(process.env.SUDAL_LSP_IDLE_MS) : undefined,
  });
  snippets = new SnippetStore(
    join(app.getPath("userData"), "snippets.json"),
    (items) => sendAll(IPC.snippetsChanged, items),
  );
  // 수달의 "끝났어요" 는 끝난 지 10분만 보여 준다(OTTER_DONE_MS) — 그러려면 끝남이 생긴 시각이 필요하다.
  // 앱을 다시 켜서 되살아난 끝남은 시각을 모르니 0(이미 지남)으로 둔다.
  const syncOtterDone = (map: Record<string, string>) => {
    for (const [id, kind] of Object.entries(map)) if (kind === "done" && !otterDoneAt.has(id)) otterDoneAt.set(id, Date.now());
    for (const id of [...otterDoneAt.keys()]) if (map[id] !== "done") otterDoneAt.delete(id);
  };
  attention = new AttentionTracker({
    isViewing: (tabId) =>
      workspaces.isVisible(tabId) &&
      BrowserWindow.getAllWindows().some((w) => w.isFocused()),
    onChange: (map) => {
      workspaces.onAttention();
      syncOtterDone(map);
      otter?.refresh();
      updateDockBadge();
      // 껐다 켜도 남게. "안 본 응답" 표시가 업데이트 한 번에 사라지면 믿을 수 없는 표시가 된다.
      store.saveAttention(map);
    },
  });
  attention.restore(store.loadAttention());
  for (const [id, kind] of Object.entries(attention.snapshot())) if (kind === "done") otterDoneAt.set(id, 0);
  workspaces.attentionSource = () => attention.snapshot();
  workspaces.newTabPolicy = () => appSettings().newTabPolicy;
  workspaces.newTabModel = (provider) => appSettings().newTabModel[provider] || undefined;
  workspaces.attentionHooks = {
    viewed: (tabId) => attention.viewed(tabId),
    forget: (tabId) => attention.forget(tabId),
  };
  harness = new HarnessService(join(app.getPath("userData"), "harness"), (tabId, project) => {
    const cwd = workspaces.resolveConfig(tabId)?.cwd;
    if (!workspaces.tab(tabId)?.open || !cwd) return false;
    try { return harness!.project(cwd) === project; } catch { return false; }
  });
  sessions = new SessionManager({
    taskContext: (tabId, cwd) => harness?.context(cwd, tabId) ?? "",
    onResetSession: tabId => codexPredictions.forget(tabId),
    emit(tabId, event, completionPreview) {
      if (composerPredictionsEnabled && workspaces.tab(tabId)?.provider === "codex") codexPredictions.observe(tabId, event);
      feedbackRunner?.onEvent(tabId, event);
      if (event.type === 'subagent_activity' && !workspaces.agents.snapshot()[tabId]?.some(a => a.blockId === event.parentToolUseId)) {
        // Some skills expose child activity without an Agent tool name. Persist the link once.
        sessions.note(tabId, {type:'agent_status', ts:event.ts, agentId:event.parentToolUseId, toolUseId:event.parentToolUseId, background:false, provider:event.via === 'codex' ? 'codex' : workspaces.tab(tabId)?.provider ?? 'claude', title:'', status:'running'});
      }
      const harnessCwd = sessions.snapshot(tabId).cwd;
      if (harnessCwd && harness) {
        try { harness.proposal(harnessCwd, tabId, event); } catch { /* diagnostics must not break a provider stream */ }
        if (event.type === "verify" && event.status !== "running" && !event.partial)
          void harness.record(event.runId, "command", event.status === "passed" ? "passed" : event.status === "failed" ? "failed" : "unconfirmed", event.runId, event.codeRevision ?? null).then(() => sendAll(IPC.harnessChanged)).catch(() => {});
        if (event.type === "review" && event.status !== "requested")
          void harness.record(event.reviewTabId, "review", event.status === "failed" ? "failed" : "unconfirmed", event.reviewTabId).then(() => sendAll(IPC.harnessChanged)).catch(() => {});
      }
      const sequence = (chatSequences.get(tabId) ?? 0) + 1;
      chatSequences.set(tabId, sequence);
      const dispatchStarted = performance.now();
      sendAll(IPC.chatEvent, { tabId, event, sequence } satisfies ChatEventEnvelope);
      const elapsed = performance.now() - dispatchStarted;
      const output = event.type === "tool_result" ? event.output : undefined;
      if (elapsed >= 100 || (output?.length ?? 0) >= 256 * 1024) {
        observePerf("chat-dispatch", elapsed, { tabId, bytes: output === undefined ? undefined : Buffer.byteLength(output) });
      }
      if (event.type === "turn_result") performanceNotice("turn-result", { tabId }, event.durationMs);
      attention.event(tabId, event);
      if (scheduleEngine?.watches(tabId)) {
        // 회차의 끝은 이 신호들로만 판정한다(실측으로 고정한 규칙).
        if (event.type === "session") scheduleEngine.onSignal(tabId, { kind: "turn_started" });
        else if (event.type === "turn_result") scheduleEngine.onSignal(tabId, { kind: "result", isError: event.isError });
        else if (event.type === "permission_request") scheduleEngine.onSignal(tabId, { kind: "awaiting", count: 1 });
        else if (event.type === "permission_resolved") scheduleEngine.onSignal(tabId, { kind: "awaiting", count: 0 });
        // 오류는 원칙적으로 회차의 끝이다(대기열 취소도 fatal:false 로 온다 — 무시하면 영영 도는 중이 된다).
        // 다만 "재시도 예정" 은 예외다. 그걸 끝으로 읽으면 일은 계속 도는데 감시와 겹침 방지만 풀린다.
        else if (event.type === "error" && event.willRetry !== true)
          scheduleEngine.onSignal(tabId, { kind: "stream_ended", reason: event.message, expected: false, reasonMsg: event.msg });
      }
      // 어댑터가 직접 흘린 status(waiting_permission 등)도 사이드바 상태에 반영한다.
      if (event.type === "status") workspaces.onStatus(tabId, event.status);
      const title = tabTitleOf(tabId);
      // 권한 대기/완료는 창이 포커스를 잃었을 때 알림으로 알린다 (턴이 멈춰 있는 함정 대비).
      if (event.type === "permission_request") {
        const question = event.tool === "AskUserQuestion";
        notifyIfUnfocused(
          question ? mt("main.notify.questionWaiting", { title }) : mt("main.notify.permissionWaiting", { title }),
          question ? summarizeToolInput(event.tool, event.input) || mt("main.notify.questionBody") : (event.title ?? mt("main.notify.permissionBody", { tool: event.tool })),
          tabId,
        );
      } else if (event.type === "turn_result") {
        if (sessions.snapshot(tabId).provider === "agy") void refreshAgyQuota();
        // 응답 완료 알림: 설정에 따라 항상 / 창이 포커스 밖이거나 다른 탭을 볼 때 / 끔
        const focused = BrowserWindow.getAllWindows().some((w) => w.isFocused());
        const isActive = workspaces.isVisible(tabId);
        // 오케스트레이션 워커 탭의 턴은 알리지 않는다 — Run 의 완료·응답 필요는 Run 단위로 따로 알린다
        const supervised = orchestrator?.isSupervisedTab(tabId) ?? false;
        if (!supervised && shouldNotifyDone(appSettings().notifyOnDone, focused, isActive)) {
          notify(
            `${event.isError ? mt("main.notify.replyFailed") : mt("main.notify.replyDone")} · ${title}`,
            event.isError ? (event.errorText ? msgText(mainI18n(), event.errorMsg, event.errorText) : mt("main.notify.errorFallback")) : mt("main.notify.replyBody", { seconds: (event.durationMs / 1000).toFixed(0), reply: completionPreview || mt("main.notify.replyArrived") }),
            tabId,
          );
        }
      }
    },
    claudeRuntime,
    codexRuntime,
    agyRuntime,
    newTabModel: (provider) => appSettings().newTabModel[provider] || undefined,
    folderTrusted: isFolderTrusted,
    ensureFolderTrust: (_tabId, cwd) => ensureFolderTrust(cwd),
    store,
    warmEnabled: () => appSettings().warmTarget !== "off",
    resolveConfig: (tabId) => workspaces.resolveConfig(tabId),
    onMeta: (tabId, patch) => {
      // 앱에서 시작한 provider 세션은 트랜스크립트 스캔에서 "인앱" 으로 구분한다.
      if (patch.sessionId) store.markInAppSession(patch.sessionId);
      workspaces.onMeta(tabId, patch);
    },
    onStatus: (tabId, status) => {
      attention.status(tabId, status);
      workspaces.onStatus(tabId, status);
      otter?.refresh();
    },
    maxConcurrent: appSettings().maxConcurrent,
    log(tabId, line) {
      if (process.env.SUDAL_DEBUG_SDK)
        console.log(`[sdk:${tabId}] ${line}`);
    },
    onBackgroundTasks(tabId, sessionId, tasks, source) {
      if (process.env.SUDAL_DEBUG_SDK) console.log(`[bgtasks ${tabId.slice(0, 6)}] ${tasks.length}개 출처=${source}`);
      scheduleEngine?.onSignal(tabId, { kind: "tasks", count: tasks.length, source, ids: tasks.map((t) => t.id) });
      // 늘 "살아 있는 전체" 라 갈아 끼운다. 턴이 끝난 뒤에도 오므로, 노는 것처럼 보이던 구간이 채워진다.
      const agentTasks = tasks.filter(task => ['subagent', 'local_agent'].includes(task.type) || !!task.agent);
      const previousAgents = workspaces.agents.snapshot()[tabId] ?? [];
      for (const task of agentTasks) {
        const old = previousAgents.find(a => a.backgroundId === task.id);
        if (old?.status === 'running' && old.blockId === (task.toolUseId ?? '') && old.title === task.description.slice(0,160)) continue;
        sessions.note(tabId, {type:'agent_status', ts:Date.now(), agentId:task.id, toolUseId:task.toolUseId, provider:'claude', title:task.description.slice(0,160), status:'running'});
      }
      for (const old of previousAgents) if (old.backgroundId && old.status === 'running' && !agentTasks.some(task => task.id === old.backgroundId))
        sessions.note(tabId, {type:'agent_status', ts:Date.now(), agentId:old.backgroundId, toolUseId:old.blockId || undefined, provider:old.provider, title:old.title, status:'unknown'});
      bgTasks.replace(tabId, sessionId, sessions.snapshot(tabId).cwd ?? "", tasks);
      sendBackgroundJobs();
    },
    onStreamEnded(tabId, reason, expected) {
      scheduleEngine?.onSignal(tabId, { kind: "stream_ended", reason, expected });
    },
    onTaskFinished(tabId, note) {
      // 예약 회차 판정에는 어떻게 끝났든 넘긴다 — 그 결과를 들고 CLI 가 후속 턴을 돈다.
      scheduleEngine?.onSignal(tabId, { kind: "task_finished", id: note.id });
      const agent = workspaces.agents.snapshot()[tabId]?.find(a => a.backgroundId === note.id);
      if (agent) sessions.note(tabId, {type:'agent_status', ts:Date.now(), agentId:note.id, toolUseId:agent.blockId || undefined, provider:agent.provider, title:agent.title, status:note.status === 'completed' ? 'done' : 'failed'});
      // 사용자가 세운 것(stopped)은 알리지 않는다 — 자기가 한 일이다. 시간 제한에 걸려 멈춘 것은 실패처럼 알린다.
      if (note.status === "stopped" && !note.timedOut) return;
      const job = bgTasks.recall(note.id);
      const ok = note.status === "completed";
      // 배너는 잠깐이다. 보고 있지 않았다면 탭에도 표시를 남긴다 — 자리를 비웠다 와도 알아보게.
      attention.backgroundJob(tabId, !ok);
      const what = job?.summary || job?.title || mt("main.notify.bgJob");
      notify(
        `${ok ? mt("main.notify.bgDone") : note.timedOut ? mt("main.notify.bgTimedOut") : mt("main.notify.bgFailed")} · ${tabTitleOf(tabId)}`,
        note.timedOut ? mt("main.notify.bgTimedOutBody", { what }) : note.summary || what,
        tabId,
      );
    },
    onSlashCommands: (cwd, patch) => slashCommands.apply(cwd, patch),
    onRateLimit: (provider, limit) => {
      // 이벤트는 걸린 창만 알려 주므로 이전 관측값과 합쳐 다른 창이 사라지지 않게 한다.
      const merged = mergeRateLimit(store.loadRateLimits()[provider], limit);
      if (merged) store.saveRateLimit(provider, merged);
      sendAll(IPC.usageChanged, null);
    },
    // 하이브리드 터미널 모드: 같은 세션 id 로 CLI 를 이 탭의 pty 에 띄운다.
    terminalCli: {
      async spawn(tabId, provider, cwd, sessionId, isNew, hookLog) {
        const env = await sdkEnv(tabId);
        if (provider === "agy") {
          throw new Error(mt("session.error.agyTerminalUnsupported"));
        } else if (provider === "claude") {
          const cli = await cliDiscovery().find("claude");
          if (!cli.installed || !cli.path)
            throw new Error(cli.error || mt("main.error.claudeCliMissing"));
          const args = sessionId
            ? isNew
              ? ["--session-id", sessionId]
              : ["--resume", sessionId]
            : [];
          if (hookLog) {
            // 권한 다이얼로그 등을 파일로 알려 주는 훅. 사용자 설정의 훅에 더해진다(덮어쓰지 않음).
            // 경로는 env 가 아니라 명령에 직접 박는다 — CLI 가 띄우는 자식 프로세스에 노출되지 않게.
            const command = claudeHookCommand(hookLog);
            if (command) args.push("--settings", claudeHookSettings(command));
          }
          const r = terminals.openCommand(
            `${tabId}:cli`,
            cwd,
            env,
            cli.path,
            args,
          );
          if (!r.ok) throw new Error(r.error ?? mt("main.error.cliLaunchFailed"));
        } else {
          const cli = await cliDiscovery().find("codex");
          if (!cli.installed || !cli.path)
            throw new Error(cli.error || mt("main.error.codexCliMissing"));
          const args = sessionId && !isNew ? ["resume", sessionId] : [];
          // 공유 데몬에 세션을 맡기면 터미널을 닫아도 쓰기 권한이 남아 채팅이 같은 세션을 못 연다(codexSupportsNoDaemon)
          if (await codexSupportsNoDaemon(cli.path, env)) args.push("--no-daemon");
          const r = terminals.openCommand(
            `${tabId}:cli`,
            cwd,
            env,
            cli.path,
            args,
          );
          if (!r.ok) throw new Error(r.error ?? mt("main.error.cliLaunchFailed"));
        }
      },
      kill(tabId) {
        terminals.close(`${tabId}:cli`);
      },
    },
    transcriptRoots: {
      claude: join(app.getPath("home"), ".claude", "projects"),
      codex: join(app.getPath("home"), ".codex", "sessions"),
    },
    hookLogDir: cleanHookLogDir(join(app.getPath("userData"), "hooks")),
    onSnapshot: (tabId, snapshot) => {
      sendAll(IPC.chatSnapshotChanged, snapshot);
      otter?.refresh();
      // 터미널 모드의 권한 대기(훅 감지)도 응답 필요 표시·알림에 태운다.
      // 터미널 모드 스냅샷만 본다 — 앱 모드에서 온 스냅샷이 열려 있는 앱 권한 표시를 지우지 않게.
      const waiting =
        snapshot.controller === "terminal" ? snapshot.terminalAttention : null;
      if (snapshot.controller === "terminal")
        attention.terminalPermission(tabId, !!waiting);
      if (waiting)
        notifyIfUnfocused(
          mt("main.notify.terminalPermissionWaiting", { title: tabTitleOf(tabId) }),
          `${waiting.tool} ${waiting.summary}`.trim(),
          tabId,
        );
    },
  });
  workspaces.attach(sessions);

  terminals = new TerminalManager({
    onData: (termId, data) => {
      sendAll(IPC.termData, termId, data);
      // 하이브리드 CLI("<tabId>:cli") 출력은 Codex 승인 프롬프트 감지에도 쓴다.
      if (termId.endsWith(":cli")) sessions.terminalOutput(termId.slice(0, -4), data);
    },
    onExit: (termId, exitCode, kind) => {
      sendAll(IPC.termExit, termId, exitCode);
      // 하이브리드 CLI("<tabId>:cli")가 끝나면 세션 제어를 앱으로 돌린다.
      if (kind === "command") sessions.terminalExited(termId.split(":")[0]);
    },
    onOpen: (info) => sendAll(IPC.termOpened, info),
    log: (line) => console.log(`[term] ${line}`),
  });

  // 통합 터미널(사용자 셸)에서 직접 띄운 claude/codex 를 알아채 채팅에 연결한다.
  const cliMonitor = new ShellCliMonitor({
    shells: () => terminals.shells(),
    onStart: (tabId, cli) => {
      console.log(`[term] ${tabId} 셸에서 ${cli.provider} 감지 pid=${cli.pid} cwd=${cli.cwd}${cli.resumeId ? ` resume=${cli.resumeId}` : ""}`);
      sessions.externalCliStarted(tabId, cli.provider, cli.cwd, cli.pid, cli.resumeId);
    },
    onExit: (tabId, pid) => {
      console.log(`[term] ${tabId} 셸의 CLI 종료 pid=${pid}`);
      sessions.externalCliExited(tabId);
    },
  });
  cliMonitor.start();

  usage = new UsageScanner({
    claudeDir: join(app.getPath("home"), ".claude", "projects"),
    codexDir: join(app.getPath("home"), ".codex", "sessions"),
    sudalThreadsDir: join(app.getPath("userData"), "threads"),
    cachePath: join(app.getPath("userData"), "usage-cache.json"),
    pricing: () => store.loadPricing(),
    onChange() {
      sendAll(IPC.usageChanged, null);
      checkBudget();
    },
  });
  // 시작 시 전체 1회(증분 캐시) + 이후 파일 변경 감시. 터미널에서 쓴 사용량도 30초 안에 반영.
  void usage.scan().then(() => usage.watch());
  void refreshAgyQuota();
}

/**
 * "이 턴에서 분기": provider 세션을 그 턴까지 복사한 새 세션을 만들고, 그것을 이어 가는 새 탭을 연다. 원래 탭은 그대로다.
 * 새 탭은 분기가 성공한 뒤에만 만든다(실패하면 빈 탭이 남지 않게). worktree 정보는 넘기지 않는다 —
 * 새 탭을 닫을 때 원래 탭이 쓰는 worktree 를 지우자고 묻지 않게.
 */
async function forkTab(tabId: string, pointId: string): Promise<{ ok: true; tabId: string } | { ok: false; error: string }> {
  const src = sessions.forkSource(tabId, pointId);
  if (!src.ok) return src;
  const tab = workspaces.state().model.tabs.find((t) => t.id === tabId);
  if (!tab) return { ok: false, error: mt("main.error.tabNotFound") };
  let sessionId: string;
  let forkAttachments: Awaited<ReturnType<typeof forkChatAttachments>> | undefined;
  const newTabId = randomUUID();
  try {
    // Preserve the selected prefix before awaiting the provider fork.
    forkAttachments = await forkChatAttachments(attachmentsDir(), tabId, newTabId, src.prefix);
    if (workspaces.tab(tabId)?.sessionId !== src.point.sessionId) {
      forkAttachments.discard();
      return { ok: false, error: mt("session.error.forkNotCurrent") };
    }
    sessionId =
      src.provider === "claude"
        ? await forkClaudeSession(await claudeRuntime(), src.point.sessionId, src.cwd, src.point.pointId)
        : await forkCodexThread(await codexRuntime(), {
            threadId: src.point.sessionId,
            lastTurnId: src.point.pointId,
            cwd: src.cwd,
            model: src.model,
            policy: src.policy,
            log: (l) => console.log(l),
          });
  } catch (e) {
    forkAttachments?.discard();
    return { ok: false, error: mt("main.error.forkFailed", { detail: e instanceof Error ? e.message : String(e) }) };
  }
  if (!workspaces.createTab(tab.workspaceId, { id: newTabId, cwd: src.cwd, title: mt("main.tab.forkTitle", { title: tabTitleOf(tabId) }) })) {
    forkAttachments.discard();
    return { ok: false, error: mt("main.error.tabCreateFailed") };
  }
  sessions.adoptFork(newTabId, { provider: src.provider, cwd: src.cwd, model: src.model, effort: src.effort, policy: src.policy, sessionId }, forkAttachments.prefix);
  workspaces.activateTab(newTabId);
  return { ok: true, tabId: newTabId };
}

function tabTitleOf(tabId: string): string {
  const tab = workspaces.state().model.tabs.find((t) => t.id === tabId);
  return tab ? tabTitle(tab, mt("shared.untitledTab")) : mt("main.tab.fallbackTitle");
}

function attachmentsDir(): string {
  return join(app.getPath("userData"), "attachments");
}

/**
 * 떠나는 provider 에게 인계서를 쓰게 하고 그 답을 돌려준다.
 * 실패하면 빈 문자열 — 부르는 쪽이 기존 요약으로 조용히 돌아간다. 전환 자체를 막지는 않는다.
 */
async function askHandoffBrief(tabId: string): Promise<string> {
  const snap = sessions.snapshot(tabId);
  if (!snap.sessionId || snap.controller === "terminal") return "";
  if (sessions.events(tabId).length === 0) return "";
  const cwd = snap.cwd;
  if (!cwd) return "";
  const note = NOTE_FILE[snap.provider] ?? "AGENTS.md";
  const since = sessions.events(tabId).length;
  const sent = await handleChatSend(tabId, { text: handoffBriefPrompt(mt, snap.provider) });
  if (!sent.ok) return "";
  const started = Date.now();
  for (;;) {
    await new Promise((r) => setTimeout(r, 700));
    // 이 턴은 사람이 보고 있지 않다 — 노트 파일에 덧붙이는 것만 열고 나머지는 거절해서 멈추지 않게 한다.
    for (const req of sessions.pendingPermissions(tabId)) {
      const decision = handoffNotePermission(req.tool, req.input, { cwd, note, exists: (p) => existsSync(p) });
      if (decision === "allow") console.log(`[handoff] ${tabId} ${note} 쓰기 허용: ${req.tool}`);
      sessions.answerPermission(tabId, req.requestId, { behavior: decision });
    }
    const st = sessions.snapshot(tabId);
    const busy = st.status === "running" || st.status === "queued" || st.status === "waiting_permission" || st.limitWait !== null;
    const turned = sessions.events(tabId).slice(since).some((e) => e.type === "turn_result");
    if (!busy && turned) return lastReplyText(sessions.events(tabId).slice(since)).trim();
    if (!busy && st.status === "error") return "";
    if (Date.now() - started > 3 * 60_000) return "";
  }
}

/**
 * 채팅 탭마다 지금 보고 있는 브라우저 웹뷰. 렌더러가 알려 준다 —
 * 어느 웹뷰가 어느 탭의 것인지는 화면 쪽만 안다. 에이전트의 browser.read/click/fill 이 이걸 쓴다.
 */
const browserViews = new Map<string, { id: number; url: string }>();

/** 그 탭에 등록된 브라우저의 webContents. 없거나 죽었으면 뚜렷하게 알린다. */
function browserContents(tabId: string): Electron.WebContents {
  const reg = browserViews.get(tabId);
  if (!reg) throw new Error(mt("main.error.browserNotOpen"));
  const wc = webContents.fromId(reg.id);
  if (!wc || wc.isDestroyed()) {
    browserViews.delete(tabId);
    throw new Error(mt("main.error.browserClosed"));
  }
  return wc;
}

/** 등록된 브라우저에서 스크립트를 돌리고 결과를 받는다. */
async function runInBrowser(tabId: string, script: string): Promise<Record<string, unknown>> {
  const wc = browserContents(tabId);
  const out = await wc.executeJavaScript(script, true);
  if (!out || typeof out !== "object") throw new Error(mt("main.error.browserNoResult"));
  const r = out as Record<string, unknown>;
  if (typeof r.error === "string") throw new Error(r.error);
  return r;
}

/** 브라우저 화면을 PNG 로. rect 는 페이지의 CSS px 라 확대 배율을 곱해야 capturePage 좌표가 된다. */
async function captureBrowser(tabId: string, rect?: BrowserRect): Promise<{ png: Buffer; width: number; height: number }> {
  const wc = browserContents(tabId);
  const z = wc.getZoomFactor();
  const img = await wc.capturePage(
    rect && { x: Math.floor(rect.x * z), y: Math.floor(rect.y * z), width: Math.ceil(rect.width * z), height: Math.ceil(rect.height * z) },
  );
  // 패널이 가려져(display:none) 있으면 빈 그림이 온다
  if (img.isEmpty()) throw new Error(mt("main.error.browserCaptureEmpty"));
  const { width, height } = img.getSize();
  return { png: img.toPNG(), width, height };
}

/** 진짜 키 입력. 웹뷰에 포커스가 없으면 키가 페이지로 가지 않는다. */
async function pressInBrowser(tabId: string, events: KeyInput[]): Promise<void> {
  const wc = browserContents(tabId);
  wc.focus();
  for (const e of events) wc.sendInputEvent(e);
}

async function handleChatSend(
  tabId: string,
  payload: ChatSendDto,
): Promise<ChatSendResult> {
  const provider = sessions.snapshot(tabId).provider;
  if (provider === "agy" && Array.isArray(payload?.images) && payload.images.length > 0)
    return { ok: false, error: mt("session.error.agyImagesUnsupported") };
  const prepared = prepareChatImages(payload?.images, provider);
  if (!prepared.ok) return { ok: false, error: prepared.error };
  return sendChatMessage(tabId, payload?.text ?? "", prepared.prepared, payload?.steerIfBusy === true);
}

async function sendChatMessage(tabId: string, input: string, images: PreparedChatImage[] = [], steerIfBusy = false): Promise<ChatSendResult> {
  const text = input.trim();
  const { provider } = sessions.snapshot(tabId);
  if (provider === "codex" && isCodexSlashCommand(text)) return { ok: false, error: mt("session.msg.codexControl.unsupported", { command: text.split(/\s/)[0] }) };
  if (provider === "agy" && images.length)
    return { ok: false, error: mt("session.error.agyImagesUnsupported") };
  if (!text && images.length === 0)
    return { ok: false, error: mt("main.error.emptyContent") };

  await feedbackRunner?.stop(tabId);
  const feedbackCwd = workspaces.tab(tabId) ? sessions.snapshot(tabId).cwd : null;
  if (feedbackCwd) await feedbackRunner?.stopForCwd(feedbackCwd);

  const saved = saveChatImages({
    baseDir: attachmentsDir(),
    threadId: tabId,
    images,
  });
  if (!saved.ok) return { ok: false, error: saved.error };

  const ts = Date.now();
  const result = await sessions.send(tabId, text || mt("main.chat.imageOnly"), saved.stored, {
    type: "user_message",
    ts,
    id: `u-${ts}-${Math.random().toString(36).slice(2, 8)}`,
    text,
    images: saved.stored.length > 0 ? toHistoryImages(tabId, saved.stored) : undefined,
  }, { steerIfBusy });
  if (!result.ok) discardChatImageFiles(saved.stored.map(({ filePath }) => filePath));
  return result;
}

async function pickDirectory(
  sender: Electron.WebContents,
  defaultPath?: string,
): Promise<string | null> {
  const dir = await pickDirectoryRaw(sender, defaultPath);
  if (dir) approveRoot(dir); // 사용자가 직접 고른 경로 — 이후 탭 cwd·워크스페이스 경로로 쓸 수 있다
  return dir;
}

async function pickDirectoryRaw(
  sender: Electron.WebContents,
  defaultPath?: string,
): Promise<string | null> {
  const win = BrowserWindow.fromWebContents(sender);
  const opts: Electron.OpenDialogOptions = {
    properties: ["openDirectory", "createDirectory"],
    ...(defaultPath ? { defaultPath } : {}),
  };
  const result = win
    ? await dialog.showOpenDialog(win, opts)
    : await dialog.showOpenDialog(opts);
  return result.canceled ? null : (result.filePaths[0] ?? null);
}

function configureChatPermissions() {
  // 웹뷰와 HTML 미리보기는 각자의 파티션에서 차단한다. 기본 세션에서도 채팅 창의
  // 최상위 문서만 오디오를 요청할 수 있게 하고, 카메라와 다른 창의 녹음은 막는다.
  const allowed = new Set(["clipboard-read", "clipboard-sanitized-write", "fullscreen", "notifications"]);
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    permission === "media"
      ? contents === liveMainWindow()?.webContents && details.isMainFrame && details.mediaType === "audio"
      : allowed.has(permission));
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (permission !== "media") return callback(allowed.has(permission));
    if (contents !== liveMainWindow()?.webContents || !details.isMainFrame ||
        !("mediaTypes" in details) || details.mediaTypes?.length !== 1 || details.mediaTypes[0] !== "audio") {
      return callback(false);
    }
    if (process.platform === "darwin") {
      void systemPreferences.askForMediaAccess("microphone").then(
        ok => callback(ok && contents === liveMainWindow()?.webContents),
        () => callback(false),
      );
    } else if (process.platform === "win32") {
      const status = systemPreferences.getMediaAccessStatus("microphone");
      callback(status !== "denied" && status !== "restricted");
    } else callback(false);
  });
}

function registerIpc() {
  const isMainFrame = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) =>
    event.sender === liveMainWindow()?.webContents && event.senderFrame === event.sender.mainFrame;
  ipcMain.handle(IPC.speakerSetup, (e, id, download) =>
    isMainFrame(e) && dictation.speakerSetup(id, download === true));
  ipcMain.handle(IPC.speakerCheck, (e, id, pcm, samples) =>
    isMainFrame(e) ? dictation.speakerCheck(id, pcm, samples) : "failed");
  ipcMain.handle(IPC.dictationStatus, async e => {
    if (!isMainFrame(e)) return { model: dictation.defaultModel, status: "unsupported" };
    const { dictationModel } = store.loadSettings<Partial<AppSettingsDto>>({});
    return dictation.selection(dictationModel);
  });
  ipcMain.handle(IPC.dictationDownload, (e, id: string, model) => isMainFrame(e) && dictation.download(id, percent => {
    if (!e.sender.isDestroyed()) e.sender.send(IPC.dictationProgress, id, percent);
  }, model));
  ipcMain.handle(IPC.dictationInitialize, (e, id, model) =>
    isMainFrame(e) ? dictation.initialize(id, model) : "failed");
  ipcMain.on(IPC.dictationPrepare, (e, id, model) => {
    if (isMainFrame(e)) void dictation.prepare(id, model, text => {
      if (!e.sender.isDestroyed()) e.sender.send(IPC.dictationPartial, id, text);
    });
  });
  ipcMain.on(IPC.dictationChunk, (e, id, pcm) => {
    if (isMainFrame(e)) dictation.chunk(id, pcm);
  });
  ipcMain.handle(IPC.dictationTranscribe, (e, id, pcm, language, model) =>
    isMainFrame(e) ? dictation.transcribe(id, pcm, language, model) : { error: "failed" });
  ipcMain.on(IPC.dictationCancel, (e, id) => {
    if (isMainFrame(e) && typeof id === "string") dictation.cancel(id);
  });
  ipcMain.handle(IPC.harness, async (_event, tabId: string, action: HarnessAction) => {
    if (typeof tabId !== "string" || !workspaces.tab(tabId)?.open || !action || typeof action !== "object") throw new Error("Invalid harness request");
    const cwd = sessions.snapshot(tabId).cwd;
    if (!cwd || !harness) throw new Error("Project directory is required");
    if (action.type === "snapshot") return harness.snapshot(cwd, tabId);
    if (!await isFolderTrusted(cwd)) throw new Error("Project must be trusted before changing harness settings");
    if (sessions.snapshot(tabId).cwd !== cwd) throw new Error("Project changed");
    if (action.type === "confirm" && action.confirmationBlockId !== undefined) {
      if (typeof action.confirmationBlockId !== "string" || !action.confirmationBlockId || action.confirmationBlockId.length > 500) throw new Error("Invalid confirmation source");
      const source = await confirmationSource(store.iterateEvents(tabId), action);
      if (!source) throw new Error("Invalid confirmation source");
      if (!workspaces.tab(tabId)?.open || sessions.snapshot(tabId).cwd !== cwd || !await isFolderTrusted(cwd)) throw new Error("Project changed");
      if (!workspaces.tab(tabId)?.open || sessions.snapshot(tabId).cwd !== cwd) throw new Error("Project changed");
      const state = await harness.mutate(cwd, tabId, action, undefined, source);
      sendAll(IPC.harnessChanged);
      return state;
    }
    if (action.type === "linkVerification") {
      if (typeof action.runId !== "string" || action.runId.length > 200) throw new Error("Invalid verification evidence");
      let verification: VerifyEvent | undefined, count = 0;
      for (const event of store.iterateEvents(tabId)) {
        if (event.type === "verify" && event.runId === action.runId && !event.partial) verification = event;
        if (++count % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve));
      }
      if (!workspaces.tab(tabId)?.open || sessions.snapshot(tabId).cwd !== cwd) throw new Error("Project changed");
      if (!await isFolderTrusted(cwd)) throw new Error("Project must be trusted before linking evidence");
      if (!workspaces.tab(tabId)?.open || sessions.snapshot(tabId).cwd !== cwd) throw new Error("Project changed");
      const state = await harness.mutate(cwd, tabId, action, verification);
      sendAll(IPC.harnessChanged);
      return state;
    }
    if (action.type === "enable" && !action.enabled) {
      for (const other of workspaces.state().model.tabs) {
        const path = workspaces.resolveConfig(other.id)?.cwd;
        if (path && sameCwdOrNull(path, cwd) && harness.ownsRepair(other.id)) await feedbackRunner?.stop(other.id);
      }
    }
    if (action.type === "status" && action.status !== "active" && harness.ownsRepair(tabId)) await feedbackRunner?.stop(tabId);
    if (action.type === "verify" || action.type === "review") {
      // Bind before dispatch; the runner can emit a final event before its start promise resolves.
      const key = `harness-pending-${randomUUID()}`;
      await harness.bind(cwd, tabId, action.taskId, action.criterionIds, key);
      const guard = () => sessions.snapshot(tabId).cwd === cwd && !!workspaces.tab(tabId)?.open && harness!.bindingActive(key, tabId);
      if (!guard()) { harness.discard(key); throw new Error("Invalid evidence target"); }
      if (action.type === "verify" && action.autoRepair) {
        if (!feedbackRunner) throw new Error("Verification is unavailable");
        if (feedbackRunner.active(tabId)) { harness.discard(key); throw new Error(mt("chat.feedback.errors.busy")); }
        harness.ownRepair(tabId, true);
        const result = await feedbackRunner.start(tabId, { commands: action.commands, maxAttempts: 2 });
        if (!result.ok) { harness.ownRepair(tabId, false); harness.discard(key); throw new Error(result.error); }
        await harness.rekey(key, result.id);
      } else if (action.type === "verify") {
        const result = await startVerify(tabId, action.commands, guard);
        if (!result.ok) { harness.discard(key); throw new Error(result.error); }
        await harness.rekey(key, result.runId);
      } else {
        const result = await startCrossReview(tabId, undefined, guard);
        if (!result.ok) { harness.discard(key); throw new Error(result.error); }
        await harness.rekey(key, result.reviewTabId);
      }
      return harness.snapshot(cwd, tabId);
    }
    const state = await harness.mutate(cwd, tabId, action);
    sendAll(IPC.harnessChanged);
    return state;
  });
  ipcMain.on(IPC.controlOpenReady, (event) => {
    const win = liveMainWindow();
    if (!win || event.sender !== win.webContents) return;
    controlOpenReady = true;
    for (const req of pendingControlOpen.splice(0)) win.webContents.send(IPC.controlOpen, req);
  });
  ipcMain.handle(
    IPC.appInfo,
    (): AppInfoDto => ({
      version: app.getVersion(),
      platform: process.platform,
      userDataPath: app.getPath("userData"),
      userName: userInfo().username,
      logPath: logger.file,
    }),
  );
  // cask 가 깔려 있어도 지금 띄운 것이 그 앱이어야 한다 — 다른 곳의 빌드에서 누르면 /Applications 의 앱이 바뀐다.
  const fromCask = () => app.isPackaged && /^\/Applications\/Sudal\.app\//.test(realpathSync(process.execPath));
  // Windows 는 설치 프로그램으로 깐 앱이면 electron-updater 로 앱 안에서 받는다(app-update-win.ts). 상태·IPC 는 macOS 와 같다.
  const isWin = process.platform === "win32";
  // 업데이트 상태는 main 이 들고 있다 — 설정 카드와 사이드바가 같은 것을 보고, 화면을 옮겼다 돌아와도 이어 보이게.
  let lastCheck: UpdateCheckDto | null = null;
  let dmgSize: number | undefined;
  let update: { target: string; job: Promise<UpdateRunResult>; progress: UpdateProgress } | null = null;
  let installed: string | null = null;
  let updateError: string | undefined;
  const updateStatus = (): UpdateStatusDto => ({
    running: update?.target ?? null,
    installed,
    ...(update ? { phase: update.progress.phase, ...(update.progress.percent !== undefined ? { percent: update.progress.percent } : {}) } : {}),
    check: lastCheck,
    ...(updateError ? { error: updateError } : {}),
  });
  const announceUpdate = () => sendAll(IPC.appUpdateChanged, updateStatus());
  // 확인은 한 번에 하나만 — 자동 확인과 수동 확인이 겹치면 같은 요청의 결과를 나눠 받는다(응답이 뒤바뀌어 옛 결과가 덮지 않게).
  let checking: Promise<UpdateCheckDto> | null = null;
  let lastCheckAt = 0;
  const checkUpdate = (): Promise<UpdateCheckDto> => {
    checking ??= (async () => {
      const current = app.getVersion();
      const [latest, cask] = await Promise.all([fetchLatestRelease(), !isWin && fromCask() ? caskVersion(await cliDiscovery().buildEnv()) : null]);
      dmgSize = latest.dmgSize;
      const brew = isWin ? app.isPackaged : cask !== null;
      lastCheck = { current, latest: latest.version, available: compareVersions(latest.version, current) > 0, releaseUrl: latest.url, brew };
      lastCheckAt = Date.now();
      announceUpdate();
      return lastCheck;
    })().finally(() => (checking = null));
    return checking;
  };
  ipcMain.handle(IPC.appUpdateCheck, checkUpdate);
  // 새 버전은 앱이 스스로 알아본다 — 설정에 들어가 확인을 누르지 않아도 사이드바에 보이게. 네트워크가 없으면 조용히 넘어간다.
  // 6시간에 한 번이면 충분하다(GitHub 는 로그인 없는 요청을 IP 마다 시간당 60회로 묶는다). 맥이 잠든 동안에는 타이머가
  // 가지 않으므로 고정 간격 대신 지난 시간을 보고, 잠에서 깰 때도 본다.
  const AUTO_CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
  const autoCheck = () => {
    if (update || installed || Date.now() - lastCheckAt < AUTO_CHECK_EVERY_MS) return;
    checkUpdate().catch((e) => console.log(`[update] 자동 확인 실패: ${e instanceof Error ? e.message : String(e)}`));
  };
  setTimeout(autoCheck, 10_000);
  setInterval(autoCheck, 30 * 60 * 1000);
  // 깨어난 직후에는 네트워크가 아직 없을 수 있어 조금 기다린다
  powerMonitor.on("resume", () => setTimeout(autoCheck, 30_000));
  ipcMain.handle(IPC.appUpdateStatus, updateStatus);
  ipcMain.handle(IPC.appUpdateRun, (): Promise<UpdateRunResult> => {
    if (update) return update.job;
    // 진행 상태를 본 뒤 다시 붙기 전에 끝났을 수 있다 — 다시 돌리지 않고 결과를 준다
    if (installed) return Promise.resolve({ ok: true, version: installed });
    if (isWin ? !app.isPackaged : !fromCask()) return Promise.resolve({ ok: false, error: mt(isWin ? "main.update.installerOnly" : "main.update.caskOnly") });
    const target = lastCheck?.latest;
    if (!target) return Promise.resolve({ ok: false, error: mt("main.update.checkFirst") });
    const onProgress = (p: UpdateProgress) => {
      if (!update) return;
      update.progress = p;
      announceUpdate();
    };
    const job = (isWin ? winDownloadUpdate(target, onProgress) : cliDiscovery().buildEnv().then((env) => brewUpgrade(env, target, { dmgSize, onProgress })))
      .then((r) => {
        console.log(r.ok ? `[update] ${isWin ? "내려받기" : "brew upgrade"} 완료 (${r.version})` : `[update] ${r.error}`);
        if (r.ok) installed = r.version;
        else updateError = r.error;
        return r;
      })
      .finally(() => {
        update = null;
        announceUpdate();
      });
    updateError = undefined;
    update = { target, job, progress: { phase: "checking" } };
    announceUpdate();
    return job;
  });
  ipcMain.handle(IPC.appRelaunch, async () => {
    // Windows 에서 받아 둔 업데이트가 있으면 설치 프로그램이 앱을 닫고 깐 뒤 새 버전을 띄운다
    if (isWin && (await winQuitAndInstall())) return;
    app.relaunch();
    app.quit();
  });
  otter = new OtterWindow({
    state: () => {
      const st = workspaces.state();
      return otterState(
        st.model.tabs
          .filter((t) => t.open)
          .map((t) => ({
            id: t.id,
            title: tabTitle(t, mt("shared.untitledTab")),
            status: st.statuses[t.id] ?? "idle",
            attention: st.attention[t.id],
            doneAt: otterDoneAt.get(t.id),
            limitUntil: sessions.limitUntil(t.id),
          })),
      );
    },
    bubble: otterBubble,
    appFocused: () => !!liveMainWindow() && BrowserWindow.getFocusedWindow() === mainWindow,
    open: (tabId) => {
      showMainWindow();
      if (tabId && workspaces.tab(tabId)) workspaces.activateTab(tabId);
    },
    openSettings: () => {
      const { win, created } = showMainWindow();
      // 새로 만든 창이면 렌더러가 단축키 리스너를 달 때까지 기다린다(deliverControlOpen 과 같은 이유)
      if (created) win.webContents.once("did-finish-load", () => setTimeout(() => win.webContents.send(IPC.shortcut, "open-settings"), 400));
      else win.webContents.send(IPC.shortcut, "open-settings");
    },
    turnOff: () => {
      store.saveSettings({ ...store.loadSettings<Record<string, unknown>>({}), otter: false });
      const s = appSettings();
      applyAppSettings(s);
      sendAll(IPC.appSettingsChanged, s);
    },
    loadPosition: () => {
      const p = store.loadSettings<{ otterPosition?: { x: number; y: number } }>({}).otterPosition;
      return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : null;
    },
    savePosition: (p) => store.saveSettings({ ...store.loadSettings<Record<string, unknown>>({}), otterPosition: p }),
    menuLabels: () => ({ hide: mt("main.otter.menu.hide"), snooze: mt("main.otter.menu.snooze"), settings: mt("main.otter.menu.settings") }),
  });
  applyAppSettings(appSettings());
  ipcMain.handle(IPC.appSettingsGet, (): AppSettingsDto => appSettings());
  ipcMain.handle(IPC.appSettingsSet, (_e, patch: Partial<AppSettingsDto>): AppSettingsDto => {
    if (!patch || typeof patch !== "object") throw new Error(mt("main.error.badArgs"));
    const cur = store.loadSettings<Record<string, unknown>>({});
    const next = { ...cur };
    if (patch.theme !== undefined) {
      if (!isThemeMode(patch.theme)) throw new Error(mt("main.error.badTheme"));
      next.theme = patch.theme;
    }
    if (patch.language !== undefined) {
      if (!isLanguageSetting(patch.language)) throw new Error(mt("main.error.badLanguage"));
      next.language = patch.language;
    }
    if (patch.warmTarget !== undefined) {
      if (patch.warmTarget !== "active" && patch.warmTarget !== "off") throw new Error(mt("main.error.badWarmTarget"));
      next.warmTarget = patch.warmTarget;
    }
    if (patch.sessionIdleMinutes !== undefined) {
      const n = Number(patch.sessionIdleMinutes);
      if (!Number.isFinite(n) || n < SESSION_IDLE_MINUTES_MIN || n > SESSION_IDLE_MINUTES_MAX) throw new Error(mt("main.error.idleMinutesRange", { min: SESSION_IDLE_MINUTES_MIN, max: SESSION_IDLE_MINUTES_MAX }));
      next.sessionIdleMinutes = Math.round(n);
    }
    if (patch.keepBrowserLogin !== undefined) {
      next.keepBrowserLogin = patch.keepBrowserLogin === true;
      // 끄면 적어 둔 것을 지운다 — 설정만 바꾸고 파일이 남아 있으면 끈 게 아니다.
      if (!next.keepBrowserLogin) forgetSessionCookies(app.getPath("userData"));
    }
    if (patch.mobileAccess !== undefined) next.mobileAccess = patch.mobileAccess === true;
    if (patch.dictationModel !== undefined) {
      if (!isDictationModel(patch.dictationModel)) throw new Error(mt("main.error.badArgs"));
      next.dictationModel = patch.dictationModel;
    }
    if (patch.codexComposerPredictions !== undefined) next.codexComposerPredictions = patch.codexComposerPredictions === true;
    if (patch.notifyOnDone !== undefined) {
      if (!isNotifyOnDone(patch.notifyOnDone)) throw new Error(mt("main.error.badNotifySetting"));
      next.notifyOnDone = patch.notifyOnDone;
    }
    if (patch.otter !== undefined) next.otter = patch.otter === true;
    if (patch.otterRoam !== undefined) next.otterRoam = patch.otterRoam === true;
    // 슬라이더 값이라 범위 밖이면 거절하지 않고 끝값으로 맞춘다
    if (patch.otterRoamPauseSec !== undefined) next.otterRoamPauseSec = roamValue(patch.otterRoamPauseSec, "pauseSec");
    if (patch.otterRoamRunPct !== undefined) next.otterRoamRunPct = roamValue(patch.otterRoamRunPct, "runPct");
    if (patch.otterRoamDistancePct !== undefined) next.otterRoamDistancePct = roamValue(patch.otterRoamDistancePct, "distancePct");
    if (patch.newTabPolicy !== undefined) {
      if (!isNewTabPolicy(patch.newTabPolicy)) throw new Error(mt("main.error.badPolicy"));
      next.newTabPolicy = patch.newTabPolicy;
    }
    if (patch.newTabModel && typeof patch.newTabModel === "object") {
      const cur = appSettings().newTabModel;
      next.newTabModel = {
        claude: patch.newTabModel.claude !== undefined ? modelSetting(patch.newTabModel.claude) : cur.claude,
        codex: patch.newTabModel.codex !== undefined ? modelSetting(patch.newTabModel.codex) : cur.codex,
        agy: patch.newTabModel.agy !== undefined ? modelSetting(patch.newTabModel.agy) : cur.agy,
      };
    }
    // 경로를 고르는 건 main 의 선택 창(app:pick-worktree-dir)만 한다 — 여기서는 기본값으로 되돌리기만 받는다
    if (patch.worktreeDirCustom === false) delete next.worktreeDir;
    if (patch.maxConcurrent !== undefined) {
      const n = Number(patch.maxConcurrent);
      if (!Number.isFinite(n) || n < MAX_CONCURRENT_MIN || n > MAX_CONCURRENT_MAX) throw new Error(mt("main.error.maxConcurrentRange", { min: MAX_CONCURRENT_MIN, max: MAX_CONCURRENT_MAX }));
      next.maxConcurrent = Math.round(n);
    }
    store.saveSettings(next);
    const applied = appSettings();
    applyAppSettings(applied);
    // 다른 창과 설정 화면 밖의 화면도 새 값을 받는다(표시 언어를 따라가게)
    sendAll(IPC.appSettingsChanged, applied);
    if (patch.mobileAccess !== undefined) void syncMobile();
    // 예열을 켰으면 보고 있는 탭을 지금 띄워 둔다
    if (patch.warmTarget === "active") {
      const active = workspaces.state().model.activeTabId;
      if (active) void sessions.warm(active);
    }
    return applied;
  });
  ipcMain.handle(IPC.appPickWorktreeDir, async (e): Promise<AppSettingsDto> => {
    const dir = await pickDirectoryRaw(e.sender);
    if (dir) {
      store.saveSettings({ ...store.loadSettings<Record<string, unknown>>({}), worktreeDir: resolve(dir) });
      approveRoot(dir);
    }
    return appSettings();
  });
  ipcMain.handle(IPC.appOpenPath, async (_e, which: "data" | "worktrees") => {
    const dir = which === "worktrees" ? worktreeRootDir() : app.getPath("userData");
    // 아직 worktree 를 하나도 안 만들었으면 폴더가 없다 — 열 수 있게 만들어 둔다
    if (which === "worktrees") mkdirSync(dir, { recursive: true });
    const err = await shell.openPath(dir);
    if (err) throw new Error(err);
  });
  ipcMain.handle(IPC.appOpenLogs, () =>
    shell.openPath(logger.dir).then(() => undefined),
  );
  rendererState = new RendererState(app.getPath("userData"));
  ipcMain.handle(IPC.saveWake, (e, value) => isMainFrame(e) && rendererState.saveWake(value));
  ipcMain.handle(IPC.stateLoad, () => rendererState.load());
  ipcMain.on(IPC.stateSet, (_e, key: unknown, value: unknown) => {
    if (typeof key === "string" && (typeof value === "string" || value === null)) rendererState.set(key, value);
  });
  ipcMain.on(IPC.rendererError, (_e, err: RendererErrorDto) => {
    console.error(
      `[renderer] ${err.kind}: ${err.message}${err.source ? ` (${err.source})` : ""}`,
      err.stack ?? "",
    );
  });
  ipcMain.handle(IPC.cliStatus, (_e, provider: Provider) =>
    cliStatus(provider),
  );
  ipcMain.handle(IPC.appModels, (_e, provider: Provider, opts?: { force?: boolean }) => {
    if (!PROVIDERS.includes(provider)) return { models: [], source: "static" as const };
    if (opts?.force) invalidateModels(provider);
    return listModels(provider, { claude: () => claudeRuntime(), codex: () => codexRuntime(), agy: () => agyRuntime(), log: (l) => console.log(l) }, opts);
  });
  ipcMain.handle(
    IPC.cliCandidates,
    (_e, provider: Provider): Promise<CliCandidateDto[]> =>
      cliDiscovery().listCandidates(provider),
  );
  ipcMain.handle(
    IPC.cliSetOverride,
    async (_e, provider: Provider, binPath: string | null): Promise<OverrideSetResultDto> => {
      const result = cliDiscovery().setOverride(provider, binPath);
      if (result.ok) await refreshAvailableProviders();
      return result;
    },
  );
  ipcMain.handle(IPC.cliRefresh, async () => {
    await refreshAvailableProviders();
  });
  ipcMain.handle(IPC.cliDiagnostics, () => cliDiagnostics());

  ipcMain.handle(IPC.chatSend, (_e, tabId: string, payload: ChatSendDto) =>
    handleChatSend(tabId, payload),
  );
  const feedbackStore = new VerificationFeedbackStore(join(app.getPath("userData"), "verification-feedback"));
  feedbackRunner = new VerificationFeedbackRunner({
    context(tabId) {
      const tab = workspaces.tab(tabId);
      if (!tab?.open) return { cwd: "", provider: "", busy: false, available: false };
      const snapshot = sessions.snapshot(tabId);
      const cwd = snapshot.cwd ?? "";
      const ownBusy = sessions.hasActiveWork(tabId);
      const othersBusy = workspaces.state().model.tabs.some(other => other.open && other.id !== tabId && sessions.hasActiveWork(other.id) && sameCwdOrNull(workspaces.resolveConfig(other.id)?.cwd ?? null, cwd));
      return { cwd, provider: snapshot.provider,
        available: snapshot.controller === "app" && !!cwd,
        ownBusy, busy: ownBusy || othersBusy || (!!cwd && verifyRunner.runningIn(cwd)),
      };
    },
    async revision(cwd, signal) {
      try { return await verificationRevision(cwd, signal); }
      catch (error) { throw new Error(`${mt("chat.feedback.errors.revision")}\n${error instanceof Error ? error.message : String(error)}`); }
    },
    async verify(tabId, cwd, commands, signal) {
      let finish!: (event: VerifyEvent) => void;
      const done = new Promise<VerifyEvent>(resolve => { finish = resolve; });
      const runner = new VerifyRunner((id, event) => {
        if (workspaces.tab(id)?.open) sessions.note(id, event);
        if (!event.partial && event.status !== "running") finish(event);
      });
      const abort = () => { runner.abort(tabId); };
      signal.addEventListener("abort", abort);
      try {
        const env = await cliDiscovery().buildEnv();
        if (signal.aborted) throw new Error(mt("chat.feedback.reasons.interrupted"));
        const started = await runner.start({ tabId, cwd, commands, env });
        if (!started.ok) throw new Error(started.error);
        if (signal.aborted) abort();
        return await done;
      } finally { signal.removeEventListener("abort", abort); runner.dispose(); }
    },
    async send(tabId, prompt, signal) {
      if (signal.aborted || !workspaces.tab(tabId)?.open) return { ok: false, error: mt("main.error.tabNotFound") };
      const cwd = sessions.snapshot(tabId).cwd;
      if (!cwd || !await isFolderTrusted(cwd) || signal.aborted || !workspaces.tab(tabId)?.open || sessions.snapshot(tabId).cwd !== cwd) return { ok: false, error: mt("chat.feedback.errors.context") };
      if (sessions.hasActiveWork(tabId)) return { ok: false, error: mt("chat.feedback.errors.busy") };
      return sessions.send(tabId, prompt, [], { type: "notice", ts: Date.now(), key: `verification-feedback-${feedbackRunner?.snapshot(tabId)?.id}`, level: "notice", ...appMsg("chat.msg.verificationFeedbackSent") });
    },
    abortFix: tabId => sessions.abort(tabId),
    emit: state => {
      sendAll(IPC.feedbackChanged, state);
      if (harness?.ownsRepair(state.tabId) && ["passed", "failed", "stopped", "stale"].includes(state.phase)) {
        harness.ownRepair(state.tabId, false);
        void harness.record(state.id, "command", state.phase === "passed" ? "passed" : state.phase === "failed" ? "failed" : "unconfirmed", state.verification?.runId ?? state.id, state.revision).then(() => sendAll(IPC.harnessChanged)).catch(() => {});
      }
    },
    load: tabId => feedbackStore.load(tabId),
    save: state => feedbackStore.save(state),
    error: key => mt(({ busy: "chat.feedback.errors.busy", options: "chat.feedback.errors.options", context: "chat.feedback.errors.context" } as const)[key]),
  });
  ipcMain.handle(IPC.feedbackStart, async (_e, tabId: unknown, options: FeedbackStartOptions) => {
    if (typeof tabId !== "string") return { ok: false, error: mt("main.error.badArgs") };
    if (!workspaces.tab(tabId)?.open) return { ok: false, error: mt("main.error.tabNotFound") };
    const cwd = sessions.snapshot(tabId).cwd;
    if (!cwd || !await isFolderTrusted(cwd) || !workspaces.tab(tabId)?.open || sessions.snapshot(tabId).cwd !== cwd) return { ok: false, error: mt("chat.feedback.errors.context") };
    return feedbackRunner!.start(tabId, options);
  });
  ipcMain.handle(IPC.feedbackStop, (_e, tabId: unknown) => typeof tabId === "string" ? feedbackRunner!.stop(tabId) : undefined);
  ipcMain.handle(IPC.feedbackSnapshot, (_e, tabId: unknown) => typeof tabId === "string" ? feedbackRunner!.refresh(tabId) : null);
  ipcMain.handle(IPC.chatVerify, (_e, tabId: string, opts?: { commands?: unknown }) => {
    if (typeof tabId !== "string") return { ok: false, error: mt("main.error.tabIdMissing") } satisfies VerifyStartResult;
    // commands 를 줬는데 모양이 틀리면(문자열·빈 배열·잘못된 원소) 저장된 명령으로 대체하지 않고 거절한다
    if (opts && "commands" in opts && opts.commands !== undefined) {
      if (!Array.isArray(opts.commands) || opts.commands.length === 0 || !opts.commands.every((c) => typeof c === "string" && c.trim())) return { ok: false, error: mt("main.verify.commandsInvalid") } satisfies VerifyStartResult;
      const commands = parseVerifyCommands((opts.commands as string[]).join("\n"));
      if (commands.length === 0) return { ok: false, error: mt("main.verify.noCommandsToRun") } satisfies VerifyStartResult;
      return startVerify(tabId, commands);
    }
    return startVerify(tabId);
  });
  ipcMain.handle(IPC.chatVerifyAbort, async (_e, tabId: string) => {
    if (typeof tabId !== "string") return false;
    if (feedbackRunner?.active(tabId)) { await feedbackRunner.stop(tabId); return true; }
    return verifyRunner.abort(tabId);
  });
  ipcMain.handle(IPC.chatVerifySuggest, (_e, tabId: string) => (typeof tabId === "string" ? verifySuggestions(tabId) : []));
  orchestrator = new Orchestrator({
    dir: join(app.getPath("userData"), "orchestration"),
    cliCommand: () => {
      // Windows: 워커 env 의 PATH 앞에 전용 shim 폴더가 있어(sdkEnv) cmd·PowerShell·Git Bash 어디서든 `sudal` 로 된다.
      // 환경 변수를 앞에 붙이는 문법이 셸마다 달라 shim 없이 셸에 무관한 한 줄은 만들 수 없다 — shim 을 못 쓰면 로그에 남는다.
      if (process.platform === "win32") return "sudal";
      const shim = join(app.getPath("home"), ".local", "bin", "sudal");
      return existsSync(shim) ? "sudal" : `ELECTRON_RUN_AS_NODE=1 ${shellQuote(process.execPath)} ${shellQuote(join(cliDir(), "sudal.cjs"))}`;
    },
    log: (line) => console.log(line),
    createWorkerTab: async (o) => {
      const model = workspaces.state().model;
      const norm = (p: string) => {
        try {
          return realpathSync(p);
        } catch {
          return p;
        }
      };
      // 코디네이터 탭과 같은 워크스페이스가 먼저다. 사람이 코디네이터면 cwd 가 같은 워크스페이스, 화면의 탭 순
      const wsOf = (tabId: string | null | undefined) => model.workspaces.find((w) => w.id === model.tabs.find((t) => t.id === tabId)?.workspaceId);
      const ws = wsOf(o.coordinatorTabId) ?? model.workspaces.find((w) => w.path && norm(w.path) === norm(o.cwd)) ?? wsOf(model.activeTabId) ?? model.workspaces[0];
      if (!ws) return { ok: false, error: mt("main.error.noWorkspace"), stage: "creating_tab" };
      const prevActive = model.activeTabId;
      const env = await cliDiscovery().buildEnv();
      let tabId: string | null;
      let cwd = o.cwd;
      let worktree: WorktreeMeta | undefined;
      if (o.worktree) {
        const wt = await worktreeCreate(o.cwd, env, { rootDir: worktreeRootDir(), slug: worktreeSlug(`worker-${o.provider}`) });
        if (!wt.ok) return { ok: false, error: wt.error, stage: "creating_workspace" };
        worktree = wt.worktree;
        cwd = wt.worktree.path;
        tabId = workspaces.createTab(ws.id, { cwd, worktree, title: o.title });
      } else {
        tabId = workspaces.createTab(ws.id);
        if (tabId) workspaces.renameTab(tabId, o.title);
      }
      if (!tabId) return { ok: false, error: mt("main.error.tabMakeFailed"), stage: "creating_tab" };
      sessions.configure(tabId, { cwd, provider: o.provider, policy: o.policy, model: o.model });
      // 워커는 화면을 빼앗지 않는다
      if (prevActive && prevActive !== tabId) workspaces.activateTab(prevActive);
      return { ok: true, tabId, cwd, worktree };
    },
    send: (tabId, text) => handleChatSend(tabId, { text }),
    snapshot: (tabId) => {
      if (!workspaces.tab(tabId)) return null;
      const s = sessions.snapshot(tabId);
      return workerSnapshotFrom(s.status, s.limitWait !== null, sessions.pendingPermissions(tabId).length, sessions.events(tabId));
    },
    abort: (tabId) => void sessions.abort(tabId),
    tabCwd: (tabId) => (workspaces.tab(tabId) ? sessions.snapshot(tabId).cwd : null),
    tabInfo: (tabId) => {
      const tab = workspaces.tab(tabId);
      if (!tab) return null;
      const s = sessions.snapshot(tabId);
      return { provider: s.provider, cwd: s.cwd, worktree: tab.worktree, model: s.model, policy: s.policy };
    },
    configureTab: (tabId, patch) => void sessions.configure(tabId, { policy: patch.policy, model: patch.model }),
    tabsUsingCwd: (p, exceptTabId) => {
      const norm = (x: string) => {
        try {
          return realpathSync(x);
        } catch {
          return x;
        }
      };
      const target = norm(p);
      return workspaces
        .state()
        .model.tabs.filter((t) => t.open && t.id !== exceptTabId)
        .filter((t) => {
          const cwd = sessions.snapshot(t.id).cwd;
          return !!cwd && isWithin(target, norm(cwd));
        })
        .map((t) => t.id);
    },
    cleanupWorker: async (tabId, worktree) => {
      const tab = workspaces.tab(tabId);
      if (!tab) return { tabClosed: false, worktreeRemoved: false };
      if (sessions.isBusy(tabId)) return { tabClosed: false, worktreeRemoved: false, error: mt("main.error.tabStillRunning") };
      let worktreeRemoved = false;
      const wt = tab.worktree ?? worktree;
      if (wt) {
        const env = await cliDiscovery().buildEnv();
        // 환경을 읽는 사이에 사용자가 그 탭에 지시를 보냈을 수 있다 — 지우기 직전에 다시 본다
        if (sessions.isBusy(tabId)) return { tabClosed: false, worktreeRemoved: false, error: mt("main.error.tabStartedStopCleanup") };
        const r = await worktreeRemove(env, wt, { force: true });
        if (!r.ok) return { tabClosed: false, worktreeRemoved: false, error: r.error };
        worktreeRemoved = true;
        workspaces.clearWorktree(tabId);
        sessions.configure(tabId, { cwd: wt.repo });
      }
      if (sessions.isBusy(tabId)) return { tabClosed: false, worktreeRemoved, error: mt("main.error.tabStartedNotClosed") };
      workspaces.closeTab(tabId);
      return { tabClosed: true, worktreeRemoved };
    },
    maxConcurrent: () => sessions.getMaxConcurrent(),
    setCoordinatorTabs: (ids) => sessions.setExemptTabs(ids),
    onChanged: (runId, state, event) => {
      sendAll(IPC.orchChanged, runId);
      // Run 단위 알림: 사람이 봐야 하는 질문/에스컬레이션/탭 소실, 그리고 모든 Task 가 끝났을 때
      if (event.type === "message" && event.message.to === "run" && (event.message.type === "question" || event.message.type === "escalation" || event.message.noteKind === "worker_tab_missing" || event.message.noteKind === "turn_ended_without_report")) {
        const kind = event.message.type === "question" ? mt("cli.notify.workerQuestion") : event.message.type === "escalation" ? mt("cli.notify.workerEscalation") : mt("cli.notify.needsAttention");
        notifyIfUnfocused(`${kind} · ${state.run.objective.slice(0, 40)}`, event.message.body, state.run.coordinator.kind === "tab" ? state.run.coordinator.tabId : undefined);
      }
      if ((event.type === "dispatch_settled" || event.type === "dispatch_abandoned") && runSettled(state) && !notifiedRuns.has(runId)) {
        notifiedRuns.add(runId);
        if (appSettings().notifyOnDone !== "off") notify(`${mt("cli.notify.runDone")} · ${state.run.objective.slice(0, 40)}`, runSummary(mt, state), state.run.createdBy.kind === "tab" ? state.run.createdBy.tabId : undefined);
      }
      // 카드는 Run 을 만든 탭에 남긴다(사람이 인수해도 그 탭의 카드가 계속 따라간다)
      const cardTab = state.run.createdBy.kind === "tab" ? state.run.createdBy.tabId : null;
      if (cardTab && Orchestrator.isCardEvent(event) && workspaces.tab(cardTab)) sessions.note(cardTab, { type: "orchestration", ts: Date.now(), ...orchestrator!.cardView(runId) });
    },
  });
  const orchOk = (fn: () => unknown): { ok: true } | { ok: false; error: string } => {
    try {
      fn();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof OrchError || e instanceof Error ? e.message : String(e) };
    }
  };
  ipcMain.handle(IPC.orchList, () => orchestrator!.list());
  ipcMain.handle(IPC.orchReply, (_e, runId: string, questionId: string, body: string) => orchOk(() => orchestrator!.reply({ runId: String(runId), actor: { kind: "user" }, questionId: String(questionId), body: String(body) })));
  ipcMain.handle(IPC.orchFollowup, (_e, runId: string, dispatchId: string, body: string) => orchOk(() => orchestrator!.send({ runId: String(runId), actor: { kind: "user" }, type: "followup", to: `dispatch:${String(dispatchId)}`, body: String(body) })));
  ipcMain.handle(IPC.orchTakeover, (_e, runId: string) => orchOk(() => orchestrator!.takeover(String(runId))));
  ipcMain.handle(IPC.orchWorker, async (_e, runId: string, dispatchId: string, action: "retain" | "release" | "stop" | "abandon" | "cleanup") => {
    if (action === "cleanup") {
      try {
        await orchestrator!.workerCleanup({ runId: String(runId), actor: { kind: "user" }, dispatchId: String(dispatchId) });
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
    return orchOk(() => orchestrator!.workerAction({ runId: String(runId), actor: { kind: "user" }, dispatchId: String(dispatchId), action }));
  });
  ipcMain.handle(IPC.orchGate, (_e, runId: string, gateId: string, resolution: string) => orchOk(() => orchestrator!.gateResolve({ runId: String(runId), actor: { kind: "user" }, gateId: String(gateId), resolution: String(resolution) })));
  ipcMain.handle(IPC.orchClose, (_e, runId: string) => orchOk(() => orchestrator!.close(String(runId), { kind: "user" })));
  ipcMain.handle(IPC.chatFanout, (_e, tabId: string, req: FanoutStartDto) => (typeof tabId === "string" && req && typeof req === "object" ? startFanout(tabId, req) : ({ ok: false, error: mt("main.error.badRequest") } satisfies FanoutStartResult)));
  ipcMain.handle(IPC.chatFanoutCompare, (_e, tabId: string, fanoutId: string) => fanoutCompare(String(tabId), String(fanoutId)));
  ipcMain.handle(IPC.chatFanoutAdopt, (_e, tabId: string, fanoutId: string, variantTabId: string) => fanoutAdopt(String(tabId), String(fanoutId), String(variantTabId)));
  ipcMain.handle(IPC.chatFanoutCleanup, (_e, tabId: string, fanoutId: string) => fanoutCleanup(String(tabId), String(fanoutId)));
  ipcMain.handle(IPC.chatCrossReview, (_e, tabId: string, opts?: unknown) => {
    if (typeof tabId !== "string") throw new Error(mt("main.error.badArgs"));
    return startCrossReview(tabId, opts);
  });
  ipcMain.handle(IPC.chatAttachTerminal, async (_e, tabId: string) => {
    await feedbackRunner?.stop(tabId);
    return sessions.attachTerminal(tabId);
  });
  ipcMain.handle(IPC.chatDetachTerminal, (_e, tabId: string) =>
    sessions.detachTerminal(tabId),
  );
  ipcMain.handle(IPC.chatAbort, async (_e, tabId: string) => { const owned = feedbackRunner?.active(tabId) ?? false; await feedbackRunner?.stop(tabId); return sessions.abort(tabId) || owned; });
  ipcMain.handle(IPC.chatLimitRetry, (_e, tabId: string) => sessions.limitRetryNow(tabId));
  ipcMain.handle(IPC.chatLimitCancel, (_e, tabId: string) => sessions.limitCancel(tabId));
  ipcMain.handle(IPC.chatQueueRemove, (_e, tabId: string, id: string) => {
    if (typeof tabId !== "string" || typeof id !== "string") throw new Error(mt("main.error.badArgs"));
    return sessions.queueRemove(tabId, id);
  });
  ipcMain.handle(IPC.chatQueueSendNext, (_e, tabId: string, expectedId: string) => {
    if (typeof tabId !== "string" || typeof expectedId !== "string") throw new Error(mt("main.error.badArgs"));
    return sessions.queueSendNext(tabId, expectedId);
  });
  ipcMain.handle(IPC.chatFork, (_e, tabId: string, pointId: string) => {
    if (typeof tabId !== "string" || typeof pointId !== "string") throw new Error(mt("main.error.badArgs"));
    return forkTab(tabId, pointId);
  });
  ipcMain.handle(IPC.chatQueueSteer, (_e, tabId: string, id: string) => {
    if (typeof tabId !== "string" || typeof id !== "string") throw new Error(mt("main.error.badArgs"));
    return sessions.queueSteer(tabId, id);
  });
  ipcMain.handle(IPC.chatQueueUpdate, (_e, tabId: string, id: string, text: string) => {
    if (typeof tabId !== "string" || typeof id !== "string" || typeof text !== "string") throw new Error(mt("main.error.badArgs"));
    return sessions.queueUpdate(tabId, id, text.slice(0, 20_000));
  });
  ipcMain.handle(
    IPC.chatPermission,
    (_e, tabId: string, requestId: string, answer: PermissionAnswer) =>
      sessions.answerPermission(tabId, requestId, answer),
  );
  ipcMain.handle(
    IPC.chatConfigure,
    async (_e, tabId: string, patch: Partial<SessionConfigDto>) => {
      if (typeof tabId !== "string" || !patch || typeof patch !== "object") throw new Error(mt("main.error.badArgs"));
      await feedbackRunner?.stop(tabId);
      const clean: Partial<SessionConfigDto> = {};
      if ("cwd" in patch) {
        // 탭 cwd 는 파일 조작·git·언어 서버의 경계가 된다 — 사용자가 디렉토리 선택 창으로 고른 루트 안만 받는다.
        if (patch.cwd === null || patch.cwd === "") clean.cwd = null;
        else if (typeof patch.cwd === "string" && isApprovedDir(patch.cwd)) clean.cwd = patch.cwd;
        else throw new Error(unapprovedDir());
      }
      if (patch.provider !== undefined) {
        if (!PROVIDERS.includes(patch.provider)) throw new Error(mt("main.error.badProvider"));
        clean.provider = patch.provider;
      }
      if (patch.policy !== undefined) {
        if (!isPermissionPolicy(patch.policy)) throw new Error(mt("main.error.badPolicy"));
        clean.policy = patch.policy;
      }
      if ("model" in patch) {
        if (patch.model !== undefined && typeof patch.model !== "string") throw new Error(mt("main.error.badModel"));
        clean.model = patch.model?.slice(0, 200);
      }
      if ("effort" in patch) {
        if (patch.effort !== undefined && !["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"].includes(patch.effort)) throw new Error(mt("main.error.badArgs"));
        clean.effort = patch.effort;
      }
      const snap = sessions.configure(tabId, clean);
      if (clean.cwd || clean.provider || clean.policy) void sessions.warm(tabId);
      return snap;
    },
  );
  ipcMain.handle(IPC.chatSnapshot, (_e, tabId: string) =>
    sessions.snapshot(tabId),
  );
  ipcMain.handle(IPC.chatEvents, (_e, tabId: string) => sessions.events(tabId));
  ipcMain.handle(IPC.chatComposerPrediction, async (_e, tabId: unknown, turnId: unknown) => {
    if (typeof tabId !== "string" || typeof turnId !== "string") return null;
    const eligibleSession = () => {
      if (!composerPredictionsEnabled || workspaces.state().model.activeTabId !== tabId || !workspaces.tab(tabId)?.open) return null;
      const s = sessions.snapshot(tabId);
      return s.provider === "codex" && s.controller === "app" && s.status === "idle" && !s.pendingPrompts.length ? s.sessionId : null;
    };
    const sessionId = eligibleSession();
    if (!sessionId) return null;
    return codexPredictions.request(tabId, turnId, sessionId, async (context, signal) => {
      const runtime = await isolatedCodexPredictionRuntime(tabId, sessionId);
      if (!runtime || signal.aborted || eligibleSession() !== sessionId) return null;
      const text = await generateCodexPrediction(runtime, app.getPath("temp"), context, signal);
      return eligibleSession() === sessionId ? text : null;
    });
  });
  ipcMain.handle(IPC.chatCancelComposerPrediction, (_e, tabId: unknown, turnId: unknown) => {
    if (typeof tabId === "string" && typeof turnId === "string") codexPredictions.cancel(tabId, turnId);
  });
  ipcMain.handle(IPC.chatHistoryPreview, (_e, tabId: unknown) => {
    if (typeof tabId !== "string" || !workspaces.tab(tabId)?.open) return null;
    const started = performance.now();
    const blocks = store.historyPreview(tabId);
    observePerf("history-preview", performance.now() - started, { tabId, count: blocks?.length });
    return blocks ? { blocks, sequence: chatSequences.get(tabId) ?? 0 } : null;
  });
  ipcMain.handle(IPC.chatHistory, async (_e, tabId: string, before?: string, includeCompacted?: boolean) => {
    if (typeof tabId !== "string" || (before !== undefined && typeof before !== "string")) throw new Error(mt("main.error.badArgs"));
    let sequence = chatSequences.get(tabId) ?? 0;
    const started = performance.now();
    try {
      const page = await sessions.history(tabId, before, includeCompacted === true, () => { sequence = chatSequences.get(tabId) ?? 0; });
      return { ...page, sequence };
    } finally { observePerf("history-read", performance.now() - started, { tabId }); }
  });
  ipcMain.handle(IPC.chatClear, async (_e, tabId: string) => { await feedbackRunner?.stop(tabId); return sessions.clear(tabId); });
  ipcMain.handle(IPC.chatSubagentHistory, async (_e, tabId: unknown, agentId: unknown, before: unknown, after: import('@shared/subagent-history').SubagentHistoryCursor | undefined) => {
    if (typeof tabId !== 'string' || typeof agentId !== 'string' || before !== undefined && (!Number.isSafeInteger(before) || Number(before) < 0)) throw new Error(mt('main.error.badArgs'));
    if (after !== undefined && (!after || typeof after !== 'object' || before !== undefined || !Number.isSafeInteger(after.offset) || after.offset < 0 || !Number.isSafeInteger(after.size) || after.size < after.offset || !Number.isFinite(after.mtimeMs) || typeof after.identity !== 'string' || after.identity.length > 256 || after.discardPartial !== undefined && typeof after.discardPartial !== 'boolean')) throw new Error(mt('main.error.badArgs'));
    const tab = workspaces.state().model.tabs.find(tab => tab.id === tabId);
    const row = workspaces.agents.snapshot()[tabId]?.find(row => row.id === agentId);
    if (!tab || !row) throw new Error(mt('main.error.badArgs'));
    return readSubagentHistory({ row, parentSessionId: tab.sessionId, before: before as number | undefined, after, roots: {
      codex: join(process.env.CODEX_HOME?.trim() || join(app.getPath('home'), '.codex'), 'sessions'),
      claude: join(process.env.CLAUDE_CONFIG_DIR?.trim() || join(app.getPath('home'), '.claude'), 'projects'),
    } });
  });
  ipcMain.handle(IPC.chatCodexControl, async (event, tabId: unknown, command: unknown, arg: unknown) => {
    if (typeof tabId !== "string" || !workspaces.state().model.tabs.some((tab) => tab.id === tabId) || typeof command !== "string" || !(CODEX_CONTROL_COMMANDS as readonly string[]).includes(command) || typeof arg !== "string" || arg.length > 20_000) throw new Error(mt("main.error.badArgs"));
    const readOnly = ["status", "usage", "ps", "mcp", "hooks", "plugins", "debug-config"].includes(command) || (command === "goal" && (!arg.trim() || arg.trim() === "status")) || (command === "memories" && !arg.trim());
    if (!readOnly) {
      await feedbackRunner?.stop(tabId);
      const cwd = sessions.snapshot(tabId).cwd;
      if (cwd) await feedbackRunner?.stopForCwd(cwd);
    }
    if (command === "cd") {
      const snapshot = sessions.snapshot(tabId);
      if (snapshot.provider !== "codex" || snapshot.controller !== "app" || sessions.isBusy(tabId)) throw new Error(mt("session.msg.codexControl.busy"));
      const rawPath = arg.replace(/^(["'])([\s\S]*)\1$/, "$2");
      const target = rawPath ? resolve(snapshot.cwd || homedir(), rawPath === "~" ? homedir() : rawPath.replace(/^~[\\/]/, `${homedir()}/`)) : homedir();
      if (!existsSync(target) || !statSync(target).isDirectory()) throw new Error(mt("session.error.noCwdAt", { cwd: target }));
      const selected = isApprovedDir(target) ? target : await pickDirectory(event.sender, target);
      if (selected) sessions.configure(tabId, { cwd: selected });
      return {};
    }
    return sessions.codexControl(tabId, command as CodexControlCommand, arg);
  });
  // 압축은 되도록 provider 에게 맡긴다 — 모델이 무엇을 남길지 정하고 세션도 끊기지 않는다.
  ipcMain.handle(
    IPC.chatCompact,
    async (_e, tabId: string, focus?: string): Promise<CompactResult> => {
      if (typeof tabId !== "string") return { ok: false, error: mt("main.error.tabIdMissing") };
      if (sessions.snapshot(tabId).provider === "codex") {
        await sessions.codexControl(tabId, "compact", typeof focus === "string" ? focus : "");
        return { ok: true, native: true };
      }
      if (sessions.canCompactNatively(tabId)) {
        const f = typeof focus === "string" ? focus.trim() : "";
        const r = await handleChatSend(tabId, { text: f ? `/compact ${f}` : "/compact" });
        return r.ok ? { ok: true, native: true } : { ok: false, error: r.error };
      }
      return { ok: true, native: false, config: sessions.compactFallback(tabId) };
    },
  );
  ipcMain.handle(IPC.chatHandoffPreview, (_e, tabId: string) =>
    sessions.handoffPreview(tabId),
  );
  ipcMain.handle(
    IPC.chatSwitchProvider,
    async (_e, tabId: string, opts: SwitchProviderDto) => {
      // Claude 와 Codex 는 세션을 이어받을 수 없어 텍스트로 넘길 수밖에 없다. 그 텍스트는
      // 우리가 기록을 잘라 만드는 것보다 떠나는 쪽이 직접 쓴 것이 낫다 — 무엇이 중요한지 아는 쪽이니까.
      const summary =
        opts.preserveContext && opts.askSummary
          ? await askHandoffBrief(tabId)
          : undefined;
      return sessions.switchProvider(tabId, { ...opts, summary });
    },
  );
  ipcMain.handle(IPC.mobileStatus, () => mobileStatus());
  ipcMain.handle(IPC.mobileNewCode, () => {
    mobilePairing.newCode();
    const st = mobileStatus();
    sendAll(IPC.mobileChanged, st);
    return st;
  });
  ipcMain.handle(IPC.mobileRevoke, (_e, id: unknown) => {
    if (typeof id === "string" && mobilePairing.revoke(id)) mobileStream.closeDevice(id);
    const st = mobileStatus();
    sendAll(IPC.mobileChanged, st);
    return st;
  });
  ipcMain.handle(IPC.chatCodexMentions, async (_e, tabId: unknown, full: unknown) => {
    const none = { list: [], complete: true };
    if (typeof tabId !== "string") return none;
    const snap = sessions.snapshot(tabId);
    if (snap.provider !== "codex" || !snap.cwd) return none;
    try {
      return await listCodexMentions(await codexRuntime(tabId), snap.cwd, (l) => console.log(l), full === true);
    } catch (e) {
      console.warn("[codex] $ 목록을 받지 못했습니다:", e);
      return none;
    }
  });
  ipcMain.handle(IPC.chatCommands, async (_e, tabId: string) => {
    const snap = sessions.snapshot(tabId);
    if (snap.provider !== "claude" || !snap.cwd) return [];
    return slashCommands.get(snap.cwd, () => claudeRuntime());
  });

  ipcMain.handle(IPC.mcpStatus, async (_e, cwd: string) => {
    if (typeof cwd !== "string" || !isKnownCwd(cwd)) throw new Error(unknownCwd());
    return fetchMcpStatus(await claudeRuntime(), cwd, (line) => console.log(`[mcp] ${line}`));
  });
  ipcMain.handle(IPC.chatSearch, async (_e, query: string): Promise<SearchResultDto[]> => {
    if (typeof query !== "string" || !query.trim()) return [];
    const started = performance.now();
    store.flush();
    const tabs = workspaces.state().model.tabs.slice().sort((a, b) => b.updatedAt - a.updatedAt);
    const results = await chatSearch.search(tabs.map(({ id }) => ({ tabId: id, file: store.threadPath(id) })), query);
    const model = workspaces.state().model;
    const out = results.flatMap(({ tabId, hits }) => {
      const tab = workspaces.tab(tabId);
      if (!tab) return [];
      return [{ tabId, hits, title: tabTitleOf(tabId), provider: tab.provider, open: tab.open, updatedAt: tab.updatedAt,
        workspaceName: model.workspaces.find((w) => w.id === tab.workspaceId)?.name ?? "" }];
    });
    observePerf("history-search", performance.now() - started, { count: out.length });
    return out;
  });
  ipcMain.handle(IPC.chatExport, async (e, tabId: string) => {
    const model = workspaces.state().model;
    const tab = model.tabs.find((t) => t.id === tabId);
    if (!tab) return null;
    const title = tabTitleOf(tabId);
    const win = BrowserWindow.fromWebContents(e.sender);
    const opts: Electron.SaveDialogOptions = {
      defaultPath: join(app.getPath("downloads"), exportFileName(title, Date.now())),
      filters: [{ name: "Markdown", extensions: ["md"] }],
    };
    const r = win
      ? await dialog.showSaveDialog(win, opts)
      : await dialog.showSaveDialog(opts);
    if (r.canceled || !r.filePath) return null;
    const started = performance.now();
    const md = eventsToMarkdown(mt, store.iterateEvents(tabId), {
      title,
      workspace: model.workspaces.find((w) => w.id === tab.workspaceId)?.name ?? null,
      provider: PROVIDER_LABEL[tab.provider],
      cwd: workspaces.resolveConfig(tabId)?.cwd ?? null,
      exportedAt: Date.now(),
      locale: intlLocale(mainI18n().language as Locale),
    });
    try {
      writeFileSync(r.filePath, md, "utf8");
    } catch (e) {
      throw new Error(mt("main.export.failed", { detail: e instanceof Error ? e.message : String(e) }));
    }
    observePerf("history-export", performance.now() - started, { tabId });
    return r.filePath;
  });

  ipcMain.handle(IPC.lspStatus, () => lsp.status());
  ipcMain.handle(IPC.lspSetPath, (_e, serverId: unknown, path: string | null) =>
    isLspServerId(serverId) ? lsp.setOverride(serverId, typeof path === "string" ? path : null) : { ok: false, error: mt("main.error.unknownLsp") },
  );
  ipcMain.handle(IPC.lspStart, (_e, cwd: string, serverId: unknown) => {
    if (!isLspServerId(serverId)) return { ok: false, error: mt("main.error.unknownLsp") };
    return typeof cwd === "string" && isKnownCwd(cwd) ? lsp.start(cwd, serverId) : { ok: false, error: mt("main.error.unknownCwdShort") };
  });
  ipcMain.on(IPC.lspSend, (_e, id: string, message: string) => {
    if (typeof id === "string" && typeof message === "string") lsp.send(id, message);
  });

  ipcMain.handle(IPC.snippetsList, () => snippets.list());
  ipcMain.handle(
    IPC.snippetsSave,
    (_e, input: { id?: string; name: string; text: string; workspaceId: string | null }) =>
      snippets.save(input),
  );
  ipcMain.handle(IPC.snippetsRemove, (_e, id: string) => snippets.remove(id));

  // 읽기 전용이라도 git 은 그 디렉토리의 저장소 설정(core.fsmonitor 등)을 실행할 수 있어 알려진 cwd 에서만 돈다.
  ipcMain.handle(IPC.gitInfo, async (_e, cwd: string) =>
    typeof cwd === "string" && isKnownCwd(cwd) ? gitInfo(cwd, await cliDiscovery().buildEnv()) : null,
  );
  ipcMain.handle(IPC.gitChanges, async (_e, cwd: string) =>
    typeof cwd === "string" && isKnownCwd(cwd) ? gitChanges(cwd, await cliDiscovery().buildEnv()) : [],
  );
  ipcMain.handle(
    IPC.gitCommit,
    async (_e, cwd: string, paths: string[], message: string) => {
      if (typeof cwd !== "string" || !Array.isArray(paths) || typeof message !== "string") return { ok: false, error: mt("main.error.badArgs") };
      if (!isKnownCwd(cwd)) return { ok: false, error: unknownCwd() };
      return gitCommit(cwd, await cliDiscovery().buildEnv(), paths, message);
    },
  );
  ipcMain.handle(IPC.gitRevert, async (_e, cwd: string, path: string) => {
    if (typeof cwd !== "string" || typeof path !== "string") return { ok: false, error: mt("main.error.badArgs") };
    if (!isKnownCwd(cwd)) return { ok: false, error: unknownCwd() };
    return gitRevert(cwd, await cliDiscovery().buildEnv(), path);
  });
  ipcMain.handle(IPC.gitDraftMessage, async (_e, cwd: string, paths: string[]) => {
    if (typeof cwd !== "string" || !Array.isArray(paths)) return { ok: false, error: mt("main.error.badArgs") };
    if (!isKnownCwd(cwd)) return { ok: false, error: unknownCwd() };
    try {
      return await draftCommitMessage(await claudeRuntime(), cwd, paths);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(
    IPC.fileWrite,
    async (
      _e,
      cwd: string,
      path: string,
      content: string,
      opts: { expectedMtimeMs: number | null; expectedSize?: number | null; force?: boolean },
    ) => {
      if (typeof cwd !== "string" || typeof path !== "string" || typeof content !== "string" || !opts || typeof opts !== "object")
        return { ok: false, error: mt("main.error.badArgs") };
      if (!isKnownCwd(cwd)) return { ok: false, error: unknownCwd() };
      return writeFileView(cwd, path, content, opts, await cliDiscovery().buildEnv());
    },
  );
  ipcMain.handle(IPC.fileCreate, async (_e, cwd: string, path: string, kind: "file" | "dir") => {
    if (typeof cwd !== "string" || typeof path !== "string" || (kind !== "file" && kind !== "dir"))
      return { ok: false, error: mt("main.error.badArgs") };
    if (!isKnownCwd(cwd)) return { ok: false, error: unknownCwd() };
    return createPath(cwd, path, kind, await cliDiscovery().buildEnv());
  });
  ipcMain.handle(IPC.fileRename, async (_e, cwd: string, from: string, to: string) => {
    if (typeof cwd !== "string" || typeof from !== "string" || typeof to !== "string")
      return { ok: false, error: mt("main.error.badArgs") };
    if (!isKnownCwd(cwd)) return { ok: false, error: unknownCwd() };
    return renamePath(cwd, from, to, await cliDiscovery().buildEnv());
  });
  ipcMain.handle(IPC.fileDelete, async (_e, cwd: string, path: string) => {
    if (typeof cwd !== "string" || typeof path !== "string") return { ok: false, error: mt("main.error.badArgs") };
    if (!isKnownCwd(cwd)) return { ok: false, error: unknownCwd() };
    const r = await resolveDeletable(cwd, path, await cliDiscovery().buildEnv());
    if (!r.ok) return r;
    try {
      await shell.trashItem(r.path); // 휴지통 — 되돌릴 수 있다
      return r;
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.fileRead, async (_e, cwd: string, path: string, mode?: "editor") => {
    if (typeof cwd !== "string" || typeof path !== "string") throw new Error(mt("main.error.badArgs"));
    if (!isKnownCwd(cwd)) throw new Error(unknownCwd());
    return readFileView(cwd, path, await cliDiscovery().buildEnv(), mode);
  });
  ipcMain.handle(IPC.videoPreview, (event, cwd: string, path: string) => {
    if (!isMainFrame(event) || typeof cwd !== "string" || typeof path !== "string" || !isKnownCwd(cwd)) return null;
    return videoPreviews.create(resolve(cwd, path));
  });
  ipcMain.on(IPC.releaseVideoPreview, (event, url: unknown) => {
    if (isMainFrame(event) && typeof url === "string") videoPreviews.release(url);
  });
  ipcMain.handle(IPC.htmlPreview, async (event, cwd: string, path: string, text: string | null) => {
    if (!isMainFrame(event) || typeof cwd !== "string" || typeof path !== "string" || (text !== null && typeof text !== "string"))
      throw new Error(mt("main.error.badArgs"));
    if (!isKnownCwd(cwd)) throw new Error(unknownCwd());
    const generation = htmlPreviews.generation;
    const [root, file] = await Promise.all([
      repoRoot(cwd, await cliDiscovery().buildEnv()),
      realish(resolve(cwd, path)),
    ]);
    const body = text ?? await readHtmlPreview(file);
    // 창이 닫히거나 새로고침된 뒤에는 정리할 렌더러가 없으므로 URL을 만들지 않는다.
    if (body === null || !event.senderFrame || generation !== htmlPreviews.generation) throw new Error(mt("main.error.previewArtifactUnavailable"));
    if (!htmlPreviewSession) {
      const partition = session.fromPartition(HTML_PREVIEW_PARTITION);
      htmlPreviews.install(partition);
      htmlPreviewSession = partition;
    }
    return htmlPreviews.create(root, file, body);
  });
  ipcMain.on(IPC.releaseHtmlPreview, (_e, url: unknown) => {
    if (typeof url === "string") htmlPreviews.release(url);
  });
  ipcMain.handle(IPC.fileList, (_e, dir: string) => {
    if (typeof dir !== "string" || !isInsideKnownCwd(dir)) return [];
    return listDirectory(dir);
  });
  ipcMain.handle(IPC.fileRemoteImage, (_e, url: unknown) =>
    typeof url === "string" ? fetchDocImage(url) : null,
  );
  ipcMain.handle(IPC.fileLocate, async (_e, cwd: string, ref: string, inside: unknown) => {
    if (typeof cwd !== "string" || typeof ref !== "string" || ref.length > 1024) return [];
    if (!isKnownCwd(cwd)) return [];
    return locateFiles(cwd, ref, await cliDiscovery().buildEnv(), { inside: inside === true });
  });

  ipcMain.handle(IPC.pickDirectory, (e) => pickDirectory(e.sender));
  ipcMain.handle(IPC.controlInstallCli, () => installCliShim(true));
  ipcMain.handle(IPC.controlInstallSkill, (_e, agent?: unknown) => installSkillStub(agent === "claude" || agent === "codex" || agent === "agy" ? agent : undefined));
  ipcMain.handle(IPC.controlInstallStatus, () => installStatus());
  ipcMain.handle(IPC.previewUrl, async (_e, cwd: string, path: string, artifact?: boolean) => {
    if (typeof cwd !== "string" || typeof path !== "string") return { ok: false, error: mt("main.error.badArgs") };
    if (!isKnownCwd(cwd)) return { ok: false, error: unknownCwd() };
    const env = await cliDiscovery().buildEnv();
    const root = await repoRoot(cwd, env);
    const file = isAbsolute(path) ? path : resolve(cwd, path);
    // process.env is case-insensitive on Windows, unlike the CLI environment copy.
    const configuredCodexHome = (env.CODEX_HOME ?? (isWin ? process.env.CODEX_HOME : undefined))?.trim();
    const codexHome = configuredCodexHome ? resolve(cwd, configuredCodexHome) : join(app.getPath("home"), ".codex");
    const url = artifact === true
      ? await previewServer.urlForArtifact(root, file, codexHome)
      : await previewServer.urlFor(root, file);
    return url ? { ok: true, url } : { ok: false,
      error: mt(artifact === true ? "main.error.previewArtifactUnavailable" : "main.error.previewRepoOnly") };
  });
  ipcMain.handle(IPC.backgroundJobs, () => allBackgroundJobs());

  // 예약. CLI 와 같은 구현을 쓴다 — 화면과 CLI 가 어긋나지 않게.
  ipcMain.handle(IPC.schedulesList, () => scheduleSnapshot());
  ipcMain.handle(IPC.schedulesSave, (_e, input: Record<string, unknown>) => {
    schedulesApi().save(input as never);
    return scheduleSnapshot();
  });
  ipcMain.handle(IPC.schedulesRemove, (_e, id: string) => {
    schedulesApi().remove(id);
    return scheduleSnapshot();
  });
  ipcMain.handle(IPC.schedulesRunNow, async (_e, id: string) => {
    await schedulesApi().runNow(id);
    return scheduleSnapshot();
  });
  ipcMain.on(IPC.browserRegister, (_e, tabId: unknown, webContentsId: unknown, url: unknown) => {
    if (typeof tabId !== "string") return;
    if (typeof webContentsId === "number" && Number.isInteger(webContentsId))
      browserViews.set(tabId, { id: webContentsId, url: typeof url === "string" ? url : "" });
    else browserViews.delete(tabId);
  });
  ipcMain.handle(IPC.browserFavicon, (_e, url: unknown) =>
    typeof url === "string" ? fetchFavicon(url) : null,
  );
  ipcMain.handle(IPC.browserNetFailures, (_e, webContentsId: unknown, clear: unknown) => {
    if (typeof webContentsId !== "number" || !Number.isInteger(webContentsId)) return [];
    const out = browserNetFailures(webContentsId);
    if (clear === true) clearBrowserNetFailures(webContentsId);
    return out;
  });
  // 다른 브라우저 로그인 가져오기. 렌더러는 main 이 찾은 프로필 id 로만 고른다(경로를 받지 않는다).
  ipcMain.handle(IPC.browserImportSources, () =>
    importSupported() ? { supported: true, sources: listSources().map((s) => ({ id: s.id, label: s.label })) } : { supported: false, sources: [] },
  );
  ipcMain.handle(IPC.browserImportSites, (_e, id: unknown) => {
    const src = importSupported() && typeof id === "string" ? listSources().find((s) => s.id === id) : undefined;
    if (!src) return [];
    try {
      return listSites(src.cookies);
    } catch {
      return [];
    }
  });
  ipcMain.handle(IPC.browserImport, async (_e, id: unknown, hosts: unknown) => {
    const src = importSupported() && typeof id === "string" ? listSources().find((s) => s.id === id) : undefined;
    const list = Array.isArray(hosts) ? hosts.filter((h): h is string => typeof h === "string" && /^[a-z0-9.-]{1,253}$/i.test(h)).slice(0, 200) : [];
    if (!src || list.length === 0) return { ok: false, error: mt("main.error.importNothing") };
    try {
      return { ok: true, ...(await importCookies(src, list, session.fromPartition(BROWSER_PARTITION))) };
    } catch (e) {
      // security 명령이 실패하면(사람이 키체인 접근을 거절) 그 사실을 알아듣게 알려 준다.
      const denied = /security|keychain|SecKeychain|status 51|exit code 1/i.test(String((e as Error)?.message ?? e));
      return { ok: false, error: denied ? mt("main.error.importKeychain") : mt("main.error.importFailed", { error: String((e as Error)?.message ?? e).slice(0, 200) }) };
    }
  });
  ipcMain.handle(IPC.browserAgentPause, (_e, tabId: unknown, paused: unknown) => {
    if (typeof tabId !== "string") return false;
    const was = pausedBrowserAgents.has(tabId);
    if (paused === true) pausedBrowserAgents.add(tabId);
    else if (paused === false) pausedBrowserAgents.delete(tabId);
    const now = pausedBrowserAgents.has(tabId);
    // 같은 채팅의 다른 브라우저 탭(숨어 있어도 마운트돼 있다)도 같은 상태를 보이게 알린다.
    if (was !== now) sendAll(IPC.browserAgent, { tabId, id: 0, op: "", detail: "", phase: "pause", paused: now, at: Date.now() });
    return now;
  });
  ipcMain.handle(IPC.browserProbe, (_e, url: unknown) => (typeof url === "string" ? probeUrl(url) : false));
  ipcMain.handle(IPC.browserCancelDownload, (_e, id: unknown) => (typeof id === "string" ? cancelDownload(id) : false));
  ipcMain.handle(IPC.browserShowDownload, (_e, id: unknown, how: unknown) =>
    typeof id === "string" && (how === "open" || how === "reveal") ? showDownload(id, how) : false,
  );
  ipcMain.handle(IPC.openExternal, async (_e, url: unknown) => {
    if (typeof url !== "string" || !isExternalUrl(url)) return false;
    await shell.openExternal(url);
    return true;
  });

  ipcMain.handle(
    IPC.termOpen,
    async (_e, tabId: string, cwd: string, cols: number, rows: number) =>
      terminals.open(tabId, cwd, await sdkEnv(), cols, rows),
  );
  ipcMain.on(IPC.termWrite, (_e, termId: string, data: string) => {
    terminals.write(termId, data);
    // 하이브리드 CLI 에 친 키는 권한 대기 힌트 판단에도 쓴다.
    if (termId.endsWith(":cli"))
      sessions.terminalInput(termId.slice(0, -4), data);
  });
  ipcMain.on(IPC.termResize, (_e, tabId: string, cols: number, rows: number) =>
    terminals.resize(tabId, cols, rows),
  );
  ipcMain.handle(IPC.termClose, (_e, tabId: string) => terminals.close(tabId));
  ipcMain.on(IPC.termClear, (_e, tabId: string) => terminals.clearBacklog(tabId));
  ipcMain.on(IPC.termFocus, (e, focused: unknown) => {
    if (focused === true) terminalFocused.add(e.sender.id);
    else terminalFocused.delete(e.sender.id);
  });
  ipcMain.handle(IPC.termList, (_e, tabId: string) =>
    terminals.list(`${tabId}:`),
  );

  ipcMain.handle(IPC.wsState, () => workspaces.state());
  ipcMain.handle(IPC.wsAdd, async (e, path?: string) => {
    // 렌더러가 경로를 직접 주면 승인된 루트 안일 때만, 아니면 선택 창을 연다
    const dir = typeof path === "string" && path && isApprovedDir(path) ? path : await pickDirectory(e.sender);
    if (!dir) return null;
    await cliDefaultsReady;
    return workspaces.addWorkspace(dir);
  });
  ipcMain.handle(IPC.wsCreate, async (_e, name: string) => {
    await cliDefaultsReady;
    return workspaces.createWorkspace(name.trim() || mt("main.workspace.defaultName"));
  });
  ipcMain.handle(
    IPC.wsUpdate,
    (_e, id: string, patch: { name?: string; path?: string; verifyCommands?: string[] }) => {
      if (typeof id !== "string" || !patch || typeof patch !== "object") return;
      const clean: { name?: string; path?: string; verifyCommands?: string[] } = {};
      if (typeof patch.name === "string") clean.name = patch.name.slice(0, 200);
      if (Array.isArray(patch.verifyCommands)) clean.verifyCommands = parseVerifyCommands(patch.verifyCommands.filter((c): c is string => typeof c === "string").join("\n"));
      if (patch.path !== undefined) {
        if (patch.path === "") clean.path = "";
        else if (typeof patch.path === "string" && isApprovedDir(patch.path)) clean.path = patch.path;
        else throw new Error(unapprovedDir());
      }
      workspaces.updateWorkspace(id, clean);
    },
  );
  ipcMain.handle(IPC.wsRemove, (_e, id: string) => {
    workspaces.removeWorkspace(id);
    snippets.removeWorkspace(id);
  });
  ipcMain.handle(IPC.tabCreate, async (_e, workspaceId?: string) => {
    await cliDefaultsReady;
    return workspaces.createTab(workspaceId);
  });
  ipcMain.handle(IPC.tabClose, async (_e, tabId: string) => {
    await feedbackRunner?.stop(tabId);
    terminals.closePrefix(`${tabId}:`);
    return workspaces.closeTab(tabId);
  });
  ipcMain.handle(IPC.tabReopen, (_e, tabId: string) =>
    workspaces.reopenTab(tabId),
  );
  // ===== 격리 세션 (git worktree) =====
  const createWorktreeTab = async (workspaceId: string, fromTabId: string | null) => {
    await cliDefaultsReady;
    const model = workspaces.state().model;
    const ws = model.workspaces.find((w) => w.id === workspaceId);
    if (!ws) return { ok: false, error: mt("main.error.noWorkspace") };
    const from = fromTabId ? model.tabs.find((t) => t.id === fromTabId) : null;
    const repo = (from ? workspaces.resolveConfig(from.id)?.cwd : null) ?? ws.path ?? null;
    if (!repo)
      return { ok: false, error: mt("main.error.repoPathMissing") };
    const env = await cliDiscovery().buildEnv();
    const r = await worktreeCreate(repo, env, {
      rootDir: worktreeRootDir(),
      // 제목이 아직 없는 새 탭에서 만들면 "새 세션" 대신 워크스페이스 이름을 쓴다.
      slug: worktreeSlug(from?.title ? tabTitleOf(from.id) : ws.name),
    });
    if (!r.ok) return r;
    const tabId = workspaces.createTab(workspaceId, { cwd: r.worktree.path, worktree: r.worktree });
    if (!tabId) return { ok: false, error: mt("main.error.tabMakeFailed") };
    return { ok: true, tabId };
  };
  const creatingWorktreeTabs = new Map<string, ReturnType<typeof createWorktreeTab>>();
  ipcMain.handle(IPC.wtCreate, (_e, workspaceId: string, fromTabId: string | null) => {
    const pending = creatingWorktreeTabs.get(workspaceId);
    if (pending) return pending;
    const request = createWorktreeTab(workspaceId, fromTabId).finally(() => creatingWorktreeTabs.delete(workspaceId));
    creatingWorktreeTabs.set(workspaceId, request);
    return request;
  });
  ipcMain.handle(IPC.wtStatus, async (_e, tabId: string) => {
    const wt = workspaces.tab(tabId)?.worktree;
    return wt ? worktreeStatus(await cliDiscovery().buildEnv(), wt) : null;
  });
  ipcMain.handle(IPC.wtMerge, async (_e, tabId: string) => {
    const wt = workspaces.tab(tabId)?.worktree;
    if (!wt) return { ok: false, error: mt("repo.worktree.notIsolated") };
    return worktreeMerge(await cliDiscovery().buildEnv(), wt);
  });
  // 설정의 worktree 정리 목록. 지금 위치와 예전(앱 데이터 폴더 안) 위치를 함께 본다.
  const managedWorktrees = async (): Promise<ManagedWorktreeDto[]> => {
    const env = await cliDiscovery().buildEnv();
    const list = await listManagedWorktrees(env, [worktreeRootDir(), join(app.getPath("userData"), "worktrees")]);
    const model = workspaces.state().model;
    return list.map((w) => {
      const users = tabsUsingPath(model, w.path);
      const t = users[0];
      return { ...w, tab: t ? { id: t.id, title: tabTitle(t, mt("shared.untitledTab")), open: t.open !== false } : null, openTabs: users.filter((x) => x.open !== false).length };
    });
  };
  ipcMain.handle(IPC.wtListManaged, () => managedWorktrees());
  ipcMain.handle(IPC.wtRemoveManaged, async (_e, path: string) => {
    if (typeof path !== "string") throw new Error(mt("main.error.badArgs"));
    // 렌더러가 준 경로를 그대로 지우지 않는다 — 지금 목록에 있는 것만
    const w = (await managedWorktrees()).find((x) => x.path === path);
    if (!w) return { ok: false, error: mt("repo.worktree.notManaged") };
    if (w.openTabs > 0)
      return { ok: false, error: mt(w.openTabs > 1 ? "repo.worktree.inUseMany" : "repo.worktree.inUse", { count: w.openTabs, title: w.tab?.title ?? "" }) };
    return worktreeRemove(await cliDiscovery().buildEnv(), { repo: w.repo, path: w.path, branch: w.branch, base: "" }, { force: true });
  });
  ipcMain.handle(IPC.wtRemove, async (_e, tabId: string, opts: { force?: boolean }) => {
    const wt = workspaces.tab(tabId)?.worktree;
    if (!wt) return { ok: false, error: mt("repo.worktree.notIsolated") };
    // 세션이 그 경로에서 돌고 있으면 먼저 멈춘다 (경로가 사라진다).
    if (sessions.isBusy(tabId)) return { ok: false, error: mt("repo.worktree.busy") };
    const r = await worktreeRemove(await cliDiscovery().buildEnv(), wt, opts);
    if (!r.ok) return r;
    // 탭은 원본 저장소로 돌아가고 provider 세션은 새로 시작한다 (경로가 바뀌므로).
    workspaces.clearWorktree(tabId);
    sessions.configure(tabId, { cwd: wt.repo });
    return r;
  });

  ipcMain.handle(IPC.tabDelete, async (_e, tabId: string) => {
    if (typeof tabId !== "string") return { ok: false, error: mt("main.error.badTabId") };
    await feedbackRunner?.stop(tabId);
    // 격리 세션 탭: 먼저 턴과 터미널을 멈춘 뒤 worktree 를 정리한다(실행 중인 CLI 발밑에서 디렉토리가 사라지지 않게).
    // 커밋되지 않은 변경이 있으면 worktree 와 탭을 그대로 두고 알린다(데이터 보호).
    const wt = workspaces.tab(tabId)?.worktree;
    if (wt) {
      sessions.abort(tabId);
      terminals.closePrefix(`${tabId}:`);
      const r = await worktreeRemove(await cliDiscovery().buildEnv(), wt);
      if (!r.ok)
        return {
          ok: false,
          error: mt("repo.worktree.tabKept", { error: r.error }),
        };
    }
    terminals.closePrefix(`${tabId}:`);
    workspaces.deleteTab(tabId);
    feedbackRunner?.forget(tabId);
    harness?.detach(tabId);
    feedbackStore.remove(tabId);
    return { ok: true };
  });
  ipcMain.on(IPC.tabSetVisible, (_e, tabIds: unknown) => {
    if (Array.isArray(tabIds)) workspaces.setVisibleTabs(tabIds.filter((x): x is string => typeof x === "string"));
  });
  ipcMain.handle(IPC.tabActivate, (_e, tabId: string) => {
    const r = workspaces.activateTab(tabId);
    if (typeof tabId === "string") void sessions.warm(tabId); // 보고 있는 탭은 첫 메시지 전에 프로세스를 띄워 둔다
    return r;
  });
  ipcMain.handle(IPC.tabRename, (_e, tabId: string, title: string) =>
    workspaces.renameTab(tabId, title),
  );
  ipcMain.handle(IPC.tabReorder, (_e, ids: string[]) =>
    workspaces.reorderTabs(ids),
  );
  ipcMain.handle(IPC.workspaceReorder, (_e, ids: string[]) =>
    workspaces.reorderWorkspaces(ids),
  );

  ipcMain.handle(IPC.usageQuery, (_e, filter: UsageFilter) =>
    querySummary(filter),
  );
  ipcMain.handle(IPC.usageStatus, () => usageStatus());
  ipcMain.handle(IPC.usageRefreshLimits, async () => {
    const [claude] = await Promise.all([
      (async () => {
        try {
          const runtime = await claudeRuntime();
          const text = await fetchUsageText(runtime, app.getPath("home"), (l) =>
            console.log(`[usage-probe] ${l}`),
          );
          const parsed = parseUsageText(text, Date.now());
          const lines = text.split("\n").filter((l) => l.startsWith("Current"));
          console.log(
            `[usage] /usage: ${lines.join(" | ") || text.slice(0, 200).replace(/\n/g, " ")}`,
          );
          if (!parsed)
            console.warn("[usage] /usage 출력을 해석하지 못했습니다.");
          return parsed;
        } catch (e) {
          console.warn("[usage] Claude 한도 새로고침 실패:", e);
          return null;
        }
      })(),
      // Codex 는 기록 파일 값이 대화해야 갱신되므로 app-server 에 바로 묻는다. CLI 가 없으면 건너뛴다.
      (async () => {
        try {
          const runtime = await codexRuntime();
          const request = ++codexRateLimitRequest;
          const requestedAt = Date.now();
          const revision = { ...codexLiveWindowRevision };
          const limit = codexRateLimitFromAppServer(
            await readCodexRateLimits(runtime, app.getPath("home"), (l) => console.log(l)),
            requestedAt,
          );
          if (!limit) console.warn("[usage] Codex 한도 응답을 해석하지 못했습니다.");
          else if (request === codexRateLimitRequest) {
            // Keep windows changed by live updates while the full refresh was in flight.
            const saved = store.loadRateLimits().codex;
            const keepSession = revision.session !== codexLiveWindowRevision.session;
            const keepWeekly = revision.weekly !== codexLiveWindowRevision.weekly;
            store.saveRateLimit("codex", saved && (keepSession || keepWeekly) ? {
              ...limit,
              session: keepSession ? saved.session : limit.session,
              weekly: keepWeekly ? saved.weekly : limit.weekly,
              observedAt: Math.max(requestedAt, saved.observedAt),
            } : limit);
          }
        } catch (e) {
          console.warn("[usage] Codex 한도 새로고침 실패:", e);
        }
      })(),
      refreshAgyQuota(true),
      usage.scan(),
    ]);
    if (claude) {
      // /usage 텍스트에 초기화 시각이 없으면 이전 관측값의 시각을 유지한다.
      const prev = store.loadRateLimits().claude ?? null;
      const keep = (
        w: RateLimitWindowDto | null,
        old: RateLimitWindowDto | null | undefined,
      ) =>
        w && w.resetsAt === 0 && old?.resetsAt
          ? { ...w, resetsAt: old.resetsAt }
          : w;
      store.saveRateLimit("claude", {
        ...claude,
        session: keep(claude.session, prev?.session),
        weekly: keep(claude.weekly, prev?.weekly),
        modelWeekly: claude.modelWeekly
          ? {
              ...claude.modelWeekly,
              ...keep(claude.modelWeekly, prev?.modelWeekly),
            }
          : null,
        // /usage 출력에는 추가 사용량이 없다 — 이벤트로 알던 값을 지운 채 저장하지 않는다
        ...((claude.overage ?? prev?.overage) ? { overage: claude.overage ?? prev?.overage } : {}),
      });
    }
    sendAll(IPC.usageChanged, null);
    return usageStatus();
  });
  ipcMain.handle(IPC.usageRescan, async () => {
    await usage.scan();
    return usageStatus();
  });
  ipcMain.handle(IPC.usageExport, async (e, filter: UsageFilter) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const opts: Electron.SaveDialogOptions = {
      defaultPath: join(
        app.getPath("downloads"),
        `sudal-usage-${new Date().toISOString().slice(0, 10)}.csv`,
      ),
      filters: [{ name: "CSV", extensions: ["csv"] }],
    };
    const r = win
      ? await dialog.showSaveDialog(win, opts)
      : await dialog.showSaveDialog(opts);
    if (r.canceled || !r.filePath) return null;
    await usage.scan();
    writeFileSync(
      r.filePath,
      usageCsv(usage.records(), filter, usage.getPricing().entries),
      "utf8",
    );
    return r.filePath;
  });
  ipcMain.handle(IPC.usageSettingsGet, (): UsageSettingsDto => {
    const { monthlyBudgetUsd } = usageSettings();
    return { monthlyBudgetUsd };
  });
  ipcMain.handle(
    IPC.usageSettingsSet,
    (_e, patch: Partial<UsageSettingsDto>): UsageSettingsDto => {
      const cur = usageSettings();
      const next = { ...cur, ...patch };
      // 예산을 바꾸면 이번 달 알림을 다시 허용한다.
      if ("monthlyBudgetUsd" in patch) delete next.budgetAlertedMonth;
      store.saveSettings(next);
      checkBudget();
      return { monthlyBudgetUsd: next.monthlyBudgetUsd };
    },
  );
}

// ===== Menu (단축키는 메뉴가 받아 renderer 로 넘긴다 — ⌘W 가 창을 닫지 않게 하기 위해서도 필요) =====

function shortcut(
  label: string,
  accelerator: string,
  name: ShortcutName,
): MenuItemConstructorOptions {
  return {
    label,
    accelerator,
    click: (_item, win) => {
      const target = (win as BrowserWindow | undefined) ?? mainWindow;
      if (target && !target.isDestroyed())
        target.webContents.send(IPC.shortcut, name);
    },
  };
}

let menuBuilt = false;

/** Windows: 터미널에 포커스가 있는 창(webContents id). 그동안 셸 편집키는 메뉴 가속기 대신 셸로 간다. */
const terminalFocused = new Set<number>();

function buildMenu() {
  const mac = process.platform === "darwin";
  // 키 조합은 shared/app-shortcuts 의 표를 따른다. Windows 는 ⌘ 자리에 Ctrl 이다(터미널 포커스 중 셸 편집키 양보는 createWindow).
  const acc = (name: AppShortcut, suffix?: string) => accelerator(name, mac, suffix);
  const tabItems: MenuItemConstructorOptions[] = [];
  for (let n = 1; n <= 9; n++) {
    tabItems.push(shortcut(mt("main.menu.tabN", { n }), acc("tabN", `+${n}`), `tab-${n as 1}`));
  }
  // Windows 는 입력창·터미널이 Ctrl+C·V·Z 를 스스로 처리한다. 메뉴가 가속기로 잡으면 터미널의 Ctrl+C(SIGINT)를
  // 복사가 가로챈다 — 표시만 하고 등록하지 않는다.
  const editMenu: MenuItemConstructorOptions = mac
    ? { role: "editMenu" }
    : {
        label: mt("main.menu.edit"),
        submenu: (["undo", "redo", "separator", "cut", "copy", "paste", "separator", "selectAll"] as const).map(
          (r): MenuItemConstructorOptions => (r === "separator" ? { type: "separator" } : { role: r, registerAccelerator: false }),
        ),
      };
  const template: MenuItemConstructorOptions[] = [
    ...(mac ? [{ role: "appMenu" as const }] : []),
    {
      label: mt("main.menu.file"),
      submenu: [
        shortcut(mt("main.menu.newSession"), acc("newTab"), "new-tab"),
        shortcut(mt("main.menu.reopenTab"), acc("reopenTab"), "reopen-tab"),
        shortcut(mt("main.menu.closeTab"), acc("closeTab"), "close-tab"),
        { type: "separator" },
        shortcut(mt("main.menu.switchWorkspace"), acc("switchWorkspace"), "switch-workspace"),
        shortcut(mt("main.menu.searchChat"), acc("search"), "search"),
        // macOS 는 앱 메뉴에 끝내기가 있다
        ...(mac ? [] : [{ type: "separator" as const }, { role: "quit" as const, label: mt("main.menu.quit") }]),
      ],
    },
    editMenu,
    {
      label: mt("main.menu.view"),
      submenu: [
        // ⌘R 은 브라우저 탭 새로고침에 준다 — 창 새로고침은 개발용이라 메뉴에서만 쓴다
        { role: "reload", accelerator: "" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        shortcut(mt("main.menu.sidebar"), acc("sidebar"), "toggle-sidebar"),
        shortcut(mt("main.menu.terminalPanel"), acc("terminal"), "toggle-terminal"),
        shortcut(mt("main.menu.widenEditor"), acc("widenEditor"), "toggle-editor-maximize"),
        { type: "separator" },
        shortcut(mt("main.menu.browserAddress"), acc("browserAddress"), "browser-address"),
        shortcut(mt("main.menu.browserReload"), acc("browserReload"), "browser-reload"),
        shortcut(mt("main.menu.browserHardReload"), acc("browserHardReload"), "browser-hard-reload"),
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: mt("main.menu.tab"),
      submenu: [
        shortcut(mt("main.menu.nextTab"), acc("nextTab"), "next-tab"),
        shortcut(mt("main.menu.prevTab"), acc("prevTab"), "prev-tab"),
        { type: "separator" },
        shortcut(mt("main.menu.nextAttention"), acc("nextAttention"), "next-attention"),
        shortcut(mt("main.menu.prevAttention"), acc("prevAttention"), "prev-attention"),
        { type: "separator" },
        ...tabItems,
      ],
    },
    {
      label: mt("main.menu.window"),
      // zoom·front 는 macOS 에만 있는 역할이다
      submenu: mac ? [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "front" }] : [{ role: "minimize" }],
    },
    // Windows 에는 앱 메뉴가 없어 정보·설정을 도움말에 둔다
    ...(mac
      ? []
      : [
          {
            label: mt("main.menu.help"),
            submenu: [
              shortcut(mt("main.menu.settings"), acc("settings"), "open-settings"),
              { type: "separator" as const },
              { role: "about" as const, label: mt("main.menu.about") },
            ],
          },
        ]),
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  menuBuilt = true;
}

// ===== Window =====

function createWindow(): BrowserWindow {
  controlOpenReady = false;
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 560,
    show: false,
    // 첫 페인트 전 흰 화면이 번쩍이지 않게 테마 배경색으로 시작한다(값은 styles.css 의 --color-bg 와 같다).
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#0f1216" : "#f6f7fb",
    // macOS 는 제목 표시줄을 숨기고 신호등을 화면 위에 얹는다(렌더러가 그 자리를 비운다). Windows 는 OS 기본 프레임을 쓴다.
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 14, y: 14 } } : {}),
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // 인앱 브라우저 탭(<webview>). 붙을 때의 제한은 아래 web-contents-created 의 will-attach-webview 에서 건다.
      webviewTag: true,
    },
  });
  // 메인 프레임이 실제로 새 문서로 바뀌었을 때만 준비를 푼다. did-start-navigation 은 will-navigate 로 막힌 이동에도 와서,
  // 화면과 리스너는 그대로인데 준비 신호가 다시 오지 않아 이후 요청이 대기열에 갇혔다.
  win.webContents.on("did-navigate", () => {
    dictation.cancel();
    htmlPreviews.clear();
    videoPreviews.clear();
    codexPredictions.cancelActive();
    controlOpenReady = false;
  });
  let unresponsive: { since: number; tabId?: string } | undefined;
  win.on("unresponsive", () => {
    if (unresponsive) return;
    unresponsive = { since: performance.now(), tabId: workspaces?.state().model.activeTabId ?? undefined };
    performanceNotice("renderer-unresponsive", { pid: win.webContents.getOSProcessId(), tabId: unresponsive.tabId });
  });
  win.on("responsive", () => {
    if (!unresponsive) return;
    performanceNotice("renderer-responsive", { pid: win.webContents.getOSProcessId(), tabId: unresponsive.tabId }, performance.now() - unresponsive.since);
    unresponsive = undefined;
  });
  win.webContents.on("render-process-gone", () => {
    dictation.cancel();
    htmlPreviews.clear();
    videoPreviews.clear();
    unresponsive = undefined;
    codexPredictions.cancelActive();
  });
  win.on("closed", () => {
    dictation.cancel();
    htmlPreviews.clear();
    videoPreviews.clear();
    codexPredictions.cancelActive();
  });
  // Windows 는 ⌘ 자리에 Ctrl 을 써서 앱 단축키(Ctrl+R·L 등)가 셸 편집키와 겹친다. 메뉴 가속기는 터미널보다 먼저 키를 가져가므로,
  // 터미널에 포커스가 있을 때 그 키만 이번 입력에 한해 메뉴를 끈다. 키 입력마다 다시 정하므로 다른 키에는 남지 않는다.
  if (process.platform === "win32") {
    const wc = win.webContents;
    const id = wc.id;
    wc.on("before-input-event", (_e, input) => {
      if (input.type === "keyDown") wc.setIgnoreMenuShortcuts(terminalFocused.has(id) && yieldsToTerminal(input));
    });
    win.on("closed", () => terminalFocused.delete(id));
  }
  // 채팅의 링크 등으로 메인 창 자체가 다른 페이지로 가면 안 된다 — 외부 브라우저로 돌린다.
  win.webContents.on("will-navigate", (e, url) => {
    if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL && url.startsWith(process.env.ELECTRON_RENDERER_URL)) return;
    e.preventDefault();
    if (isExternalUrl(url)) void shell.openExternal(url);
  });

  win.on("ready-to-show", () => {
    win.show();
    // 시작 직후 보고 있는 탭을 예열한다(창이 뜬 뒤라 체감 지연이 없다)
    setTimeout(() => {
      const active = workspaces?.state().model.activeTabId;
      if (active) void sessions?.warm(active);
    }, 1500);
  });
  // 창에 포커스가 돌아오면 보고 있던 탭의 완료/오류 표시를 지운다.
  win.on("focus", () => {
    for (const id of workspaces?.visibleTabIds() ?? []) attention?.viewed(id);
    otter?.refresh();
  });
  win.on("blur", () => otter?.refresh());
  // macOS 는 창을 다 닫아도 앱이 남지만 Windows 는 메인 창을 닫으면 끝난다. 수달 창도 창이라
  // window-all-closed 가 오지 않으니 여기서 끝낸다(수달 창 때문에 프로세스가 남지 않게).
  if (process.platform !== "darwin") win.on("closed", () => app.quit());
  // 창을 새로 만들면 작업 표시줄 배지도 다시 얹는다.
  if (process.platform === "win32") win.once("ready-to-show", () => updateDockBadge());
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(join(import.meta.dirname, "../renderer/index.html"));
  }
  return win;
}

hardenWebviews();
protocol.registerSchemesAsPrivileged([
  { scheme: VIDEO_PREVIEW_SCHEME, privileges: { standard: true, secure: true, stream: true } },
  { scheme: CHAT_ATTACHMENT_SCHEME, privileges: { standard: true, secure: true, stream: true } },
  { scheme: HTML_PREVIEW_SCHEME, privileges: { standard: true, corsEnabled: true, stream: true } },
]);
// e2e 전용: 빌드마다 서명이 바뀌어 키체인이 허용을 다시 묻고 그 창에 막히므로, 쿠키 암호화에 실제 키체인 대신
// 고정 키를 쓴다. 고정 키는 보호가 아니라서 평소 실행에서는 켜지지 않게 이 변수로만 연다.
if (process.platform === "darwin" && process.env.SUDAL_E2E_MOCK_KEYCHAIN === "1") app.commandLine.appendSwitch("use-mock-keychain");
// 한 번에 한 인스턴스만: 두 개가 같은 userData(workspaces.json·threads·localStorage)를 번갈아 쓰면 서로의 저장분을 덮어쓴다.
// 두 번째로 켜면 먼저 떠 있는 창을 앞으로 가져온다.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void dictation.cleanupInterruptedDownloads();
  app.on("second-instance", () => {
    // 초기화 중의 요청은 곧 열릴 첫 창으로 처리한다.
    if (mainWindowReady) showMainWindow();
  });
}
function configureWindowsAppIdentity() {
  if (process.platform !== "win32") return;
  if (app.isPackaged) {
    // 설치 프로그램이 만든 Sudal 바로가기의 appId 와 일치해야 한다.
    app.setAppUserModelId("io.github.97kim.sudal");
  } else {
    // Electron 이 알림용 바로가기를 자동 생성한다. 개발 실행이 설치본의 앱 ID 를
    // 사용하면 Windows 가 설치본 알림도 Electron 이름·실행 파일에 연결할 수 있다.
    // 이름 변경은 알림용이며, 이미 사용 중인 데이터 경로(테스트의 지정 경로 포함)는 유지한다.
    app.setPath("userData", app.getPath("userData"));
    app.setName("Sudal Dev");
    app.setAppUserModelId("io.github.97kim.sudal.dev");
  }
}

app.whenReady().then(async () => {
  session.defaultSession.protocol.handle(VIDEO_PREVIEW_SCHEME, request => videoPreviews.respond(request));
  session.defaultSession.protocol.handle(CHAT_ATTACHMENT_SCHEME, request => chatAttachmentResponse(attachmentsDir(), request));
  diagnostics = startPerformanceDiagnostics(logger.dir, () => app.getAppMetrics());
  powerMonitor.on("suspend", () => diagnostics?.setSuspended(true));
  powerMonitor.on("resume", () => diagnostics?.setSuspended(false));
  configureWindowsAppIdentity();
  bootstrap();
  registerIpc();
  // 창과 기존 세션은 탐색을 기다리지 않는다. 새 세션을 만드는 진입점만 기다린다.
  void refreshAvailableProviders();
  // 개발 편의: 기본 CLI가 정해진 뒤 환경변수의 워크스페이스를 추가한다.
  const devCwd = !app.isPackaged && process.env.SUDAL_DEV_CWD;
  if (devCwd) void cliDefaultsReady.then(() => workspaces.addWorkspace(devCwd));
  buildMenu();
  // 브라우저 탭의 실패한 요청 수집 — webRequest 는 세션에 한 번만 걸 수 있어 창보다 먼저 건다
  watchBrowserNetwork();
  configureChatPermissions();
  lockBrowserPermissions();
  watchBrowserDownloads();
  // 에이전트가 읽을 브라우저 콘솔 — 웹뷰가 붙기 전에 걸어야 첫 페이지 로그부터 잡힌다
  watchBrowserConsole();
  // 세션 쿠키 되돌리기도 창보다 먼저 — 첫 페이지부터 로그인 상태여야 한다.
  if (appSettings().keepBrowserLogin) {
    const n = await restoreSessionCookies(session.fromPartition(BROWSER_PARTITION), app.getPath("userData"));
    if (n > 0) console.log(`[browser] 세션 쿠키 ${n}개 복원`);
  }
  // 쿠키 암호화 퓨즈는 패키징할 때만 켜진다 — 개발 실행에서 다시 쓰면 또 평문이라 돌리지 않는다.
  // 창·제어 서버보다 먼저 끝낸다: 페이지나 에이전트가 쿠키를 바꾼 뒤에 옛 값을 다시 쓰면 안 된다.
  if (app.isPackaged) {
    const userData = app.getPath("userData");
    const partitionDir = join(userData, "Partitions", BROWSER_PARTITION.replace(/^persist:/, ""));
    await encryptPlaintextCookies(session.fromPartition(BROWSER_PARTITION), partitionDir, join(userData, "browser-cookies-encrypted"))
      .then((n) => n > 0 && console.log(`[browser] 평문 쿠키 ${n}개를 암호화`))
      .catch((e) => console.error("[browser] 평문 쿠키 암호화 실패:", e));
  }
  startBackgroundJobWatcher();
  startSchedules();
  void startControlServer();
  void syncMobile();
  mainWindow = liveMainWindow() ?? createWindow();
  mainWindowReady = true;
  registerNotificationActivation();
  // macOS 는 자동 업데이트를 붙이지 않는다 — 새 버전은 brew 로 갈아 끼우거나 GitHub Releases 의 DMG 를 다시 받는다.
  // 서명·공증이 없으면 electron-updater 의 자동 설치는 Gatekeeper 에 막힌다. Windows 만 electron-updater 를 쓴다(app-update-win.ts).

  // 시작 시 탐지 결과를 콘솔에 남긴다 — 설정 화면과 별개로 로그만으로 진단 가능.
  for (const provider of PROVIDERS) {
    void cliStatus(provider).then((s) =>
      console.log(
        `[cli] ${provider}:`,
        s.installed ? `${s.path} (${s.version ?? "?"})` : s.error,
      ),
    );
  }

  // 수달 창은 창으로 치지 않는다 — 수달만 떠 있을 때 Dock 을 누르면 메인 창을 다시 연다.
  app.on("activate", () => {
    if (!liveMainWindow()) mainWindow = createWindow();
  });
});

// 창 닫힘 ≠ 세션 종료. 앱이 실제로 끝날 때 모든 SDK 프로세스를 abort 하고 버퍼를 디스크에 내린다.
/** 쿠키 저장과 모델 임시 파일 정리가 끝난 뒤 종료한다. */
let quitCleanup: "idle" | "pending" | "done" = "idle";
app.on("before-quit", (e) => {
  if (quitCleanup === "pending") return e.preventDefault();
  const downloads = dictation.shutdown();
  codexPredictions.clear();
  if (quitCleanup === "idle") {
    const cookies = appSettings().keepBrowserLogin;
    if (downloads || cookies) {
      e.preventDefault();
      quitCleanup = "pending";
      const save = cookies && saveSessionCookies(session.fromPartition(BROWSER_PARTITION), app.getPath("userData"))
        .then((n) => console.log(`[browser] 세션 쿠키 ${n}개 저장`));
      void Promise.allSettled([save, downloads]).then(() => {
        quitCleanup = "done";
        app.quit();
      });
      return;
    }
  }
  agyQuotaRefresh.dispose();
  feedbackRunner?.dispose();
  orchestrator?.stop();
  verifyRunner.dispose();
  previewServer.close();
  if (mobileTimer) clearInterval(mobileTimer);
  mobileStream.closeAll();
  void mobileServer?.stop();
  controlServer?.close();
  try {
    rmSync(join(app.getPath("userData"), "control.json"), { force: true });
  } catch {
    /* 무시 */
  }
  lsp?.stopAll();
  sessions?.shutdown();
  terminals?.closeAll();
  usage?.unwatch();
  store?.flush();
  chatSearch?.close();
  diagnostics?.stop();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
