const paths = {
  zoomIn: "M19 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0m-2 7 5 5M9 10h6M12 7v6",
  zoomOut: "M19 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0m-2 7 5 5M9 10h6",
  fit: "M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5M9 9h6v6H9Z",
  fullscreen: "M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5",
  rotateLeft: "M3 5v5h5M3 10a9 9 0 1 1 1 7",
  rotateRight: "M21 5v5h-5M21 10a9 9 0 1 0-1 7",
  previous: "m15 5-7 7 7 7",
  next: "m9 5 7 7-7 7",
  download: "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5",

  sync: "M20 7a9 9 0 0 0-15-2L2 8m0-5v5h5M4 17a9 9 0 0 0 15 2l3-3m0 5v-5h-5",
  search: "m21 21-5-5M19 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0",
  fileSearch:
    "M14 2H5v20h14V7ZM14 2v5h5M15 14a3 3 0 1 1-6 0 3 3 0 0 1 6 0m-1 2 3 3",
  newFile: "M14 2H5v20h14V7ZM14 2v5h5M9 14h6M12 11v6",
  activity: "M3 12h4l3-8 4 16 3-8h4",
  notification: "M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4",
  command: "m5 7 5 5-5 5M13 17h6",
  settings:
    "m9 3-1 3-3 1-2 3 2 2-1 3 3 2 3-1 2 2 3-2 1-3 3-1 2-3-2-2 1-3-3-2-3 1-2-2ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  leftPanel: "M3 4h18v16H3ZM9 4v16",
  rightPanel: "M3 4h18v16H3ZM15 4v16",
  pin: "m9 3 6 0-1 7 4 3v2H6v-2l4-3ZM12 15v6",
  close: "m6 6 12 12M6 18 18 6",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  outline: "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01",
  history: "M3 5v5h5M3 10a9 9 0 1 1 1 7M12 7v5l3 2",
  properties: "M4 5h16M4 12h16M4 19h16M8 3v4M16 10v4M10 17v4",
  link: "m10 13 4-4M8 16l-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m2 1 1-1a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0",
  attachment:
    "m8 12 7-7a4 4 0 0 1 6 6l-9 9a6 6 0 0 1-8-8l9-9M8 12a2 2 0 0 0 3 3l7-7",
  chevron: "m9 5 7 7-7 7",
} as const;

export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      className="ui-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
