import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyEvent, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { DICTATION_MODELS, DICTATION_SECONDS, tinyLanguage, type DictationLanguage, type DictationModelId } from "@shared/dictation";
import { startRecording, type Recording } from "../dictation-audio";
import { kvGet, kvSet } from "../kv-store";
import { IS_MAC, isMod, sc } from "../platform";
import { Icon } from "./Icon";
import { hasModalDialog } from "./Modal";
import { WakeWordStandby } from "./WakeWord";

type Failure = "unsupported" | "downloadFailed" | "denied" | "microphone" | "silent" | "model" | "failed";
type Job = { id: string; abort: AbortController; finishing?: boolean };
type Phase =
  | { kind: "idle" | "checking" | "ready" | "requesting" | "transcribing" }
  | { kind: "setup"; model: DictationModelId }
  | { kind: "download"; model: DictationModelId; percent: number }
  | { kind: "recording"; id: string; model: DictationModelId; audio: Recording; started: number }
  | { kind: "error"; reason: "initFailed"; model: DictationModelId }
  | { kind: "error"; reason: Failure };

const LANGUAGE = "dictation.language";
const shortcut = sc("Mod+Shift+M");
const idle: Phase = { kind: "idle" };
const smallButton = "shrink-0 rounded-md px-2 py-1 text-xs hover:bg-panel-2 focus-visible:outline-accent";
const primary = "shrink-0 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-on-primary hover:bg-primary-hover";

function isVoiceShortcut(e: KeyboardEvent) {
  return e.code === "KeyM" && isMod(e) && e.shiftKey && !e.altKey && !(IS_MAC ? e.ctrlKey : e.metaKey);
}

// 검색·워크스페이스 전환 창은 aria-modal이 없고, 빈 곳을 클릭하면 포커스가 body로 옮겨간다.
function hasOverlay() {
  return hasModalDialog() || !!document.querySelector("[data-modal-backdrop], [data-model-picker]");
}

function language(): DictationLanguage {
  const saved = kvGet(LANGUAGE);
  if (saved === "ko" || saved === "en" || saved === "auto") return saved;
  return document.documentElement.lang === "ko" ? "ko" : "en";
}

function LiveTranscript({ id }: { id: string }) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => window.sudal.dictation.onPartial((job, value) => {
    if (job === id) setText(value);
  }), [id]);
  useLayoutEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text]);
  return (
    <div data-dictation-live ref={box} className="max-h-20 min-w-0 basis-full overflow-y-auto break-words px-1 text-sm leading-5">
      {text || <span className="text-muted">{t("chat.dictation.live")}</span>}
    </div>
  );
}

function Meter({ audio, started }: { audio: Recording; started: number }) {
  const [levels, setLevels] = useState<number[]>(() => Array(64).fill(0));
  useEffect(() => {
    const timer = setInterval(() => {
      const next = audio.level();
      setLevels(prev => [...prev.slice(1), next]);
    }, 65);
    return () => clearInterval(timer);
  }, [audio]);
  const seconds = Math.min(DICTATION_SECONDS, Math.floor((performance.now() - started) / 1000));
  return (
    <>
      <span className="mono shrink-0 text-xs tabular-nums">
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
        <span className="text-muted"> / {DICTATION_SECONDS / 60}:00</span>
      </span>
      <span className="flex h-6 min-w-0 flex-1 items-center justify-end gap-0.5 overflow-hidden" aria-hidden>
        {levels.map((level, i) => <span key={i} className="w-0.5 shrink-0 rounded-full bg-accent" style={{ height: 3 + level * 20 }} />)}
      </span>
    </>
  );
}

