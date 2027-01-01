import { useEffectEvent, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import type { WakeClip } from "../wake-audio";
import { listenForWakeWord } from "../dictation-audio";
import { WAKE_KEY } from "@shared/dictation";
import { kvGet } from "../kv-store";
import { phraseDistance, wakeMatcher } from "../wake-word";
import { readWakeProfile, WAKE_REPETITIONS, type Phrase, type WakeProfile } from "@shared/wake-profile";
import { Icon } from "./Icon";

type ProfileState = { profile: WakeProfile | null; saving: boolean; retry?: () => void };
let snapshot: ProfileState | undefined;
function current() {
  return snapshot ??= { profile: readWakeProfile(kvGet(WAKE_KEY)), saving: false };
}
function publish(next: ProfileState) {
  snapshot = next;
  for (const notify of subscribers) notify();
}
const subscribers = new Set<() => void>();
function subscribe(listener: () => void) {
  subscribers.add(listener);
  return () => subscribers.delete(listener);
}
async function save(profile: WakeProfile | null) {
  const old = current();
  if (old.saving) return;
  const paused = old.profile && { ...old.profile, enabled: false };
  publish({ profile: paused, saving: true });
  const ok = await window.sudal.dictation.saveWake(profile && JSON.stringify(profile)).catch(() => false);
  if (ok) publish({ profile, saving: false });
  else publish({ profile: paused, saving: false, retry: () => void save(profile) });
}
function useProfile() {
  return useSyncExternalStore(subscribe, current);
}

type Problem = "wakeSpeakerError" | "wakeModel" | "unsupported" | "denied" | "microphone" | "wakeTimeout";
type Warning = "wakeSpeakerMismatch" | "wakeRepeat";
type Mode = "enroll" | "standby" | null;
function useWakeMic(
  mode: Mode, speakerSamples: string[] | undefined,
  accept: (phrase: Phrase) => boolean,
  onPhrase: (phrase: Phrase, sample?: string) => void,
  onError: (reason: Problem | Warning) => void,
) {
  const speaker = !!speakerSamples;
  const api = window.sudal.dictation;
  const [listening, setListening] = useState(false);
  const receive = useEffectEvent(async ({ phrase, pcm }: WakeClip, id: string, signal: AbortSignal) => {
    if (!accept(phrase)) return;
    if (!speakerSamples) return onPhrase(phrase);
    if (!pcm) return onError("wakeSpeakerError");
    const result = await api.speakerCheck(id, pcm, speakerSamples);
    if (signal.aborted || !document.hasFocus() || document.hidden) return;
    if (result === "mismatch" || result === "retry") {
      if (mode === "enroll") onError(result === "retry" ? "wakeRepeat" : "wakeSpeakerMismatch");
      return;
    }
    if (mode === "enroll" && typeof result === "object") onPhrase(phrase, result.sample);
    else if (mode === "standby" && result === "match") onPhrase(phrase);
    else onError("wakeSpeakerError");
  });
  const report = useEffectEvent(onError);
  useLayoutEffect(() => {
    if (!mode) return;
    // 모델 준비와 마이크의 수명을 분리한다. 포커스를 잃으면 마이크와 진행 중인 판정만 중단한다.
    const lifetime = new AbortController();
    let preparing = false;
    let ready = false;
    let session: AbortController | undefined;
    const stop = () => {
      session?.abort();
      session = undefined;
      setListening(false);
    };
    const foreground = () => !lifetime.signal.aborted && !document.hidden && document.hasFocus();
    const start = async () => {
      if (session || preparing || !foreground()) return;
      if (!ready) {
        preparing = true;
        try {
          const { status } = await api.status();
          if (lifetime.signal.aborted) return;
          if (status !== "ready") return report(status === "unsupported" ? "unsupported" : "wakeModel");
          if (speaker) {
            const id = crypto.randomUUID();
            const cancel = () => api.cancel(id);
            lifetime.signal.addEventListener("abort", cancel, { once: true });
            const ok = await api.speakerSetup(id, mode === "enroll").catch(() => false);
            lifetime.signal.removeEventListener("abort", cancel);
            if (lifetime.signal.aborted) return;
            if (!ok) return report("wakeSpeakerError");
          }
          ready = true;
        } catch {
          if (!lifetime.signal.aborted) report("wakeModel");
          return;
        } finally {
          preparing = false;
        }
      }
      if (!foreground()) return;
      session = new AbortController();
      const { signal } = session;
      const id = crypto.randomUUID();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      signal.addEventListener("abort", () => {
        clearTimeout(timeout);
        if (speaker) api.cancel(id);
      }, { once: true });
      const fail = (reason: Problem) => {
        if (signal.aborted) return;
        stop();
        report(reason);
      };
      let checking = false;
      try {
        await listenForWakeWord(signal, speaker, clip => {
          if (signal.aborted || !foreground() || checking) return;
          checking = true;
          void receive(clip, id, signal).catch(() => fail("wakeSpeakerError"))
            .finally(() => { checking = false; });
        }, () => fail("microphone"));
        if (signal.aborted) return;
        if (!foreground()) return stop();
        if (mode === "enroll") timeout = setTimeout(() => fail("wakeTimeout"), 45_000);
        setListening(true);
      } catch (error) {
        fail(error instanceof DOMException && error.name === "NotAllowedError" ? "denied" : "microphone");
      }
    };
    const focus = () => void start();
    const visibility = () => document.hidden ? stop() : focus();
    window.addEventListener("blur", stop);
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", visibility);
    focus();
    return () => {
      window.removeEventListener("blur", stop);
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", visibility);
      lifetime.abort();
      stop();
    };
  }, [mode, speaker, api]);
  return listening;
}

export function WakeWordStandby({ canWake, onWake }: { canWake: () => boolean; onWake: () => void }) {
  const { t } = useTranslation();
  const { profile, retry } = useProfile();
  const match = useMemo(() => profile?.enabled ? wakeMatcher(profile.samples) : null, [profile]);
  const [problem, setProblem] = useState<Problem | null>(null);
  const listening = useWakeMic(match && !problem ? "standby" : null,
    profile?.speaker?.enabled ? profile.speaker.samples : undefined,
    phrase => canWake() && !!match?.(phrase), () => { if (canWake()) onWake(); },
    reason => { if (reason !== "wakeSpeakerMismatch" && reason !== "wakeRepeat") setProblem(reason); });
  if (retry) return <button type="button" className="truncate text-err" onClick={retry}
    title={t("chat.dictation.wakeSaveError")}>{t("chat.dictation.wakeSaveRetry")}</button>;
  if (!profile?.enabled || (!listening && !problem)) return null;
  if (problem) return (
    <span className="flex items-center gap-2 text-err" data-wake-status={problem} title={t(`chat.dictation.${problem}`)}>
      {t("chat.dictation.wakeUnavailable")}
      <button type="button" data-wake-retry className="underline" onClick={() => setProblem(null)}>{t("chat.dictation.retry")}</button>
      <button type="button" aria-label={t("chat.dictation.wakeOff")} onClick={() => save({ ...profile, enabled: false })}>
        <Icon name="x" size={11} />
      </button>
    </span>
  );
  const status = profile.speaker?.enabled
    ? t("chat.dictation.wakePersonal") : t("chat.dictation.wakeListening");
  return (
    <button type="button" data-wake-status="listening"
      title={t("chat.dictation.wakeOff")}
      aria-label={`${status} · ${t("chat.dictation.wakeOff")}`}
      className="flex min-w-0 items-center gap-1 text-accent hover:underline"
      onClick={() => save({ ...profile, enabled: false })}>
      <span className="size-1.5 shrink-0 rounded-full bg-accent" />
      <span className="truncate">{status}</span>
      <Icon name="x" size={11} />
    </button>
  );
}

export function WakeWordSettings() {
  const { t } = useTranslation();
  const { profile, saving, retry } = useProfile();
  const [enrollment, setEnrollment] = useState<{ samples: Phrase[]; voices?: string[]; enabled: boolean } | null>(null);
  const [personal, setPersonal] = useState(false);
  const [problem, setProblem] = useState<Problem | "wakeMismatch" | Warning | null>(null);
  const start = (verify: boolean, enabled = true) => {
    setProblem(null);
    setEnrollment({ samples: [], voices: verify ? [] : undefined, enabled });
  };
  const listening = useWakeMic(enrollment ? "enroll" : null, enrollment?.voices, phrase => {
    if (!enrollment) return false;
    if (enrollment.samples.some(sample => phraseDistance(sample, phrase) > 0.30)) {
      setProblem("wakeMismatch");
      return false;
    }
    return true;
  }, (phrase, sample) => {
    if (!enrollment) return;
    setProblem(null);
    const samples = [...enrollment.samples, phrase];
    const voices = enrollment.voices && sample ? [...enrollment.voices, sample] : undefined;
    if (enrollment.voices && !voices) {
      setProblem("wakeSpeakerError");
      setEnrollment(null);
      return;
    }
    const { enabled } = enrollment;
    if (samples.length < WAKE_REPETITIONS) return setEnrollment({ samples, voices, enabled });
    save({ enabled, samples, speaker: voices ? { enabled: true, samples: voices } : undefined });
    setEnrollment(null);
  }, reason => {
    setProblem(reason);
    if (reason !== "wakeSpeakerMismatch" && reason !== "wakeRepeat") setEnrollment(null);
  });
  const verify = profile ? !!profile.speaker?.enabled : personal;
  const toggleSpeaker = (enabled: boolean) => {
    setProblem(null);
    if (!profile) setPersonal(enabled);
    else if (profile.speaker) save({ ...profile, speaker: { ...profile.speaker, enabled } });
    else if (enabled) start(true, profile.enabled);
  };
  const button = "rounded-md border border-line px-2.5 py-1.5 text-xs hover:bg-panel-2";
  return (
    <div data-setting="wake-word" className="mb-4 rounded-lg border border-line bg-panel p-4">
      <div className="flex items-center gap-2 font-medium">
        <Icon name="mic" size={14} className="text-accent" />
        {t("settings.wakeWord.title")}
      </div>
      <p className="mb-2 mt-1 text-xs leading-5 text-muted">{t("settings.wakeWord.description")}</p>
      <fieldset disabled={saving}>
        <div className="my-3 rounded-md bg-panel-2 px-3 py-2">
          <label className="inline-flex items-center gap-2 text-[13px] font-medium">
            <input type="checkbox" data-wake-personal aria-describedby="wake-personal-help"
              checked={enrollment ? !!enrollment.voices : verify} disabled={!!enrollment}
              onChange={e => toggleSpeaker(e.target.checked)} />
            {t("settings.wakeWord.personal")}
          </label>
          <p id="wake-personal-help" className="mt-1 text-xs leading-5 text-muted">
            {t("settings.wakeWord.personalHint")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {enrollment ? <>
            <span role="status" className="flex items-center gap-2 text-xs" data-wake-samples={listening ? enrollment.samples.length : undefined}>
              {listening && <span className="size-2 rounded-full bg-err" />}
              {listening ? t("settings.wakeWord.repeat", { n: enrollment.samples.length + 1, total: WAKE_REPETITIONS }) : t(enrollment.voices ? "settings.wakeWord.preparing" : "chat.dictation.requesting")}
            </span>
            <button type="button" className={button} data-wake-cancel onClick={() => { setEnrollment(null); setProblem(null); }}>
              {t("common.cancel")}
            </button>
          </> : <>
            {profile && <label className="mr-2 flex items-center gap-2 text-xs">
              <input type="checkbox" data-wake-enabled checked={profile.enabled} onChange={e => save({ ...profile, enabled: e.target.checked })} />
              {t("settings.wakeWord.enabled")}
            </label>}
            <button type="button" className={button} data-wake-enroll onClick={() => start(verify)}>
              {t(profile ? "settings.wakeWord.replace" : "settings.wakeWord.enroll")}
            </button>
            {profile && <button type="button" className={button} data-wake-delete onClick={() => { save(null); setPersonal(false); setProblem(null); }}>
              {t("settings.wakeWord.remove")}
            </button>}
          </>}
        </div>
      </fieldset>
      {retry && !enrollment && <p role="alert" className="mt-2 text-xs text-err">
        {t("chat.dictation.wakeSaveError")} <button className="underline" onClick={retry}>{t("chat.dictation.retry")}</button>
      </p>}
      {problem && <p role="alert" className="mt-2 text-xs text-err">{t(`chat.dictation.${problem}`)}</p>}
    </div>
  );
}
