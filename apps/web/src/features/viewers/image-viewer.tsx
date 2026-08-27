import { useState } from "react";

type Sizing = "fit" | "actual";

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
  const filename = path.split("/").at(-1) ?? "image";

  return (
    <section aria-label="画像ビューアー" className="media-viewer">
      <div aria-label="画像操作" className="viewer-toolbar" role="toolbar">
        <button
          onClick={() => {
            setSizing("actual");
            setScale((current) => Math.min(4, current + 0.25));
          }}
          type="button"
        >
          拡大
        </button>
        <button
          onClick={() => {
            setSizing("actual");
            setScale((current) => Math.max(0.25, current - 0.25));
          }}
          type="button"
        >
          縮小
        </button>
        <button
          onClick={() => {
            setSizing("actual");
            setScale(1);
          }}
          type="button"
        >
          実寸
        </button>
        <button
          onClick={() => {
            setSizing("fit");
            setScale(1);
          }}
          type="button"
        >
          画面に合わせる
        </button>
        <button
          onClick={() => setRotation((value) => value - 90)}
          type="button"
        >
          左回転
        </button>
        <button
          onClick={() => setRotation((value) => value + 90)}
          type="button"
        >
          右回転
        </button>
        <a download={filename} href={contentUrl}>
          ダウンロード
        </a>
      </div>
      <div className="image-stage">
        <img
          alt={path}
          data-sizing={sizing}
          src={contentUrl}
          style={{
            maxHeight: sizing === "fit" ? "calc(100vh - 10rem)" : "none",
            maxWidth: sizing === "fit" ? "100%" : "none",
            transform: `rotate(${rotation}deg) scale(${scale})`,
          }}
        />
      </div>
    </section>
  );
}
