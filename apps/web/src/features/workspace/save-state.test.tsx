import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { SaveState } from "./save-state";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

test("keeps normal saving transitions silent and exposes details on request", () => {
  const view = render(<SaveState status="synced" />);
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
  expect(screen.getByText("同期済み")).not.toBeVisible();
  view.rerender(<SaveState status="pending" draftStatus="draft_saving" />);
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
  view.rerender(<SaveState status="saving" draftStatus="draft_saved" />);
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
  view.rerender(<SaveState status="synced" />);
  fireEvent.click(screen.getByLabelText(/現在の文書の保存状態/));
  expect(screen.getByText("同期済み")).toBeVisible();
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
});

test("warns about sustained pending work without restarting on saving transitions", () => {
  vi.useFakeTimers();
  const view = render(<SaveState status="pending" draftStatus="draft_saved" />);
  act(() => vi.advanceTimersByTime(2_000));
  view.rerender(<SaveState status="saving" draftStatus="draft_saved" />);
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
  act(() => vi.advanceTimersByTime(3_000));
  expect(screen.getByRole("status")).toHaveTextContent("未同期");
  view.rerender(<SaveState status="synced" pendingConfirmation />);
  expect(screen.getByRole("status")).toHaveTextContent("未同期");
  view.rerender(<SaveState status="synced" />);
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
});

test("distinguishes offline retained content from confirmed server saves", () => {
  const view = render(<SaveState status="synced" online={false} />);
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
  view.rerender(
    <SaveState status="synced" online={false} pendingConfirmation />,
  );
  expect(screen.getByRole("status")).toHaveTextContent("未同期");
  fireEvent.click(screen.getByLabelText(/現在の文書の保存状態/));
  expect(screen.getByText("この端末に保存済み・未同期")).toBeVisible();
  view.rerender(<SaveState status="synced" online={false} />);
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
});

test.each([
  ["quota_error", "容量エラー"],
  ["draft_error", "下書き保存エラー"],
  ["stale_path_error", "移動前の編集を復旧用に保持しました"],
] as const)("keeps %s visible until resolved", (draftStatus, label) => {
  const view = render(<SaveState status="synced" draftStatus={draftStatus} />);
  expect(screen.getByRole("status")).toHaveTextContent(label);
  view.rerender(<SaveState status="synced" />);
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
});

test.each(["conflict", "error"] as const)("keeps %s visible", (status) => {
  render(<SaveState status={status} />);
  expect(screen.getByRole("status")).toHaveTextContent(
    status === "conflict" ? "競合" : "保存エラー",
  );
});

test("keeps continuous editing quiet while server saves keep advancing", () => {
  vi.useFakeTimers();
  const view = render(<SaveState status="pending" confirmedRevision="r1" />);
  for (const revision of ["r2", "r3", "r4"]) {
    act(() => vi.advanceTimersByTime(2_000));
    view.rerender(<SaveState status="saving" confirmedRevision={revision} />);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  }
});

test("retains a queued document warning after delayed Vault synchronization fails", () => {
  const view = render(
    <SaveState status="synced" pendingConfirmation queuedSaveFailed />,
  );
  expect(screen.getByRole("status")).toHaveTextContent("保存エラー");
  fireEvent.click(screen.getByLabelText(/現在の文書の保存状態/));
  expect(screen.getByText("この端末に保存済み・未同期")).toBeVisible();
  expect(screen.getByText(/サーバーへの保存に失敗/)).toBeVisible();
  view.rerender(
    <SaveState status="synced" pendingConfirmation queuedSaveFailed={false} />,
  );
  expect(screen.getByRole("status")).toHaveTextContent("保存エラー");
  view.rerender(<SaveState status="synced" />);
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
});

test("does not attribute another document's synchronization error to a confirmed document", () => {
  render(<SaveState status="synced" queuedSaveFailed />);
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
});

test("keeps a stable warning live region and describes the warning at its control", () => {
  const view = render(<SaveState status="synced" />);
  const region = screen.getByRole("status");
  expect(region).toBeEmptyDOMElement();
  view.rerender(<SaveState status="error" />);
  expect(screen.getByRole("status")).toBe(region);
  expect(screen.getByLabelText(/現在の文書の保存状態/)).toHaveAccessibleName(
    "現在の文書の保存状態: 保存エラー",
  );
});

test("does not claim the latest edit is durable from an earlier draft status", () => {
  render(<SaveState status="pending" draftStatus="draft_saved" />);
  expect(screen.getByText("保存待ち")).not.toBeVisible();
  expect(screen.queryByText("この端末に保存済み・未同期")).toBeNull();
});
