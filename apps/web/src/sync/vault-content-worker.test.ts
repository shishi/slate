// @vitest-environment node

import { afterEach, expect, test, vi } from "vitest";
import {
  compatibleWaitingWorker,
  hasCompatibleContentReader,
} from "./vault-content-worker";

afterEach(() => vi.unstubAllGlobals());

function reader(version: number) {
  return Object.assign(new EventTarget(), {
    state: "installed",
    postMessage: vi.fn((_query: unknown, [port]: MessagePort[]) =>
      port.postMessage(version),
    ),
  }) as unknown as ServiceWorker;
}

test("starts an uncontrolled first visit and validates the actual reader after a claim", async () => {
  const worker = reader(9);
  const container = {
    controller: null as ServiceWorker | null,
    getRegistration: async () => undefined,
  };
  const check = () =>
    hasCompatibleContentReader(container as unknown as ServiceWorkerContainer);
  expect(await check()).toBe(true);
  container.controller = worker;
  expect(await check()).toBe(true);
  expect(await check()).toBe(true);
  expect(worker.postMessage).toHaveBeenCalledOnce();
});

test("rejects the old active reader on an uncontrolled reload", async () => {
  const container = {
    controller: null,
    getRegistration: async () => ({ active: reader(8) }),
  };
  expect(
    await hasCompatibleContentReader(
      container as unknown as ServiceWorkerContainer,
    ),
  ).toBe(false);
});

test("a reader replaced before replying cannot authorize its replacement", async () => {
  const container = { controller: reader(9) };
  const result = hasCompatibleContentReader(
    container as unknown as ServiceWorkerContainer,
  );
  container.controller = reader(8);
  expect(await result).toBe(false);
});

test("retry replaces an incompatible waiting worker and waits for the newer script to install", async () => {
  vi.stubGlobal("navigator", { onLine: true });
  const candidate = Object.assign(reader(9), { state: "installing" });
  const registration = {
    waiting: reader(8),
    installing: null as ServiceWorker | null,
    update: vi.fn(async () => {
      registration.installing = candidate;
      setTimeout(() => {
        Object.assign(candidate, { state: "installed" });
        registration.installing = null;
        registration.waiting = candidate;
        candidate.dispatchEvent(new Event("statechange"));
      }, 0);
    }),
  };
  expect(
    await compatibleWaitingWorker(
      registration as unknown as ServiceWorkerRegistration,
    ),
  ).toBe(candidate);
  expect(registration.update).toHaveBeenCalledOnce();
});

test("offline retry preserves the registration when no compatible worker was downloaded", async () => {
  vi.stubGlobal("navigator", { onLine: false });
  const registration = { waiting: null, installing: null, update: vi.fn() };
  expect(
    await compatibleWaitingWorker(
      registration as unknown as ServiceWorkerRegistration,
    ),
  ).toBeNull();
  expect(registration.update).not.toHaveBeenCalled();
});
