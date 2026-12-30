import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { basenameAny } from "@shared/any-path";

export function VideoPreview({ cwd, path, visible, onSize }: {
  cwd: string;
  path: string;
  visible: boolean;
  onSize: (size: number | null) => void;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLVideoElement>(null);
  const playback = useRef({ version: "", time: 0, volume: 1, muted: false, rate: 1 });
  const [error, setError] = useState<"missing" | "failed" | null>(null);

  // 숨은 탭은 재생 상태만 기억하고 디코더와 파일을 놓는다. 복귀할 때마다 현재 파일을 확인한다.
  useLayoutEffect(() => {
    const video = ref.current;
    onSize(null);
    if (!visible) {
      setError(null);
      return;
    }
    if (!video || error) return;
    let active = true;
    let url: string | undefined;
    let version: string;
    const fail = () => { if (active) setError("failed"); };
    const restore = () => {
      if (!video.videoWidth) return fail();
      const saved = playback.current;
      video.volume = saved.volume;
      video.muted = saved.muted;
      video.playbackRate = saved.rate;
      if (saved.version === version && saved.time > 0 && saved.time < video.duration) video.currentTime = saved.time;
    };
    video.addEventListener("error", fail);
    video.addEventListener("loadedmetadata", restore);
    void window.sudal.files.previewVideo(cwd, path).then(source => {
      if (source === "missing") {
        if (active) setError("missing");
        return;
      }
      if (!source) return fail();
      if (!active) return window.sudal.files.releaseVideoPreview(source.url);
      url = source.url;
      version = source.version;
      onSize(source.size);
      video.src = url;
    }).catch(fail);
    return () => {
      active = false;
      video.removeEventListener("error", fail);
      video.removeEventListener("loadedmetadata", restore);
      if (video.readyState >= video.HAVE_METADATA) {
        playback.current = { version, time: video.currentTime, volume: video.volume, muted: video.muted, rate: video.playbackRate };
      }
      video.pause();
      video.removeAttribute("src");
      video.load();
      if (url) window.sudal.files.releaseVideoPreview(url);
    };
  }, [cwd, path, visible, error, onSize]);

  if (!visible) return null;
  if (error) return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-5 text-center text-sm text-muted" data-video-error>
      <span role="alert">{error === "missing" ? t("panel.editor.noFile") : t("panel.editor.videoLoadFailed")}</span>
      <button className="rounded-md border border-line px-3 py-1 text-xs hover:bg-panel-2 hover:text-fg" onClick={() => setError(null)}>
        {t("common.refresh")}
      </button>
    </div>
  );
  return (
    <video ref={ref} controls playsInline preload="metadata" controlsList="nodownload noremoteplayback"
      disablePictureInPicture aria-label={basenameAny(path)} className="h-full w-full bg-black object-contain" data-video-preview />
  );
}
