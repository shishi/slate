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
import {
  type SharedAttachmentContext,
  SharedAttachments,
} from "./shared-attachments";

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

test("refreshes consumed shares and releases pending feedback without starting a second consumer", async () => {
  const entries = new Map(
    ["資料.txt", "second.bin"].map((name) => [
      `https://slate.test/shared/${name}`,
      new Response(name, {
        headers: { "X-Slate-File-Name": encodeURIComponent(name) },
      }),
    ]),
  );
  const cache = {
    keys: async () => [...entries.keys()].map((url) => ({ url })),
    match: async (request: string | { url: string }) =>
      entries.get(typeof request === "string" ? request : request.url)?.clone(),
    put: async (url: string, response: Response) => {
      entries.set(url, response);
    },
    delete: async (url: string) => entries.delete(url),
  };
  vi.stubGlobal("caches", { has: async () => true, open: async () => cache });
  const release = Promise.withResolvers<void>();
  const onRetry = vi.fn(async () => undefined);
  const onAttach = vi.fn(
    async (file: File, context?: SharedAttachmentContext) => {
      await context?.rememberRequest({
        operationId: `share-${file.name}`,
        actor: "user",
        client: "slate-web",
        path: `_assets/${file.name}`,
      });
      if (file.name === "second.bin") {
        context?.onPending();
        await release.promise;
      }
    },
  );
  render(<SharedAttachments canAttach onAttach={onAttach} onRetry={onRetry} />);
  const inbox = await screen.findByRole("region", {
    name: "共有されたファイル",
  });
  const button = screen.getByRole("button", { name: "この文書の末尾に添付" });
  fireEvent.click(button);
  try {
    await waitFor(() => expect(inbox).not.toHaveTextContent("資料.txt"));
    expect(inbox).toHaveTextContent("second.bin");
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() => expect(onRetry).toHaveBeenCalledOnce());
    expect(onAttach).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => release.resolve());
  }
  await waitFor(() => expect(inbox).not.toBeInTheDocument());
});

test("displays independent reads together in cache order and skips unnamed responses", async () => {
  vi.useFakeTimers();
  try {
    const entries = [
      { url: "https://slate.test/shared/first", name: "資料.txt", delay: 50 },
      {
        url: "https://slate.test/shared/second",
        name: "second.bin",
        delay: 10,
      },
      { url: "https://slate.test/shared/unnamed", name: null, delay: 20 },
    ];
    const cache = {
      keys: async () => entries.map(({ url }) => ({ url })),
      match: ({ url }: { url: string }) => {
        const entry = entries.find((entry) => entry.url === url);
        if (!entry) return Promise.resolve(undefined);
        return new Promise<Response>((resolve) => {
          setTimeout(
            () =>
              resolve(
                new Response("", {
                  headers: entry.name
                    ? { "X-Slate-File-Name": encodeURIComponent(entry.name) }
                    : {},
                }),
              ),
            entry.delay,
          );
        });
      },
    };
    vi.stubGlobal("caches", { has: async () => true, open: async () => cache });
    render(<SharedAttachments canAttach={false} onAttach={vi.fn()} />);
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(
      screen.queryAllByRole("listitem").map((item) => item.textContent),
    ).toEqual(["資料.txt", "second.bin"]);
  } finally {
    vi.useRealTimers();
  }
});
