// @vitest-environment jsdom

import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import "../../test/setup";
import {
  MAX_MERMAID_SOURCE_LENGTH,
  MAX_MERMAID_SYNTAX_SEGMENTS,
  MermaidDiagram,
  validatedMermaidSvg,
} from "./mermaid-diagram";

const mermaid = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(),
}));

vi.mock("mermaid", () => ({ default: mermaid }));

describe("validatedMermaidSvg", () => {
  test("keeps inert SVG with local marker references", () => {
    expect(
      validatedMermaidSvg(
        '<svg xmlns="http://www.w3.org/2000/svg"><defs><marker id="arrow"/></defs><style>.edge{marker-end:url(#arrow)}</style><path class="edge" marker-end="url(#arrow)"/></svg>',
      ),
    ).toContain("url(#arrow)");
  });

  test.each([
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject>HTML</foreignObject></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.com/x.png"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><path filter="url(https://example.com/filter.svg#x)"/></svg>',
    String.raw`<svg xmlns="http://www.w3.org/2000/svg"><style>.x{fill:u\72 l(https://example.com/a.svg)}</style><path class="x"/></svg>`,
    '<svg xmlns="http://www.w3.org/2000/svg"><style>@import "https://example.com/x.css"</style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><use href="#x"><animate attributeName="href" values="#x;https://example.com/smil.svg#x"/></use></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><path onclick="alert(1)"/></svg>',
  ])("rejects active or resource-loading SVG: %s", (svg) => {
    expect(() => validatedMermaidSvg(svg)).toThrow("unsafe Mermaid SVG");
  });
});

describe("MermaidDiagram", () => {
  beforeEach(() => {
    mermaid.initialize.mockClear();
    mermaid.render.mockReset();
    mermaid.render.mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" role="img"><text>Rendered graph</text></svg>',
    });
  });

  test("renders a diagram with locked-down Mermaid configuration", async () => {
    render(<MermaidDiagram source={"graph TD\nA --> B"} />);

    expect(screen.getByRole("status")).toHaveTextContent("Mermaidを描画中");
    const diagram = await screen.findByRole("img");
    expect(diagram.shadowRoot?.textContent).toContain("Rendered graph");
    expect(mermaid.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        htmlLabels: false,
        maxEdges: 500,
        maxTextSize: MAX_MERMAID_SOURCE_LENGTH,
        securityLevel: "strict",
        startOnLoad: false,
        theme: "dark",
      }),
    );
    expect(mermaid.render).toHaveBeenCalledWith(
      expect.stringMatching(/^slate-mermaid-/),
      "graph TD\nA --> B",
    );
  });

  test("reports parser and output-policy errors without retaining unsafe SVG", async () => {
    mermaid.render.mockResolvedValueOnce({
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.com/x.png"/></svg>',
    });
    const { container, rerender } = render(
      <MermaidDiagram source={"graph TD\nA --> B"} />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Mermaidを描画できません",
    );
    expect(container.querySelector("svg,image")).toBeNull();

    mermaid.render.mockRejectedValueOnce(new Error("Parse error"));
    rerender(<MermaidDiagram source={"not a diagram"} />);
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Parse error"),
    );
  });

  test("rejects oversized diagrams before loading the renderer", async () => {
    render(
      <MermaidDiagram source={"x".repeat(MAX_MERMAID_SOURCE_LENGTH + 1)} />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      `${MAX_MERMAID_SOURCE_LENGTH.toLocaleString()} 文字`,
    );
    expect(mermaid.render).not.toHaveBeenCalled();
  });

  test("rejects resource-loading source before invoking Mermaid", async () => {
    render(
      <MermaidDiagram
        source={
          'flowchart LR\nA@{ img: "https://example.com/tracker.png", label: "Track" }'
        }
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("外部リソース");
    expect(mermaid.render).not.toHaveBeenCalled();
  });

  test("rejects too many statements across diagram types", async () => {
    const source = [
      "sequenceDiagram",
      ...Array.from(
        { length: MAX_MERMAID_SYNTAX_SEGMENTS },
        (_, index) => `A->>B: message ${index + 1}`,
      ),
    ].join("\n");

    render(<MermaidDiagram source={source} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      `${MAX_MERMAID_SYNTAX_SEGMENTS.toLocaleString()} 構文要素`,
    );
    expect(mermaid.render).not.toHaveBeenCalled();
  });

  test("counts CR-only line endings toward the syntax limit", async () => {
    const source = [
      "sequenceDiagram",
      ...Array.from(
        { length: MAX_MERMAID_SYNTAX_SEGMENTS },
        (_, index) => `A->>B: message ${index + 1}`,
      ),
    ].join("\r");

    render(<MermaidDiagram source={source} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      `${MAX_MERMAID_SYNTAX_SEGMENTS.toLocaleString()} 構文要素`,
    );
    expect(mermaid.render).not.toHaveBeenCalled();
  });

  test("skips superseded queued renders", async () => {
    let finishFirstRender!: (value: { svg: string }) => void;
    mermaid.render.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirstRender = resolve;
        }),
    );
    const { rerender } = render(<MermaidDiagram source={"graph TD\nA-->B"} />);
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(1));

    rerender(<MermaidDiagram source={"graph TD\nA-->C"} />);
    rerender(<MermaidDiagram source={"graph TD\nA-->D"} />);
    finishFirstRender({
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>Old graph</text></svg>',
    });

    const diagram = await screen.findByRole("img");
    await waitFor(() =>
      expect(diagram.shadowRoot?.textContent).toContain("Rendered graph"),
    );
    expect(mermaid.render).toHaveBeenCalledTimes(2);
    expect(mermaid.render.mock.calls.map((call) => call[1])).toEqual([
      "graph TD\nA-->B",
      "graph TD\nA-->D",
    ]);
  });
});
