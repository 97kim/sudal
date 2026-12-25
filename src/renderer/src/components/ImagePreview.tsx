import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Icon } from "./Icon";

const PADDING = 16;
const MAX_SCALE = 16;
const STEPS = [0.01, 0.02, 0.05, 0.1, 0.125, 0.16, 0.2, 0.25, 0.33, 0.4, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5, 2, 3, 4, 6, 8, 12, MAX_SCALE];
const button = "flex size-6 items-center justify-center rounded text-muted hover:bg-panel-2 hover:text-fg disabled:opacity-30";

// 핀치로 얻은 124.999…%가 125%로 보이면 +를 눌렀을 때 바로 150%로 이동한다.
function percent(scale: number) {
  return Number((scale * 100).toFixed(scale < 0.25 ? 1 : 0));
}

export function ImagePreview({ src, mime, size }: { src: string; mime: string; size: number }) {
  const { t } = useTranslation();
  const viewport = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [area, setArea] = useState({ w: 0, h: 0 });
  const [manual, setManual] = useState<number | null>(null);
  const anchor = useRef<{ x: number; y: number; u: number; v: number } | null>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const kb = size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1024 / 1024).toFixed(2)} MB`;

  useLayoutEffect(() => {
    const box = viewport.current!;
    const measure = () => {
      // 맞춤 상태에서는 스크롤바가 사라지므로 현재 스크롤바 폭을 빼지 않는다. 숨은 탭은 무시한다.
      const bounds = box.getBoundingClientRect();
      const w = Math.floor(bounds.width);
      const h = Math.floor(bounds.height);
      if (w && h) setArea(prev => prev.w === w && prev.h === h ? prev : { w, h });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box, { box: "border-box" });
    return () => observer.disconnect();
  }, []);

  const availableW = Math.max(1, area.w - 2 * PADDING);
  const availableH = Math.max(1, area.h - 2 * PADDING);
  const fit = dims ? Math.min(1, availableW / dims.w, availableH / dims.h) : 1;
  const min = Math.min(STEPS[0], fit);
  const scale = manual ?? fit;
  const pan = !!dims && (dims.w * scale > availableW + 0.5 || dims.h * scale > availableH + 0.5);

  // 확대 전 포인터(버튼은 화면 중앙)가 가리킨 지점을 이미지 안의 비율로 기억한다.
  const zoom = (change: (from: number) => number, point?: { clientX: number; clientY: number }) => {
    const box = viewport.current;
    const rect = image.current?.getBoundingClientRect();
    if (!box || !rect?.width || !rect.height) return;
    const bounds = box.getBoundingClientRect();
    const x = point && point.clientX >= rect.left && point.clientX <= rect.right ? point.clientX : bounds.left + box.clientWidth / 2;
    const y = point && point.clientY >= rect.top && point.clientY <= rect.bottom ? point.clientY : bounds.top + box.clientHeight / 2;
    anchor.current = { x, y, u: (x - rect.left) / rect.width, v: (y - rect.top) / rect.height };
    setManual(prev => Math.max(min, Math.min(MAX_SCALE, change(prev ?? fit))));
  };

  useLayoutEffect(() => {
    const a = anchor.current;
    anchor.current = null;
    const box = viewport.current;
    const rect = image.current?.getBoundingClientRect();
    if (!box || !rect || !a || manual === null) return;
    box.scrollBy(rect.left + rect.width * a.u - a.x, rect.top + rect.height * a.v - a.y);
  }, [manual]);

  const wheel = useEffectEvent((e: WheelEvent) => {
    if (!dims || !e.deltaY || (!e.ctrlKey && Math.abs(e.deltaX) > Math.abs(e.deltaY))) return;
    e.preventDefault();
    // Chromium은 핀치를 Ctrl+휠로 전달한다. 실제 Ctrl+휠 한 칸에 배율이 두 배로 뛰지 않게 제한한다.
    const dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? viewport.current!.clientHeight : 1);
    const pinch = e.ctrlKey && e.deltaMode === 0;
    const limit = pinch ? 0.24 : 0.7;
    const factor = Math.exp(Math.max(-limit, Math.min(limit, -dy * (pinch ? 0.01 : 0.002))));
    zoom(from => from * factor, e);
  });
  useEffect(() => {
    const box = viewport.current!;
    box.addEventListener("wheel", wheel, { passive: false });
    return () => box.removeEventListener("wheel", wheel);
  }, []);

  const zoomIn = () => zoom(from => STEPS.find(step => percent(step) > percent(from)) ?? MAX_SCALE);
  const zoomOut = () => zoom(from => STEPS.findLast(step => percent(step) < percent(from)) ?? min);
  const toggleFit = (point?: { clientX: number; clientY: number }) => {
    if (manual !== null) setManual(null);
    else if (fit < 1) zoom(() => 1, point);
  };

  return (
    <div className="flex h-full min-h-0 flex-col" data-image-preview
      onKeyDown={e => {
        if (!dims || e.metaKey || e.ctrlKey || e.altKey) return;
        if (e.key === "+" || e.key === "=") zoomIn();
        else if (e.key === "-") zoomOut();
        else if (e.key === "0") zoom(() => 1);
        else return;
        e.preventDefault();
        viewport.current?.focus({ preventScroll: true });
      }}
    >
      <div className="@container flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3 py-1 text-[11px] text-muted">
        <div className="mono flex items-center gap-2 whitespace-nowrap" title={mime}>
          <span className="hidden @[440px]:inline">{mime}</span>
          {dims && <span data-image-dims>{dims.w} × {dims.h}</span>}
          <span>{kb}</span>
        </div>
        <div className="ml-auto flex items-center gap-1"
          onClick={e => {
            if (e.detail && (e.target as Element).closest("button")) viewport.current?.focus({ preventScroll: true });
          }}
        >
          <div className="flex items-center rounded-md border border-line">
            <button className={button} disabled={!dims || percent(scale) <= percent(min)} onClick={zoomOut}
              title={t("panel.editor.imageZoomOut")} aria-label={t("panel.editor.imageZoomOut")} data-image-zoom-out>
              <Icon name="minus" />
            </button>
            <button className="min-w-[48px] rounded py-0.5 tabular-nums text-fg hover:bg-panel-2" disabled={!dims}
              title={t("panel.editor.actualSize")} onClick={() => zoom(() => 1)} data-image-zoom>
              {dims ? `${percent(scale)}%` : "—"}
            </button>
            <button className={button} disabled={!dims || percent(scale) >= percent(MAX_SCALE)} onClick={zoomIn}
              title={t("panel.editor.imageZoomIn")} aria-label={t("panel.editor.imageZoomIn")} data-image-zoom-in>
              <Icon name="plus" />
            </button>
          </div>
          <button className="h-6 whitespace-nowrap rounded-md border border-line px-2 hover:bg-panel-2 hover:text-fg disabled:opacity-30"
            onClick={() => toggleFit()} disabled={!dims || (manual === null && fit === 1)} data-image-fit>
            {manual === null ? t("panel.editor.actualSize") : t("panel.editor.fitToScreen")}
          </button>
        </div>
      </div>
      <div
        ref={viewport}
        data-image-viewport
        tabIndex={0}
        role="group"
        aria-label={t("panel.editor.imageZoomHint")}
        className="min-h-0 flex-1 overflow-auto overscroll-contain"
        style={{
          backgroundImage:
            "linear-gradient(45deg, var(--color-line) 25%, transparent 25%), linear-gradient(-45deg, var(--color-line) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, var(--color-line) 75%), linear-gradient(-45deg, transparent 75%, var(--color-line) 75%)",
          backgroundSize: "16px 16px",
          backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0",
        }}
      >
        <div className="flex min-h-full w-max min-w-full" style={{ padding: PADDING }}>
          {failed ? (
            <span role="status" className="m-auto text-xs text-muted">{t("panel.editor.imageLoadFailed")}</span>
          ) : <img
            ref={image}
            src={src}
            alt=""
            draggable={false}
            onLoad={({ currentTarget: img }) => {
              if (img.naturalWidth && img.naturalHeight) setDims({ w: img.naturalWidth, h: img.naturalHeight });
              else setFailed(true);
            }}
            onError={() => setFailed(true)}
            className={`m-auto max-w-none shrink-0 touch-none ${pan ? "cursor-grab active:cursor-grabbing" : ""}`}
            style={dims ? { width: dims.w * scale, height: dims.h * scale } : { visibility: "hidden" }}
            onDoubleClick={toggleFit}
            onPointerDown={e => {
              const box = viewport.current;
              if (!pan || !box || e.button !== 0 || !e.isPrimary) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
            }}
            onPointerMove={e => {
              const start = drag.current;
              if (start?.id !== e.pointerId) return;
              viewport.current?.scrollBy(start.x - e.clientX, start.y - e.clientY);
              start.x = e.clientX;
              start.y = e.clientY;
            }}
            onLostPointerCapture={() => { drag.current = null; }}
          />}
        </div>
      </div>
    </div>
  );
}
