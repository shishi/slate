// @vitest-environment jsdom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { expect, test, vi } from "vitest";
import "../../test/setup";
import { RevisionHistoryPane } from "./revision-history-pane";

const row = (path = "a.html") => ({
  path,
  revision: "old",
  operationId: "save-1",
  kind: "save",
  actor: "user",
  client: "web",
  observedAt: "2026-10-02T10:00:00Z",
  available: true,
});
const current = { path: "a.html", revision: "now", content: "current text" };
const historical = {
  kind: "text" as const,
  revision: "old",
  size: 20,
  content: "<script>old text</script>",
};
const api = () => ({
  listRevisions: vi.fn().mockResolvedValue({ revisions: [row()] }),
  readRevision: vi.fn().mockResolvedValue(historical),
});

test("loads only when shown, compares escaped history to live text and confirms guarded restore", async () => {
  const remote = api();
  const onRestore = vi.fn().mockResolvedValue(undefined);
  const props = {
    api: remote,
    current,
    blockedReason: null,
    onRestore,
    onUndo: vi.fn(),
    refreshToken: 0,
  };
  const view = render(<RevisionHistoryPane {...props} visible={false} />);
  expect(remote.listRevisions).not.toHaveBeenCalled();
  view.rerender(<RevisionHistoryPane {...props} visible />);
  fireEvent.click(await screen.findByRole("button", { name: /user.*web/ }));
  await waitFor(() =>
    expect(
      screen.getByRole("region", { name: "履歴と現在の比較" }),
    ).toHaveTextContent("<script>old text</script>"),
  );
  expect(
    screen.getByRole("region", { name: "履歴と現在の比較" }),
  ).toHaveTextContent("current text");
  expect(document.querySelector("script")).toBeNull();
  expect(document.querySelectorAll('[contenteditable="true"]')).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "この版を復元" }));
  expect(onRestore).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "復元を実行" }));
  await waitFor(() => expect(onRestore).toHaveBeenCalledWith("old", current));
});

test("ignores stale history responses after switching files", async () => {
  let finish: (value: unknown) => void = () => {};
  let finishRead: (value: unknown) => void = () => {};
  const remote = api();
  remote.readRevision.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishRead = resolve;
      }),
  );
  remote.listRevisions.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  remote.listRevisions.mockResolvedValueOnce({ revisions: [row("b.html")] });
  const props = {
    api: remote,
    visible: true,
    blockedReason: null,
    onRestore: vi.fn(),
    onUndo: vi.fn(),
    refreshToken: 0,
  };
  const view = render(<RevisionHistoryPane {...props} current={current} />);
  view.rerender(
    <RevisionHistoryPane {...props} current={{ ...current, path: "b.html" }} />,
  );
  await screen.findByRole("button", { name: /user.*web/ });
  await act(async () => finish({ revisions: [{ ...row(), actor: "stale" }] }));
  expect(screen.queryByRole("button", { name: /stale/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /user.*web/ }));
  await waitFor(() =>
    expect(remote.readRevision).toHaveBeenCalledWith("b.html", "old"),
  );
  view.rerender(
    <RevisionHistoryPane {...props} current={{ ...current, path: "c.html" }} />,
  );
  await waitFor(() =>
    expect(remote.listRevisions).toHaveBeenCalledWith("c.html"),
  );
  await act(async () => finishRead(historical));
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(screen.queryByRole("region", { name: "履歴と現在の比較" })).toBeNull();
});

test("dirty/offline changes invalidate confirmation and a failed restore never claims success", async () => {
  const remote = api();
  const onRestore = vi.fn().mockRejectedValue(new Error("offline"));
  const props = {
    api: remote,
    visible: true,
    current,
    blockedReason: null,
    onRestore,
    onUndo: vi.fn(),
    refreshToken: 0,
  };
  const view = render(<RevisionHistoryPane {...props} />);
  fireEvent.click(await screen.findByRole("button", { name: /user.*web/ }));
  await screen.findByRole("button", { name: "この版を復元" });
  fireEvent.click(screen.getByRole("button", { name: "この版を復元" }));
  view.rerender(
    <RevisionHistoryPane
      {...props}
      current={{ ...current, content: "dirty" }}
      blockedReason="編集を保存してから復元してください。"
    />,
  );
  expect(screen.queryByRole("button", { name: "復元を実行" })).toBeNull();
  expect(screen.getByRole("button", { name: "この版を復元" })).toBeDisabled();
  expect(onRestore).not.toHaveBeenCalled();
  view.rerender(<RevisionHistoryPane {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "この版を復元" }));
  fireEvent.click(screen.getByRole("button", { name: "復元を実行" }));
  await screen.findByText(
    "履歴の操作に失敗しました。現在の内容を確認して再試行してください。",
  );
  expect(screen.queryByText("復元しました。")).toBeNull();
  view.rerender(
    <RevisionHistoryPane
      {...props}
      blockedReason="オフラインでは履歴を復元できません。"
    />,
  );
  expect(screen.getByRole("button", { name: "この版を復元" })).toBeDisabled();
});

test("names each kind of change and keeps an unknown kind readable", async () => {
  const remote = {
    ...api(),
    listRevisions: vi.fn().mockResolvedValue({
      revisions: ["create_file", "future_kind"].map((kind) => ({
        ...row(),
        kind,
        operationId: kind,
      })),
    }),
  };
  render(
    <RevisionHistoryPane
      api={remote}
      blockedReason={null}
      current={current}
      onRestore={vi.fn()}
      onUndo={vi.fn()}
      refreshToken={0}
      visible
    />,
  );
  expect(
    await screen.findByRole("button", { name: /future_kind/ }),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: /create_file/ })).toBeNull();
});
