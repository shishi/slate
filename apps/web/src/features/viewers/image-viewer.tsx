import {
  type ComponentProps,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Icon } from "../../ui/icon";
import { messages } from "../../ui/messages";
import type { WorkspaceCommand } from "../workspace/command-switcher";
import { DownloadLink } from "./media-viewer";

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
  onCommandsChange,
}: {
  contentUrl: string;
  path: string;
  onCommandsChange?: (commands: WorkspaceCommand[]) => void;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [scale, setScale] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [sizing, setSizing] = useState<Sizing>("fit");
  const [panning, setPanning] = useState(false);
  const [naturalSize, setNaturalSize] = useState<NaturalSize | null>(null);
  const [stageSize, setStageSize] = useState<NaturalSize | null>(null);
  const [fullscreenError, setFullscreenError] = useState<string | null>(null);
  const stageRef = useRef<HTMLElement>(null);
  const zoomRef = useRef({ sizing, displayScale: 1, minimumScale: 0.25 });
  const commands = useMemo<
    Array<WorkspaceCommand & { icon?: ComponentProps<typeof Icon>["name"] }>
  >(
    () => [
      {
        id: "viewer:image-zoom-in",
        label: messages.image.zoomIn,
        icon: "zoomIn",
        detail: path,
        run: () => {
          setSizing("actual");
          setScale((current) =>
            Math.min(
              4,
              (zoomRef.current.sizing === "fit"
                ? zoomRef.current.displayScale
                : current) + 0.25,
            ),
          );
        },
      },
      {
        id: "viewer:image-zoom-out",
        label: messages.image.zoomOut,
        icon: "zoomOut",
        detail: path,
        run: () => {
          setSizing("actual");
          setScale((current) => {
            const displayed =
              zoomRef.current.sizing === "fit"
                ? zoomRef.current.displayScale
                : current;
            return Math.min(
              displayed,
              Math.max(zoomRef.current.minimumScale, displayed - 0.25),
            );
          });
        },
      },
      {
        id: "viewer:image-actual",
        label: messages.image.actualSize,
        detail: path,
        run: () => {
          setSizing("actual");
          setScale(1);
        },
      },
      {
        id: "viewer:image-fit",
        label: messages.image.fit,
        icon: "fit",
        detail: path,
        run: () => {
          setSizing("fit");
          setScale(1);
        },
      },
      {
        id: "viewer:image-rotate-left",
        label: messages.image.rotateLeft,
        icon: "rotateLeft",
        detail: path,
        run: () => setRotation((value) => value - 90),
      },
      {
        id: "viewer:image-rotate-right",
        label: messages.image.rotateRight,
        icon: "rotateRight",
        detail: path,
        run: () => setRotation((value) => value + 90),
      },
      {
        id: "viewer:image-fullscreen",
        label: messages.image.fullscreen,
        icon: "fullscreen",
        detail: path,
        run: () => {
          setFullscreenError(null);
          const request = stageRef.current?.requestFullscreen;
          if (!request || !stageRef.current) {
            setFullscreenError(messages.image.fullscreenFailed);
            return;
          }
          void request
            .call(stageRef.current)
            .catch(() => setFullscreenError(messages.image.fullscreenFailed));
        },
      },
    ],
    [path],
  );
  useEffect(() => {
    onCommandsChange?.(commands);
    return () => onCommandsChange?.([]);
  }, [commands, onCommandsChange]);
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      setStageSize({
        height: entry.contentRect.height,
        width: entry.contentRect.width,
      });
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);
  const panRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
  } | null>(null);
  const quarterTurn = normalizedRotation(rotation);
  const swapped = quarterTurn === 90 || quarterTurn === 270;
  const fitScale =
    naturalSize && stageSize
      ? Math.min(
          1,
          stageSize.width / (swapped ? naturalSize.height : naturalSize.width),
          stageSize.height / (swapped ? naturalSize.width : naturalSize.height),
        )
      : 1;
  const displayScale = sizing === "fit" ? fitScale : scale;
  useLayoutEffect(() => {
    zoomRef.current = {
      sizing,
      displayScale,
      minimumScale: Math.min(0.25, fitScale / 2),
    };
  }, [sizing, displayScale, fitScale]);
  const scaledWidth = (naturalSize?.width ?? 0) * displayScale;
  const scaledHeight = (naturalSize?.height ?? 0) * displayScale;
  const useLayoutSizing =
    naturalSize !== null && (sizing === "actual" || stageSize !== null);
  const canvasWidth = swapped ? scaledHeight : scaledWidth;
  const canvasHeight = swapped ? scaledWidth : scaledHeight;
  const stopPanning = (stage: HTMLElement, pointerId: number) => {
    const pan = panRef.current;
    if (!pan || pan.pointerId !== pointerId) return;
    stage.releasePointerCapture?.(pointerId);
    panRef.current = null;
    setPanning(false);
  };

  return (
    <section aria-label={messages.image.title} className="media-viewer">
      <div
        aria-label={messages.image.toolbar}
        className="viewer-toolbar"
        role="toolbar"
      >
        {commands.map(({ id, label, icon, run }) => (
          <button
            key={id}
            className={icon ? "icon-button" : undefined}
            title={icon ? label : undefined}
            aria-label={icon ? label : undefined}
            onClick={run}
            type="button"
          >
            {icon ? <Icon name={icon} /> : label}
          </button>
        ))}
        <DownloadLink
          className="icon-button"
          path={path}
          contentUrl={contentUrl}
        >
          <Icon name="download" />
        </DownloadLink>
        {fullscreenError ? <span role="alert">{fullscreenError}</span> : null}
      </div>
      {failedUrl === contentUrl ? (
        <p role="alert">{messages.image.loadFailed}</p>
      ) : null}
      <figure
        aria-label={messages.image.stage}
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
              onError={() => setFailedUrl(contentUrl)}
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
            onError={() => setFailedUrl(contentUrl)}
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
