export const CHAT_ATTACHMENT_SCHEME = "sudal-attachment";
export const CHAT_ATTACHMENT_URL = `${CHAT_ATTACHMENT_SCHEME}://local/`;

export type ChatHistoryImage = { dataUrl: string } | { attachment: string };

// References are portable, with a tab ID and one filename separated by "/".
export const CHAT_ATTACHMENT_REF = /^([a-z0-9_-]{1,128})\/([a-z0-9_-]{1,128}\.(png|jpg|webp))$/i;

export function chatHistoryImageSrc(image: ChatHistoryImage): string | undefined {
  if ("attachment" in image) {
    return CHAT_ATTACHMENT_REF.test(image.attachment) ? CHAT_ATTACHMENT_URL + image.attachment : undefined;
  }
  return /^data:image\/(?:png|jpeg|webp);base64,/i.test(image.dataUrl) ? image.dataUrl : undefined;
}
