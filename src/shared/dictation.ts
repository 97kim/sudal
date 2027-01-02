// 음성 입력은 16 kHz, 모노, signed 16-bit PCM. renderer와 main 양쪽에서 길이를 제한한다.
export const DICTATION_HZ = 16_000;
export const DICTATION_CHUNK_BYTES = DICTATION_HZ / 10 * 2; // 100ms
export const WAKE_KEY = "dictation.wake.v1";
export const WAKE_HISTORY_SAMPLES = DICTATION_HZ * 3;
export const SPEAKER_SAMPLES = 3;
export type SpeakerResult = { sample: string } | "match" | "mismatch" | "timeout" | "retry" | "failed";
export const DICTATION_SECONDS = 120;
export const DICTATION_MAX_BYTES = DICTATION_HZ * DICTATION_SECONDS * 2;
export const DICTATION_MODELS = {
  small: { name: "Whisper Small Q5", bytes: 190_085_487 },
  balanced: { name: "Whisper Small Q8", bytes: 264_464_607 },
  turbo: { name: "Whisper Large v3 Turbo", bytes: 574_041_195 },
  tinyKo: { name: "TinyASR KO", bytes: 37_771_646 },
  tinyEn: { name: "TinyASR EN", bytes: 32_201_841 },
} as const;
export type DictationModelId = keyof typeof DICTATION_MODELS;
export const DICTATION_MODEL_IDS = Object.keys(DICTATION_MODELS) as DictationModelId[];
export function isDictationModel(value: unknown): value is DictationModelId {
  return typeof value === "string" && Object.hasOwn(DICTATION_MODELS, value);
}
export function tinyLanguage(model: DictationModelId) {
  return model === "tinyKo" ? "ko" : model === "tinyEn" ? "en" : undefined;
}
export type DictationLanguage = "ko" | "en" | "auto";
export type DictationStatus = "missing" | "needsSetup" | "ready" | "unsupported";
export type DictationInitResult = "ready" | "missing" | "failed";
export type DictationResult = { text: string } | { error: "silent" | "model" | "failed" };
