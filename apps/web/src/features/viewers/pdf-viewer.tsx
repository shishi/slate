export function PdfViewer({
  contentUrl,
  path,
}: {
  contentUrl: string;
  path: string;
}) {
  const filename = path.split("/").at(-1) ?? "document.pdf";

  return (
    <section aria-label="PDFビューアー" className="media-viewer">
      <div className="viewer-toolbar">
        <a download={filename} href={contentUrl}>
          ダウンロード
        </a>
      </div>
      <object
        className="pdf-object"
        data={contentUrl}
        title={`${path} PDF`}
        type="application/pdf"
      >
        <p>
          PDFを表示できません。
          <a download={filename} href={contentUrl}>
            PDFをダウンロード
          </a>
        </p>
      </object>
    </section>
  );
}
