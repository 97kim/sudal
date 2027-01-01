import { SPEAKER_SAMPLES } from "./dictation";

export const WAKE_REPETITIONS = SPEAKER_SAMPLES;
export const WAKE_EDGES = [3, 6, 9, 12, 16, 20, 25, 31, 38, 46, 55, 66, 79, 94, 111, 131, 155, 183, 216, 249];
const bands = WAKE_EDGES.length - 1;
export const WAKE_MIN_FRAMES = 20;
export const WAKE_MAX_FRAMES = 120;
export type Phrase = number[][];
export type WakeProfile = {
  enabled: boolean;
  samples: Phrase[];
  speaker?: { enabled: boolean; samples: string[] };
};

export function readWakeProfile(value: string | null): WakeProfile | null {
  if (typeof value !== "string" || value.length > 48_000) return null;
  try {
    const profile = JSON.parse(value) as WakeProfile;
    if (typeof profile.enabled !== "boolean" || !Array.isArray(profile.samples) ||
        profile.samples.length !== WAKE_REPETITIONS || !profile.samples.every(phrase =>
          Array.isArray(phrase) && phrase.length >= WAKE_MIN_FRAMES && phrase.length <= WAKE_MAX_FRAMES &&
          phrase.every(frame => Array.isArray(frame) && frame.length === bands &&
            frame.every(v => Number.isInteger(v) && Math.abs(v) <= 100)))) return null;
    // 이전 버전에는 speaker가 없다. 손상된 화자 정보는 일반 대기로 전환하지 않는다.
    const speaker = profile.speaker;
    if (speaker !== undefined && (!speaker || typeof speaker.enabled !== "boolean" ||
        !Array.isArray(speaker.samples) || speaker.samples.length !== SPEAKER_SAMPLES ||
        !speaker.samples.every(s => typeof s === "string" && s.length > 0 && s.length <= 2048))) return null;
    return profile;
  } catch {
    return null;
  }
}
