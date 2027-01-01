// 렌더러가 맡긴 작은 상태(열린 파일·미저장 초안·입력창 초안)를 userData/renderer-state.json 에 둔다.
// localStorage 를 쓰지 않는 이유: Chromium 은 localStorage 를 몇 초 늦게 디스크에 쓰므로 그 사이 앱이 죽으면 마지막 편집이 사라진다.
// 여기서는 값이 올 때마다 바로 파일에 쓴다(임시 파일 → rename 으로 원자적).
import { readWakeProfile } from "@shared/wake-profile";
import { WAKE_KEY } from "@shared/dictation";
import fs from "node:fs";
import path from "node:path";
import { EDITOR_DRAFT_PREFIX, isEditorDraftKey, MAX_EDITOR_DRAFT_CHARS } from "@shared/file-limits";

const FILE = "renderer-state.json";
/** renderer-state.json의 키 하나에 담는 값의 상한. */
export const RENDERER_STATE_VALUE_MAX = 4 * 1024 * 1024;
export const RENDERER_STATE_KEY_MAX = 200;

export class RendererState {
  private wakeBlocked = false;
  private entries: Map<string, string> | null = null;
  constructor(private readonly dir: string) {}

  private file() {
    return path.join(this.dir, FILE);
  }

  private ensure(): Map<string, string> {
    if (this.entries) return this.entries;
    const m = new Map<string, string>();
    try {
      const raw = JSON.parse(fs.readFileSync(this.file(), "utf8")) as unknown;
      if (raw && typeof raw === "object") for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === "string") m.set(k, v);
    } catch {
      /* 없거나 깨짐 — 빈 상태로 시작 */
    }
    this.entries = m;
    return m;
  }

  load(): Record<string, string> {
    const entries = Object.fromEntries(this.ensure());
    // 이전 등록과 쓰기 도중 중단된 등록은 사용자가 다시 켤 때까지 대기하지 않는다.
    if (entries[WAKE_KEY] && (this.wakeBlocked || !fs.existsSync(this.wakePermit()))) {
      const profile = readWakeProfile(entries[WAKE_KEY]);
      if (profile) entries[WAKE_KEY] = JSON.stringify({ ...profile, enabled: false });
      else delete entries[WAKE_KEY];
    }
    const dir = path.join(this.dir, "editor-drafts");
    // 다른 설정이 바뀔 때마다 수 MB의 초안까지 다시 직렬화하지 않도록 본문을 따로 둔다.
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return entries;
    }
    for (const entry of files) {
      if (!entry.isFile() || !isEditorDraftKey(entry.name)) continue;
      try {
        const file = path.join(dir, entry.name);
        if (fs.statSync(file).size > MAX_EDITOR_DRAFT_CHARS * 3) continue;
        const text = fs.readFileSync(file, "utf8");
        if (text.length <= MAX_EDITOR_DRAFT_CHARS) entries[entry.name] = text;
      } catch {
        // 한 초안을 읽지 못해도 다른 탭은 복구한다.
      }
    }
    return entries;
  }

  private wakePermit() {
    return path.join(this.dir, "wake-enabled");
  }

  // 먼저 대기 허용을 철회한다. 전체 설정을 다시 쓸 공간이 없어도 재시작 시 마이크가 켜지지 않는다.
  saveWake(value: string | null): boolean {
    const entries = this.ensure();
    this.wakeBlocked = true;
    try {
      fs.rmSync(this.wakePermit(), { force: true });
      const profile = readWakeProfile(value);
      if (value !== null && !profile) return false;
      const snapshot = Object.fromEntries(entries);
      if (value === null) delete snapshot[WAKE_KEY];
      else snapshot[WAKE_KEY] = value;
      this.replace(this.file(), JSON.stringify(snapshot));
      if (value === null) entries.delete(WAKE_KEY);
      else entries.set(WAKE_KEY, value);
      if (profile?.enabled) this.replace(this.wakePermit(), "1");
      this.wakeBlocked = false;
      return true;
    } catch {
      return false;
    }
  }

  /** value 가 null 이면 지운다. 바뀐 게 없으면 파일을 다시 쓰지 않는다. */
  set(key: string, value: string | null): void {
    if (key === WAKE_KEY) return; // 저장 결과가 필요한 별도 IPC만 허용
    if (typeof key !== "string" || key.length === 0 || key.length > RENDERER_STATE_KEY_MAX) return;
    if (key.startsWith(EDITOR_DRAFT_PREFIX)) {
      if (!isEditorDraftKey(key) || (value !== null && (typeof value !== "string" || value.length > MAX_EDITOR_DRAFT_CHARS))) return;
      const file = path.join(this.dir, "editor-drafts", key);
      try {
        if (value === null) fs.rmSync(file, { force: true });
        else this.replace(file, value);
      } catch (e) {
        console.error("[renderer-state] 초안 저장 실패:", e);
      }
      return;
    }
    if (value !== null && (typeof value !== "string" || value.length > RENDERER_STATE_VALUE_MAX)) return;
    const m = this.ensure();
    if (value === null ? !m.delete(key) : m.get(key) === value) return;
    if (value !== null) m.set(key, value);
    try {
      this.replace(this.file(), JSON.stringify(Object.fromEntries(m)));
    } catch (e) {
      console.error("[renderer-state] 저장 실패:", e);
    }
  }

  private replace(file: string, text: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
  }
}