/** 한 입력창에서 시작한 작업만 그 입력창의 선택 범위를 바꾼다. 탭 전환 뒤 도착한 결과는 폐기한다. */
export function useDictation(
  input: RefObject<HTMLTextAreaElement | null>,
  draftKey: string | undefined,
  enabled: boolean,
  onInsert: (text: string, caret: number) => void,
) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<Phase>(idle);
  const job = useRef<Job | null>(null);
  const composing = useRef(false);
  const selection = useRef({ value: "", start: 0, end: 0 });
  const api = window.sudal.dictation;
  const busy = ["checking", "requesting", "recording", "transcribing"].includes(phase.kind);

  const cancel = useCallback(() => {
    const current = job.current;
    if (current) {
      job.current = null;
      current.abort.abort();
      api.cancel(current.id);
    }
    setPhase(idle);
  }, [api]);

  useLayoutEffect(() => {
    composing.current = false;
    if (!enabled) cancel();
    return cancel;
  }, [cancel, draftKey, enabled]);

  const fail = (reason: Failure) => {
    cancel();
    setPhase({ kind: "error", reason });
  };

  const begin = () => {
    if (!enabled || job.current) return null;
    const current = { id: crypto.randomUUID(), abort: new AbortController() };
    job.current = current;
    return current;
  };

  const initialize = async (model: DictationModelId, current: Job | null = begin()) => {
    if (!current) return;
    input.current?.focus();
    setPhase({ kind: "download", model, percent: 100 });
    const result = await api.initialize(current.id, model).catch(() => "failed");
    if (job.current !== current) return;
    job.current = null;
    // 준비가 끝나도 사용자가 다시 누를 때까지 녹음하지 않는다.
    if (result === "missing") return setPhase({ kind: "setup", model });
    setPhase(result === "ready" ? { kind: "ready" } : { kind: "error", reason: "initFailed", model });
  };

  const download = async (model: DictationModelId) => {
    const current = begin();
    if (!current) return;
    input.current?.focus();
    setPhase({ kind: "download", model, percent: 0 });
    const off = api.onProgress((id, percent) => {
      if (job.current === current && current.id === id) setPhase({ kind: "download", model, percent });
    });
    try {
      const ok = await api.download(current.id, model);
      if (job.current !== current) return;
      if (!ok) return fail("downloadFailed");
      await initialize(model, current);
    } catch {
      if (job.current === current) fail("downloadFailed");
    } finally {
      off();
    }
  };

  const start = async (commitComposition = false) => {
    const el = input.current;
    if (!el) return;
    const current = begin();
    if (!current) return;
    const focused = document.hasFocus();
    // 단축키로 시작할 때도 마이크 버튼 클릭처럼 IME가 마지막 글자를 먼저 확정하게 한다.
    if (commitComposition) {
      el.blur();
      setPhase({ kind: "checking" });
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      if (job.current !== current) return;
      if (document.hidden || (focused && !document.hasFocus()) ||
          (document.activeElement !== document.body && document.activeElement !== el)) return cancel();
    }
    el.focus();
    selection.current = { value: el.value, start: el.selectionStart, end: el.selectionEnd };
    setPhase({ kind: "checking" });
    try {
      const { model, status } = await api.status();
      if (job.current !== current) return;
      if (document.hidden || (focused && !document.hasFocus())) return cancel();
      if (status === "needsSetup") return initialize(model, current);
      if (status !== "ready") {
        job.current = null;
        setPhase(status === "missing" ? { kind: "setup", model } : { kind: "error", reason: "unsupported" });
        return;
      }
      setPhase({ kind: "requesting" });
      const audio = await startRecording(current.abort.signal, () => {
        if (job.current === current) fail("microphone");
      }, tinyLanguage(model) ? pcm => api.chunk(current.id, pcm) : undefined);
      if (job.current !== current) return;
      if (document.hidden || (focused && !document.hasFocus())) return fail("microphone");
      api.prepare(current.id, model);
      setPhase({ kind: "recording", id: current.id, model, audio, started: performance.now() });
    } catch (error) {
      if (job.current === current) fail(error instanceof DOMException && error.name === "NotAllowedError" ? "denied" : "microphone");
    }
  };

  const finish = useCallback(async () => {
    const current = job.current;
    // 자동 종료와 입력 버튼이 같은 프레임에 겹쳐도 녹음 한 건을 한 번만 확정한다.
    if (!current || phase.kind !== "recording" || phase.id !== current.id || current.finishing) return;
    current.finishing = true;
    setPhase({ kind: "transcribing" });
    try {
      const pcm = await phase.audio.finish();
      if (job.current !== current) return;
      const result = await api.transcribe(current.id, pcm, tinyLanguage(phase.model) ?? language(), phase.model);
      if (job.current !== current) return;
      if ("error" in result) {
        job.current = null;
        return setPhase({ kind: "error", reason: result.error });
      }
      // React가 readOnly를 먼저 풀어야 Chromium의 한 번의 입력으로 처리되어 커서와 실행 취소가 유지된다.
      flushSync(() => setPhase(idle));
      if (job.current !== current) return;
      const el = input.current;
      if (!el || el.disabled) return;
      const original = selection.current;
      // 그사이 외부에서 글이 바뀐 경우 이전 선택 영역으로 새 글을 덮지 않는다.
      const { start, end } = el.value === original.value ? original : { start: el.value.length, end: el.value.length };
      const space = start === end && start === el.value.length && /[\p{L}\p{N}.!?]$/u.test(el.value) ? " " : "";
      const words = space + result.text;
      // 인식 결과를 기다리며 검색·편집을 시작한 사용자의 포커스와 새 입력을 건드리지 않는다.
      if (document.activeElement === el && !hasOverlay()) {
        el.setSelectionRange(start, end);
        if (document.activeElement === el && document.execCommand("insertText", false, words)) return;
      }
      // setRangeText로 DOM부터 바꾸면 React가 이전 값을 기억해, 원래 문구로 되돌린 입력을 놓친다.
      const text = el.value.slice(0, start) + words + el.value.slice(end);
      const caret = start + words.length;
      flushSync(() => onInsert(text, caret));
      if (input.current === el) el.setSelectionRange(caret, caret);
    } catch {
      if (job.current === current) {
        cancel();
        setPhase({ kind: "error", reason: "failed" });
      }
    } finally {
      if (job.current === current) job.current = null;
    }
  }, [api, phase, cancel, input, onInsert]);

  useEffect(() => {
    // 권한 창을 닫지 않거나 입력 장치가 응답하지 않으면 getUserMedia가 끝나지 않을 수 있다.
    if (phase.kind !== "requesting") return;
    const current = job.current;
    const timer = setTimeout(() => {
      if (job.current !== current) return;
      cancel();
      setPhase({ kind: "error", reason: "microphone" });
    }, 60_000);
    return () => clearTimeout(timer);
  }, [phase, cancel]);

  useEffect(() => {
    if (phase.kind !== "recording") return;
    const timer = setTimeout(finish, phase.started + DICTATION_SECONDS * 1000 - performance.now());
    const hide = () => { if (document.hidden) cancel(); };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("blur", cancel);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("blur", cancel);
    };
  }, [phase, finish, cancel]);

  // 녹음 중 입력창을 벗어나도 취소·종료 키가 통한다. 승인 창보다 먼저 처리하되
  // 검색창·편집기 등 다른 입력란의 Enter는 그 입력란에서 처리한다.
  useLayoutEffect(() => {
    if (!busy || !enabled) return;
    const onKey = (e: KeyboardEvent) => {
      const toggle = isVoiceShortcut(e);
      if (!toggle && (e.isComposing || e.keyCode === 229)) return;
      const target = e.target instanceof Element ? e.target : null;
      const inPrompt = target?.closest("[data-permission-prompt]");
      const enter = e.key === "Enter" && (target === input.current || target === document.body || inPrompt);
      if (!toggle && !enter && e.key !== "Escape") return;
      // 마이크가 꺼지고 인식만 남으면 검색·편집기·터미널에서 누른 키는 그곳에서 처리한다.
      if (phase.kind === "transcribing" && (hasOverlay() ||
          (target !== document.body && !inPrompt && !input.current?.closest("[data-composer]")?.contains(target)))) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (e.key === "Escape") cancel();
      else if (phase.kind === "recording") void finish();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [busy, enabled, phase, input, cancel, finish]);

  const onKeyDownCapture = (e: ReactKeyEvent) => {
    if (busy || !enabled || !isVoiceShortcut(e.nativeEvent) || e.target !== input.current) return;
    e.preventDefault();
    if (!e.repeat) void start(e.nativeEvent.isComposing || e.keyCode === 229);
  };

  const onKeyDown = (e: ReactKeyEvent) => {
    // 명령 팔레트·추천·스니펫·실행 중단이 처리하고 남은 Esc만 사용한다.
    if (busy || phase.kind === "idle" || e.key !== "Escape" || e.defaultPrevented ||
        e.nativeEvent.isComposing || e.keyCode === 229 || e.repeat) return;
    if (phase.kind !== "download" || (e.target as HTMLElement).closest("[data-dictation]")) {
      e.preventDefault();
      cancel();
      input.current?.focus();
    }
  };

  // 확인을 시작하기 전과 결과가 도착한 시점 모두 검색·편집·승인·한글 조합을 보호한다.
  const canWake = () => {
    const active = document.activeElement;
    return !job.current && !composing.current && !hasOverlay() && !document.querySelector("[data-permission-prompt]") &&
      (active === input.current || !active?.closest("input, textarea, [contenteditable=true], webview"));
  };
  const wake = enabled && draftKey && phase.kind === "idle" ? (
    <WakeWordStandby key={draftKey} canWake={canWake} onWake={() => void start()} />
  ) : null;
  const label = t("chat.dictation.start");
  const mic = (
    <button type="button" data-dictation-start disabled={!enabled || phase.kind === "download"}
      title={`${label} (${shortcut})`} aria-label={label}
      className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted hover:bg-panel-2 hover:text-fg disabled:opacity-40"
      onClick={() => void start()}>
      <Icon name="mic" size={17} />
    </button>
  );
  const closeLabel = t(busy || phase.kind === "download" ? "common.cancel" : "common.close");
  const close = (
    <button type="button" className={smallButton} data-dictation-cancel title={phase.kind === "download" ? closeLabel : `${closeLabel} (Esc)`} aria-label={closeLabel}
      onClick={() => { cancel(); input.current?.focus(); }}>
      <Icon name="x" size={16} />
    </button>
  );
  const fixed = phase.kind === "recording" ? tinyLanguage(phase.model) : undefined;
  const bar = phase.kind === "idle" ? null : (
    <div data-dictation={phase.kind} data-dictation-busy={busy || undefined} className="mx-3 mb-2.5 flex min-h-9 flex-wrap items-center gap-2 rounded-lg bg-panel-2 px-2 py-1.5 text-xs text-fg">
      {phase.kind === "recording" ? <>
        <span className="size-2 shrink-0 rounded-full bg-err" />
        <span role="status" className="sr-only @[380px]:not-sr-only">{t("chat.dictation.listening")}</span>
        <Meter audio={phase.audio} started={phase.started} />
        {fixed ? <span className="rounded bg-panel px-2 py-1">{t(`settings.language.options.${fixed}.label`)}</span> :
        <select className="rounded bg-panel px-1 py-1 text-xs [text-align-last:center]" defaultValue={language()} aria-label={t("chat.dictation.language")}
          onChange={e => { kvSet(LANGUAGE, e.target.value); input.current?.focus(); }}>
          <option value="ko">{t("settings.language.options.ko.label")}</option>
          <option value="en">{t("settings.language.options.en.label")}</option>
          <option value="auto">{t("chat.dictation.auto")}</option>
        </select>}
        {close}
        <button type="button" data-dictation-finish className={`${primary} flex items-center gap-1`} onClick={() => { input.current?.focus(); void finish(); }}
          title={t("chat.dictation.finishHint")} aria-label={t("chat.dictation.finish")}>
          <Icon name="check" size={15} /><span className="hidden @[360px]:inline">{t("chat.dictation.finish")}</span>
        </button>
        {fixed && <LiveTranscript key={phase.id} id={phase.id} />}
      </> : <>
        <Icon name={phase.kind === "error" ? "alert" : "mic"} size={15} className={phase.kind === "error" ? "text-err" : "text-muted"} />
        <div className="min-w-[90px] flex-1 leading-5" role={phase.kind === "error" ? "alert" : "status"}>
          {phase.kind === "error" ? t(`chat.dictation.${phase.reason}`)
            : phase.kind === "download" ? <>
              {t(phase.percent === 100 ? "chat.dictation.initializing" : "chat.dictation.downloading", {
                model: DICTATION_MODELS[phase.model].name, percent: phase.percent,
              })}
              <div className="my-1 h-1 overflow-hidden rounded bg-line"><div className="h-full bg-accent" style={{ width: `${phase.percent}%` }} /></div>
            </> : phase.kind === "setup" ? t("chat.dictation.setup", {
              model: DICTATION_MODELS[phase.model].name, size: Math.round(DICTATION_MODELS[phase.model].bytes / 1e6),
            }) : t(`chat.dictation.${phase.kind}`)}
        </div>
        {phase.kind === "setup" && <button type="button" className={primary} data-dictation-download onClick={() => void download(phase.model)}>{t("chat.dictation.download")}</button>}
        {phase.kind === "ready" && <button type="button" className={primary} onClick={() => void start()}>{label}</button>}
        {phase.kind === "error" && phase.reason === "initFailed" && (
          <button type="button" data-dictation-retry-init className={primary} onClick={() => void initialize(phase.model)}>{t("chat.dictation.retryInit")}</button>
        )}
        {phase.kind === "error" && phase.reason === "microphone" && (
          <button type="button" className={primary} onClick={() => void start()}>{t("chat.dictation.retry")}</button>
        )}
        {close}
      </>}
    </div>
  );
  return { bar, mic, wake, busy, recording: phase.kind === "recording", onKeyDownCapture, onKeyDown,
    onCompositionStart: () => { composing.current = true; },
    onCompositionEnd: () => { composing.current = false; },
  };
}
