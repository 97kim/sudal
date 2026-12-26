// Whisper 입력은 16 kHz, 모노, signed 16-bit PCM. renderer와 main 양쪽에서 길이를 제한한다.
export const DICTATION_HZ = 16_000;
export const DICTATION_SECONDS = 120;
export const DICTATION_MAX_BYTES = DICTATION_HZ * DICTATION_SECONDS * 2;
export const DICTATION_MODEL_BYTES = 190_085_487;
export type DictationLanguage = "ko" | "en" | "auto";
export type DictationStatus = "missing" | "ready" | "unsupported";
export type DictationResult = { text: string } | { error: "silent" | "model" | "failed" };
