// @vitest-environment jsdom

import { act, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import "../../test/setup";
import {
  type AutosaveRequest,
  type AutosaveResult,
  useLogicalAutosave,
} from "./use-logical-autosave";

type Save = (request: AutosaveRequest) => Promise<AutosaveResult>;

function Harness({
  save,
  enabled = true,
  revision = "revision-1",
  baselineValue,
}: {
  save: Save;
  enabled?: boolean;
  revision?: string;
  baselineValue?: string;
}) {
  const [value, setValue] = useState("initial");
  const autosave = useLogicalAutosave({
    value,
    revision,
    baselineValue,
    enabled,
    path: "note.md",
    save,
  });

  return (
    <>
      <input
        aria-label="content"
        onBlur={() => void autosave.flush()}
        onChange={(event) => setValue(event.currentTarget.value)}
        value={value}
      />
      <output aria-label="save status">{autosave.status}</output>
    </>
  );
}

function CanonicalHarness({
  save,
  confirmed,
}: {
  save: Save;
  confirmed?: AutosaveResult;
}) {
  const [value, setValue] = useState("initial");
  const autosave = useLogicalAutosave({
    value,
    revision: "revision-1",
    enabled: true,
    path: "note.md",
    save,
    onCanonicalContent: setValue,
  });
  useEffect(() => {
    if (confirmed?.content !== undefined) {
      autosave.confirmSave({
        operationId: "offline-first",
        baseRevision: "revision-1",
        savedValue: "initialY",
        ...confirmed,
        content: confirmed.content,
      });
    }
  }, [confirmed, autosave.confirmSave]);

  return (
    <>
      <textarea
        aria-label="content"
        onChange={(event) => setValue(event.currentTarget.value)}
        value={value}
      />
      <output aria-label="save status">{autosave.status}</output>
    </>
  );
}

function ControlledHarness({
  value,
  revision,
  path,
  save,
}: {
  value: string;
  revision: string;
  path: string;
  save: Save;
}) {
  const autosave = useLogicalAutosave({
    value,
    revision,
    enabled: true,
    path,
    save,
  });
  return <output aria-label="save status">{autosave.status}</output>;
}

describe("useLogicalAutosave", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test.each([false, true])(
    "protects offline Undo until its saved baseline is confirmed: %s",
    async (confirmed) => {
      const requests: AutosaveRequest[] = [];
      const save: Save = async (request) => {
        requests.push(request);
        return requests.length === 1
          ? {
              revision: "revision-1",
              content: request.value,
              queuedOperationId: "offline-first",
            }
          : { revision: "revision-3", content: request.value };
      };
      const { rerender } = render(<CanonicalHarness save={save} />);
      const input = screen.getByRole("textbox", { name: "content" });
      fireEvent.change(input, { target: { value: "initialY" } });
      await act(async () => vi.advanceTimersByTime(500));
      fireEvent.change(input, { target: { value: "initial" } });
      if (confirmed)
        rerender(
          <CanonicalHarness
            save={save}
            confirmed={{ revision: "revision-2", content: "initialY" }}
          />,
        );
      await act(async () => vi.advanceTimersByTime(500));
      expect(input).toHaveValue("initial");
      expect(requests).toEqual([
        { value: "initialY", revision: "revision-1" },
        {
          value: "initial",
          revision: confirmed ? "revision-2" : "revision-1",
          ...(confirmed
            ? {}
            : { autoMerge: false, precedingOperationId: "offline-first" }),
        },
      ]);
    },
  );

  test.each(["none", "baseline", "revision"])(
    "waits for 500 ms of input idle in StrictMode despite a %s refresh",
    async (refresh) => {
      const requests: AutosaveRequest[] = [];
      const save: Save = async (request) => {
        requests.push(request);
        return { revision: "revision-2" };
      };
      const rendered = render(
        <StrictMode>
          <Harness save={save} />
        </StrictMode>,
      );
      fireEvent.change(screen.getByRole("textbox", { name: "content" }), {
        target: { value: "changed" },
      });
      expect(
        screen.getByRole("status", { name: "save status" }),
      ).toHaveTextContent("pending");
      await act(async () => vi.advanceTimersByTime(400));
      if (refresh !== "none")
        rendered.rerender(
          <StrictMode>
            <Harness
              save={save}
              baselineValue="initial"
              revision={refresh === "revision" ? "revision-2" : "revision-1"}
            />
          </StrictMode>,
        );
      await act(async () => vi.advanceTimersByTime(99));
      expect(requests).toHaveLength(0);
      await act(async () => vi.advanceTimersByTime(1));
      expect(requests).toEqual([
        {
          value: "changed",
          revision: refresh === "revision" ? "revision-2" : "revision-1",
        },
      ]);
      expect(
        screen.getByRole("status", { name: "save status" }),
      ).toHaveTextContent("synced");
    },
  );

  test("saves by two seconds despite repeated changes and a refreshed revision", async () => {
    const requests: AutosaveRequest[] = [];
    const save: Save = async (request) => {
      requests.push(request);
      return { revision: "revision-3" };
    };
    const rendered = render(<Harness save={save} />);
    const input = screen.getByRole("textbox", { name: "content" });
    for (const value of ["one", "two", "three", "four", "latest"]) {
      fireEvent.change(input, { target: { value } });
      if (value === "three")
        rendered.rerender(
          <Harness save={save} baselineValue="initial" revision="revision-2" />,
        );
      await act(async () => vi.advanceTimersByTime(400));
    }
    expect(requests).toEqual([{ value: "latest", revision: "revision-2" }]);
  });

  test("flushes immediately on blur", async () => {
    const requests: AutosaveRequest[] = [];
    render(
      <Harness
        save={async (request) => {
          requests.push(request);
          return { revision: "revision-2" };
        }}
      />,
    );
    const input = screen.getByRole("textbox", { name: "content" });
    fireEvent.change(input, { target: { value: "blurred" } });

    fireEvent.blur(input);
    await act(async () => Promise.resolve());

    expect(requests).toEqual([{ value: "blurred", revision: "revision-1" }]);
    expect(
      screen.getByRole("status", { name: "save status" }),
    ).toHaveTextContent("synced");
  });

  test("coalesces changes behind one in-flight save and carries its revision", async () => {
    const requests: AutosaveRequest[] = [];
    let finishFirst: ((result: AutosaveResult) => void) | undefined;
    let call = 0;
    const save: Save = (request) => {
      requests.push(request);
      call += 1;
      if (call === 1) {
        return new Promise((resolve) => {
          finishFirst = resolve;
        });
      }
      return Promise.resolve({ revision: "revision-3" });
    };
    render(<Harness save={save} />);
    const input = screen.getByRole("textbox", { name: "content" });

    fireEvent.change(input, { target: { value: "first" } });
    await act(async () => vi.advanceTimersByTime(500));
    expect(
      screen.getByRole("status", { name: "save status" }),
    ).toHaveTextContent("saving");
    fireEvent.change(input, { target: { value: "second" } });
    fireEvent.change(input, { target: { value: "latest" } });
    await act(async () => vi.advanceTimersByTime(2_000));
    expect(requests).toEqual([{ value: "first", revision: "revision-1" }]);

    await act(async () => {
      finishFirst?.({ revision: "revision-2" });
      await Promise.resolve();
    });

    expect(requests).toEqual([
      { value: "first", revision: "revision-1" },
      { value: "latest", revision: "revision-2" },
    ]);
    expect(
      screen.getByRole("status", { name: "save status" }),
    ).toHaveTextContent("synced");
  });

  test("adopts canonical content as the saved baseline without scheduling another save", async () => {
    const requests: AutosaveRequest[] = [];
    render(
      <CanonicalHarness
        save={async (request) => {
          requests.push(request);
          return {
            revision: "revision-2",
            content:
              "---\ncreated_at: 2026-08-29T00:00:00.000Z\nupdated_at: 2026-08-29T00:00:00.000Z\n---\nchanged",
          };
        }}
      />,
    );

    fireEvent.change(screen.getByRole("textbox", { name: "content" }), {
      target: { value: "changed" },
    });
    await act(async () => vi.advanceTimersByTime(500));

    expect(screen.getByRole("textbox", { name: "content" })).toHaveValue(
      "---\ncreated_at: 2026-08-29T00:00:00.000Z\nupdated_at: 2026-08-29T00:00:00.000Z\n---\nchanged",
    );
    await act(async () => vi.advanceTimersByTime(2_000));
    expect(requests).toEqual([{ value: "changed", revision: "revision-1" }]);
    expect(
      screen.getByRole("status", { name: "save status" }),
    ).toHaveTextContent("synced");
  });

  test("does not replace a newer edit with canonical content from an in-flight save", async () => {
    const requests: AutosaveRequest[] = [];
    const firstSave = Promise.withResolvers<AutosaveResult>();
    render(
      <CanonicalHarness
        save={(request) => {
          requests.push(request);
          if (requests.length === 1) return firstSave.promise;
          return Promise.resolve({
            revision: "revision-3",
            content: "canonical latest",
          });
        }}
      />,
    );
    const input = screen.getByRole("textbox", { name: "content" });

    fireEvent.change(input, { target: { value: "first edit" } });
    await act(async () => vi.advanceTimersByTime(500));
    fireEvent.change(input, { target: { value: "latest edit" } });
    await act(async () => {
      firstSave.resolve({
        revision: "revision-2",
        content: "canonical first edit",
      });
      await firstSave.promise;
    });

    expect(input).toHaveValue("canonical latest");
    expect(requests).toEqual([
      { value: "first edit", revision: "revision-1" },
      { value: "latest edit", revision: "revision-2" },
    ]);
  });

  test("rebases newer typing onto a merged response before saving its revision", async () => {
    const requests: AutosaveRequest[] = [];
    const first = Promise.withResolvers<AutosaveResult>();
    render(
      <CanonicalHarness
        save={(request) => {
          requests.push(request);
          return requests.length === 1
            ? first.promise
            : Promise.resolve({
                revision: "revision-3",
                content: request.value,
              });
        }}
      />,
    );
    const input = screen.getByRole("textbox", { name: "content" });
    fireEvent.change(input, { target: { value: "head\nmiddle\ntail" } });
    await act(async () => vi.advanceTimersByTime(500));
    fireEvent.change(input, { target: { value: "head\nmiddle typed\ntail" } });
    await act(async () => {
      first.resolve({
        revision: "revision-2",
        content: "remote head\nmiddle\nremote tail",
        merged: true,
      });
      await first.promise;
    });
    expect(input).toHaveValue("remote head\nmiddle typed\nremote tail");
    expect(requests).toEqual([
      { value: "head\nmiddle\ntail", revision: "revision-1" },
      {
        value: "remote head\nmiddle typed\nremote tail",
        revision: "revision-2",
      },
    ]);
    expect(
      screen.getByRole("status", { name: "save status" }),
    ).toHaveTextContent("synced");
  });

  test("halts overlapping newer typing without replacing it after a merged response", async () => {
    const requests: AutosaveRequest[] = [];
    const first = Promise.withResolvers<AutosaveResult>();
    render(
      <CanonicalHarness
        save={(request) => {
          requests.push(request);
          return requests.length === 1
            ? first.promise
            : Promise.resolve({ revision: "revision-3" });
        }}
      />,
    );
    const input = screen.getByRole("textbox", { name: "content" });
    fireEvent.change(input, { target: { value: "head\nmiddle\ntail" } });
    await act(async () => vi.advanceTimersByTime(500));
    fireEvent.change(input, { target: { value: "local head\nmiddle\ntail" } });
    await act(async () => {
      first.resolve({
        revision: "revision-2",
        content: "remote head\nmiddle\ntail",
        merged: true,
      });
      await first.promise;
    });
    await act(async () => vi.advanceTimersByTime(2_000));
    expect(input).toHaveValue("local head\nmiddle\ntail");
    expect(requests).toHaveLength(1);
    expect(
      screen.getByRole("status", { name: "save status" }),
    ).toHaveTextContent("conflict");
  });

  test("resaves the old baseline when editing back to it during an in-flight save", async () => {
    const requests: AutosaveRequest[] = [];
    const firstSave = Promise.withResolvers<AutosaveResult>();
    const save: Save = (request) => {
      requests.push(request);
      if (requests.length === 1) return firstSave.promise;
      return Promise.resolve({ revision: "revision-3" });
    };
    render(<Harness save={save} />);
    const input = screen.getByRole("textbox", { name: "content" });

    fireEvent.change(input, { target: { value: "changed" } });
    await act(async () => vi.advanceTimersByTime(500));
    fireEvent.change(input, { target: { value: "initial" } });

    await act(async () => {
      firstSave.resolve({ revision: "revision-2" });
      await firstSave.promise;
    });

    expect(requests).toEqual([
      { value: "changed", revision: "revision-1" },
      { value: "initial", revision: "revision-2" },
    ]);
    expect(
      screen.getByRole("status", { name: "save status" }),
    ).toHaveTextContent("synced");
  });

  test("reports a conflict without replacing local text", async () => {
    render(
      <Harness
        save={async () => {
          throw { status: 409 };
        }}
      />,
    );
    const input = screen.getByRole("textbox", { name: "content" });

    fireEvent.change(input, { target: { value: "keep this local text" } });
    await act(async () => vi.advanceTimersByTime(500));

    expect(input).toHaveValue("keep this local text");
    expect(
      screen.getByRole("status", { name: "save status" }),
    ).toHaveTextContent("conflict");
  });

  test("does not retry a save error until a new explicit trigger", async () => {
    const requests: AutosaveRequest[] = [];
    render(
      <Harness
        save={async (request) => {
          requests.push(request);
          if (requests.length === 1) throw new Error("network unavailable");
          return { revision: "revision-2" };
        }}
      />,
    );
    const input = screen.getByRole("textbox", { name: "content" });

    fireEvent.change(input, { target: { value: "retry on blur" } });
    await act(async () => vi.advanceTimersByTime(500));

    expect(requests).toHaveLength(1);
    expect(
      screen.getByRole("status", { name: "save status" }),
    ).toHaveTextContent("error");
    await act(async () => vi.advanceTimersByTime(10_000));
    expect(requests).toHaveLength(1);

    fireEvent.blur(input);
    await act(async () => Promise.resolve());

    expect(requests).toHaveLength(2);
    expect(
      screen.getByRole("status", { name: "save status" }),
    ).toHaveTextContent("synced");
  });

  test("cancels a pending save when the document path changes", async () => {
    const requests: AutosaveRequest[] = [];
    const save: Save = async (request) => {
      requests.push(request);
      return { revision: "revision-next" };
    };
    const { rerender } = render(
      <ControlledHarness
        path="first.md"
        revision="revision-1"
        save={save}
        value="first"
      />,
    );

    rerender(
      <ControlledHarness
        path="first.md"
        revision="revision-1"
        save={save}
        value="dirty first"
      />,
    );
    rerender(
      <ControlledHarness
        path="second.md"
        revision="revision-2"
        save={save}
        value="second"
      />,
    );
    await act(async () => vi.advanceTimersByTime(2_000));

    expect(requests).toHaveLength(0);
    expect(
      screen.getByRole("status", { name: "save status" }),
    ).toHaveTextContent("synced");
  });

  test("stays disabled when an in-flight save completes", async () => {
    let finishSave: ((result: AutosaveResult) => void) | undefined;
    const save: Save = () =>
      new Promise((resolve) => {
        finishSave = resolve;
      });
    const { rerender } = render(<Harness enabled save={save} />);
    const input = screen.getByRole("textbox", { name: "content" });

    fireEvent.change(input, { target: { value: "saving value" } });
    await act(async () => vi.advanceTimersByTime(500));
    expect(
      screen.getByRole("status", { name: "save status" }),
    ).toHaveTextContent("saving");

    rerender(<Harness enabled={false} save={save} />);
    expect(
      screen.getByRole("status", { name: "save status" }),
    ).toHaveTextContent("disabled");

    await act(async () => {
      finishSave?.({ revision: "revision-2" });
      await Promise.resolve();
    });

    expect(
      screen.getByRole("status", { name: "save status" }),
    ).toHaveTextContent("disabled");
  });

  test("resets from an external revision even when it matches the latest own save", async () => {
    const requests: AutosaveRequest[] = [];
    const save: Save = async (request) => {
      requests.push(request);
      return { revision: "revision-2" };
    };
    const { rerender } = render(
      <ControlledHarness
        path="note.md"
        revision="revision-1"
        save={save}
        value="initial"
      />,
    );
    rerender(
      <ControlledHarness
        path="note.md"
        revision="revision-1"
        save={save}
        value="own edit"
      />,
    );
    await act(async () => vi.advanceTimersByTime(500));
    expect(requests).toEqual([{ value: "own edit", revision: "revision-1" }]);

    rerender(
      <ControlledHarness
        path="note.md"
        revision="revision-2"
        save={save}
        value="external replacement"
      />,
    );
    await act(async () => vi.advanceTimersByTime(2_000));

    expect(requests).toHaveLength(1);
    expect(
      screen.getByRole("status", { name: "save status" }),
    ).toHaveTextContent("synced");
  });
});
