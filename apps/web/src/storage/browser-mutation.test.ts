// @vitest-environment node

import { expect, test } from "vitest";
import { isSameUpload, isSameUploadContent } from "./browser-mutation";
import type { ByteSnapshotId } from "./byte-snapshots";

test.each([
  [0, 0, 0, false],
  [0, 0, 3, false],
  [0, 0, 8, false],
  [4, 8, 5, false],
  [4, 8, 6, false],
  [4, 8, 7, false],
  [1, 2, 7, false],
  [0, 0, 7, true],
] as const)(
  "compares only upload view bytes with offsets %s/%s, length %s, shared %s",
  (leftOffset, rightOffset, length, shared) => {
    const leftBuffer = new Uint8Array(leftOffset + length + 4).fill(11);
    const rightBuffer = new Uint8Array(
      shared
        ? new SharedArrayBuffer(rightOffset + length + 4)
        : new ArrayBuffer(rightOffset + length + 4),
    ).fill(22);
    const left = {
      actor: "user",
      client: "slate-web",
      mediaType: "application/octet-stream",
      content: leftBuffer.subarray(leftOffset, leftOffset + length),
    };
    const right = {
      ...left,
      content: rightBuffer.subarray(rightOffset, rightOffset + length),
    };
    right.content.set(left.content);
    expect(isSameUploadContent(left, right)).toBe(true);
    for (let index = 0; index < length; index += 1) {
      right.content[index] = 99;
      expect(isSameUploadContent(left, right)).toBe(false);
      right.content[index] = 11;
    }
    if (length)
      expect(
        isSameUploadContent(left, {
          ...right,
          content: right.content.subarray(1),
        }),
      ).toBe(false);
  },
);

test("requires matching file metadata and bytes when only one upload aliases its root", () => {
  const leftBytes = Uint8Array.from([1, 2, 3, 4, 5, 6, 7]);
  const rightBytes = leftBytes.slice();
  const left = {
    actor: "user",
    client: "slate-web",
    mediaType: "application/octet-stream",
    content: leftBytes,
    files: [
      {
        path: "file.bin",
        mediaType: "application/octet-stream",
        content: leftBytes,
      },
    ],
  };
  const right = {
    ...left,
    content: rightBytes,
    files: [{ ...left.files[0], content: rightBytes }],
  };
  expect(isSameUploadContent(left, right)).toBe(true);
  right.files[0].path = "different.bin";
  expect(isSameUploadContent(left, right)).toBe(false);
  right.files[0].path = "file.bin";
  right.files[0].content = rightBytes.slice();
  right.files[0].content[6] = 99;
  expect(isSameUploadContent(left, right)).toBe(false);
  right.files[0].content = rightBytes;
  left.files[0].content = leftBytes.slice();
  left.files[0].content[6] = 99;
  expect(isSameUploadContent(left, right)).toBe(false);
});

test("treats stored uploads as the same only when they refer to the same snapshot", () => {
  const upload = {
    actor: "user",
    client: "slate-web",
    mediaType: "application/octet-stream",
    content: { byteSnapshotId: "first" as ByteSnapshotId, byteLength: 3 },
  };
  expect(
    isSameUpload(upload, {
      ...upload,
      content: { byteSnapshotId: "first" as ByteSnapshotId, byteLength: 3 },
    }),
  ).toBe(true);
  expect(
    isSameUpload(upload, {
      ...upload,
      content: { byteSnapshotId: "second" as ByteSnapshotId, byteLength: 3 },
    }),
  ).toBe(false);
});
