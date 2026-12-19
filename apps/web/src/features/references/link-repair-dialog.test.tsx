// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import type { DocumentLink } from "../../api/generated";
import "../../test/setup";
import { LinkRepairDialog } from "./link-repair-dialog";

const link = (
  kind: DocumentLink["kind"],
  occurrences: number,
): DocumentLink => ({
  sourcePath: "source.md",
  rawTarget: "old.md",
  kind,
  occurrences,
});

test("counts every link from one document together", async () => {
  HTMLDialogElement.prototype.showModal = vi.fn();
  render(
    <LinkRepairDialog
      applyRepair={vi.fn()}
      blockedReason={null}
      findCandidates={async () => ({
        targets: [
          {
            oldPath: "old.md",
            references: [link("wiki", 1), link("markdown", 2)],
            candidates: [],
          },
        ],
      })}
      onClose={vi.fn()}
      previewRepair={vi.fn()}
    />,
  );
  expect(await screen.findByText("source.md (3 箇所)")).toBeInTheDocument();
});
