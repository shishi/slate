import { useRef, useState } from "react";
import { ja } from "../../ui/ja";

type Sizing = "fit" | "actual";
type NaturalSize = { height: number; width: number };

function normalizedRotation(rotation: number): 0 | 90 | 180 | 270 {
  return (((rotation % 360) + 360) % 360) as 0 | 90 | 180 | 270;
}

function positionedRotation(
  rotation: 0 | 90 | 180 | 270,
  width: number,
  height: number,
): string {
  switch (rotation) {
    case 90:
      return `translateX(${height}px) rotate(90deg)`;
    case 180:
      return `translate(${width}px, ${height}px) rotate(180deg)`;
    case 270:
      return `translateY(${width}px) rotate(270deg)`;
    default:
      return "translate(0px, 0px) rotate(0deg)";
  }
}

export function ImageViewer({
  contentUrl,
  path,
}: {
  contentUrl: string;
  path: string;
}) {
  const [scale, setScale] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [sizing, setSizing] = useState<Sizing>("fit");
  const [panning, setPanning] = useState(false);
  const [naturalSize, setNaturalSize] = useState<NaturalSize | null>(null);
  const [fullscreenError, setFullscreenError] = useState<string | null>(null);
  const stageRef = useRef<HTMLElement>(null);
  const panRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
  } | null>(null);
  const filename = path.split("/").at(-1) ?? "image";
  const quarterTurn = normalizedRotation(rotation);
  const scaledWidth = (naturalSize?.width ?? 0) * scale;
  const scaledHeight = (naturalSize?.height ?? 0) * scale;
  const useLayoutSizing = sizing === "actual" && naturalSize !== null;
  const canvasWidth =
    quarterTurn === 90 || quarterTurn === 270 ? scaledHeight : scaledWidth;
  const canvasHeight =
    quarterTurn === 90 || quarterTurn === 270 ? scaledWidth : scaledHeight;
  const stopPanning = (stage: HTMLElement, pointerId: number) => {
    const pan = panRef.current;
    if (!pan || pan.pointerId !== pointerId) return;
    stage.releasePointerCapture?.(pointerId);
    panRef.current = null;
    setPanning(false);
  };

  return (
    <section aria-label={ja.image.title} className="media-viewer">
      <div
        aria-label={ja.image.toolbar}
        className="viewer-toolbar"
        role="toolbar"
      >
        <button
          onClick={() => {
            setSizing("actual");
            setScale((current) => Math.min(4, current + 0.25));
          }}
          type="button"
        >
          {ja.image.zoomIn}
        </button>
        <button
          onClick={() => {
            setSizing("actual");
            setScale((current) => Math.max(0.25, current - 0.25));
          }}
          type="button"
        >
          {ja.image.zoomOut}
        </button>
        <button
          onClick={() => {
            setSizing("actual");
            setScale(1);
          }}
          type="button"
        >
          {ja.image.actualSize}
        </button>
        <button
          onClick={() => {
            setSizing("fit");
            setScale(1);
          }}
          type="button"
        >
          {ja.image.fit}
        </button>
        <button
          onClick={() => setRotation((value) => value - 90)}
          type="button"
        >
          {ja.image.rotateLeft}
        </button>
        <button
          onClick={() => setRotation((value) => value + 90)}
          type="button"
        >
          {ja.image.rotateRight}
        </button>
        <button
          onClick={() => {
            setFullscreenError(null);
            const request = stageRef.current?.requestFullscreen;
            if (!request || !stageRef.current) {
              setFullscreenError(ja.image.fullscreenFailed);
              return;
            }
            void request
              .call(stageRef.current)
              .catch(() => setFullscreenError(ja.image.fullscreenFailed));
          }}
          type="button"
        >
          {ja.image.fullscreen}
        </button>
        <a download={filename} href={contentUrl}>
          {ja.common.download}
        </a>
        {fullscreenError ? <span role="alert">{fullscreenError}</span> : null}
      </div>
      <figure
        aria-label={ja.image.stage}
        className="image-stage"
        data-panning={panning}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          panRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            scrollLeft: event.currentTarget.scrollLeft,
            scrollTop: event.currentTarget.scrollTop,
          };
          event.currentTarget.setPointerCapture?.(event.pointerId);
          setPanning(true);
        }}
        onPointerMove={(event) => {
          const pan = panRef.current;
          if (!pan || pan.pointerId !== event.pointerId) return;
          event.currentTarget.scrollLeft =
            pan.scrollLeft + pan.startX - event.clientX;
          event.currentTarget.scrollTop =
            pan.scrollTop + pan.startY - event.clientY;
        }}
        onPointerCancel={(event) =>
          stopPanning(event.currentTarget, event.pointerId)
        }
        onPointerUp={(event) =>
          stopPanning(event.currentTarget, event.pointerId)
        }
        ref={stageRef}
      >
        {useLayoutSizing ? (
          <div
            className="image-canvas"
            style={{ height: canvasHeight, width: canvasWidth }}
          >
            <img
              alt={path}
              data-sizing={sizing}
              draggable={false}
              onLoad={(event) =>
                setNaturalSize({
                  height: event.currentTarget.naturalHeight,
                  width: event.currentTarget.naturalWidth,
                })
              }
              src={contentUrl}
              style={{
                height: scaledHeight,
                maxHeight: "none",
                maxWidth: "none",
                transform: positionedRotation(
                  quarterTurn,
                  scaledWidth,
                  scaledHeight,
                ),
                width: scaledWidth,
              }}
            />
          </div>
        ) : (
          <img
            alt={path}
            data-sizing={sizing}
            draggable={false}
            onLoad={(event) =>
              setNaturalSize({
                height: event.currentTarget.naturalHeight,
                width: event.currentTarget.naturalWidth,
              })
            }
            src={contentUrl}
            style={{
              maxHeight: "calc(100vh - 10rem)",
              maxWidth: "100%",
              transform: `rotate(${rotation}deg) scale(1)`,
            }}
          />
        )}
      </figure>
    </section>
  );
}
