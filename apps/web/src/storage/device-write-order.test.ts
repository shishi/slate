import { describe, expect, test } from "vitest";
import type { OfflineMoveWrite, QueuedDeviceWrite } from "./database";
import { lastDeviceWrite } from "./device-write-order";

/** A record named for the test; one stored before positions were kept has none. */
function write(name: string, deviceWriteOrder?: number) {
  return deviceWriteOrder === undefined ? { name } : { name, deviceWriteOrder };
}

describe("lastDeviceWrite", () => {
  test.each([
    [
      "the only record although it has no position",
      [write("legacy")],
      "legacy",
    ],
    [
      "the record with a position after one without",
      [write("legacy"), write("current", 1)],
      "current",
    ],
    [
      "the record with a position before one without",
      [write("current", 1), write("legacy")],
      "current",
    ],
    [
      "the record with a position among several without",
      [write("legacy-a"), write("current", 4), write("legacy-b")],
      "current",
    ],
    [
      "the record with the highest position",
      [write("first", 2), write("second", 7), write("third", 5)],
      "second",
    ],
  ])("is %s", (_case, writes, last) => {
    const found = lastDeviceWrite(writes);

    expect(found === "unknown" ? found : found?.name).toBe(last);
  });

  test.each([
    ["none of several records has a position", [write("a"), write("b")]],
    [
      "two records share the highest position",
      [write("a", 3), write("legacy"), write("b", 3)],
    ],
  ])("is unknown when %s", (_case, writes) => {
    expect(lastDeviceWrite(writes)).toBe("unknown");
  });

  test("is absent without records", () => {
    expect(lastDeviceWrite([])).toBeUndefined();
  });
});

test("a record this version stores for a change to the device needs its position", () => {
  const operation = {
    operationId: "edit",
    path: "note.md",
    baseRevision: "server:note.md",
    content: "edited\n",
    createdAt: 1,
  };
  const move = {
    operationId: "move",
    actor: "user",
    client: "slate-web",
    sourcePath: "note.md",
    destinationPath: "moved.md",
    createdAt: 2,
    status: "queued" as const,
    mappings: [],
  };

  // @ts-expect-error A queued write is stored with its position.
  const queued: QueuedDeviceWrite = operation;
  // @ts-expect-error An offline move is stored with its position.
  const moved: OfflineMoveWrite = move;
  const positioned: [QueuedDeviceWrite, OfflineMoveWrite] = [
    { ...queued, deviceWriteOrder: 1 },
    { ...moved, deviceWriteOrder: 2 },
  ];

  expect(positioned.map((record) => record.deviceWriteOrder)).toEqual([1, 2]);
});
