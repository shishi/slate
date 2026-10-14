// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import "../../test/setup";
import type { WorkspaceCommand } from "./command-switcher";
import { SharedAttachments } from "./shared-attachments";

afterEach(() => vi.unstubAllGlobals());

test("opens the shared inbox without consuming files and unregisters when empty or unmounted", async () => {
  const cache = {
    keys: vi
      .fn()
      .mockResolvedValue([{ url: "https://slate.test/shared/image.png" }]),
    match: vi.fn().mockResolvedValue({
      headers: new Headers({ "X-Slate-File-Name": "image.png" }),
    }),
    delete: vi.fn(),
  };
  vi.stubGlobal("caches", {
    has: vi.fn().mockResolvedValue(true),
    open: vi.fn().mockResolvedValue(cache),
  });
  const onAttach = vi.fn();
  const onCommandsChange = vi.fn<(commands: WorkspaceCommand[]) => void>();
  const { rerender, unmount } = render(
    <SharedAttachments
      canAttach={false}
      onAttach={onAttach}
      onCommandsChange={onCommandsChange}
    />,
  );
  const inbox = await screen.findByRole("region", {
    name: "共有されたファイル",
  });
  const scrollIntoView = vi.fn();
  inbox.scrollIntoView = scrollIntoView;
  await waitFor(() =>
    expect(onCommandsChange.mock.lastCall?.[0][0]?.id).toBe(
      "shared:show-inbox",
    ),
  );
  const command = onCommandsChange.mock.lastCall?.[0][0];
  if (!command) throw new Error("Shared inbox command is missing");
  act(() => command.run());
  await waitFor(() => expect(inbox).toHaveFocus());
  expect(scrollIntoView).toHaveBeenCalled();
  expect(onAttach).not.toHaveBeenCalled();
  expect(cache.delete).not.toHaveBeenCalled();
  const calls = onCommandsChange.mock.calls.length;
  rerender(
    <SharedAttachments
      canAttach
      onAttach={vi.fn()}
      onCommandsChange={onCommandsChange}
    />,
  );
  expect(onCommandsChange).toHaveBeenCalledTimes(calls);

  cache.keys.mockResolvedValue([]);
  fireEvent(window, new Event("focus"));
  await waitFor(() => expect(onCommandsChange).toHaveBeenLastCalledWith([]));
  expect(
    screen.queryByRole("region", { name: "共有されたファイル" }),
  ).toBeNull();
  cache.keys.mockResolvedValue([
    { url: "https://slate.test/shared/image.png" },
  ]);
  fireEvent(window, new Event("focus"));
  await waitFor(() =>
    expect(onCommandsChange.mock.lastCall?.[0][0]?.id).toBe(
      "shared:show-inbox",
    ),
  );
  unmount();
  expect(onCommandsChange).toHaveBeenLastCalledWith([]);
});
