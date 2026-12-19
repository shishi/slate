import { FOREGROUND_REQUEST_TIMEOUT_MS } from "../api/foreground-budget";

export const CONTENT_READER_QUERY = "SLATE_CONTENT_READER";
export const BLOB_SNAPSHOT_FORMAT = 9;

const readers = new WeakMap<ServiceWorker, Promise<boolean>>();

function supportsBlobSnapshots(worker: ServiceWorker): Promise<boolean> {
  const known = readers.get(worker);
  if (known) return known;
  const result = new Promise<boolean>((resolve) => {
    const channel = new MessageChannel();
    const finish = (compatible: boolean) => {
      clearTimeout(timer);
      channel.port1.close();
      channel.port2.close();
      resolve(compatible);
    };
    const timer = setTimeout(
      () => finish(false),
      FOREGROUND_REQUEST_TIMEOUT_MS,
    );
    channel.port1.onmessage = ({ data }) =>
      finish(data === BLOB_SNAPSHOT_FORMAT);
    try {
      worker.postMessage(
        { type: CONTENT_READER_QUERY, format: BLOB_SNAPSHOT_FORMAT },
        [channel.port2],
      );
    } catch {
      finish(false);
    }
  });
  readers.set(worker, result);
  void result.then((compatible) => {
    if (!compatible) readers.delete(worker);
  });
  return result;
}

export async function hasCompatibleContentReader(
  container: ServiceWorkerContainer,
): Promise<boolean> {
  for (;;) {
    const current = container.controller;
    const registration = current
      ? undefined
      : await container.getRegistration().catch(() => undefined);
    const reader =
      current ??
      registration?.active ??
      registration?.waiting ??
      registration?.installing;
    const compatible = !reader || (await supportsBlobSnapshots(reader));
    if (container.controller === current) return compatible;
  }
}

function waitForInstallation(worker: ServiceWorker): Promise<void> {
  if (worker.state !== "installing") return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      worker.removeEventListener("statechange", check);
      resolve();
    };
    const check = () => {
      if (worker.state !== "installing") finish();
    };
    const timer = setTimeout(finish, 30_000);
    worker.addEventListener("statechange", check);
    check();
  });
}

export async function compatibleWaitingWorker(
  registration: ServiceWorkerRegistration,
): Promise<ServiceWorker | null> {
  const waiting = registration.waiting;
  if (
    waiting &&
    (await supportsBlobSnapshots(waiting)) &&
    registration.waiting === waiting
  )
    return waiting;
  if (!registration.installing && navigator.onLine !== false)
    await registration.update();
  if (registration.installing)
    await waitForInstallation(registration.installing);
  const updated = registration.waiting;
  return updated &&
    (await supportsBlobSnapshots(updated)) &&
    registration.waiting === updated
    ? updated
    : null;
}
