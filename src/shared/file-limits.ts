// 일반 파일·Git 비교에는 기존 한도를 적용한다. 큰 HTML은 원문을 편집기에 보내지 않고 미리보기만 제공한다.
export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_HTML_EDIT_BYTES = 4 * 1024 * 1024;
export const MAX_HTML_PREVIEW_BYTES = 16 * 1024 * 1024;

// 편집 한도까지 채운 파일에도 입력할 여유를 둔다. 초안은 JS 문자열 길이 기준이다.
export const MAX_EDITOR_DRAFT_CHARS = 8 * 1024 * 1024;
export const EDITOR_DRAFT_PREFIX = "editorDraft.";
export function isEditorDraftKey(key: string): boolean {
  return /^editorDraft\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(key);
}

export function isHtmlFile(path: string): boolean {
  return /\.(html?|xhtml)$/i.test(path);
}
