export function reportTiming(
  label: string,
  elapsedMs: unknown,
  targetMs: number,
) {
  if (typeof elapsedMs !== "number" || !Number.isFinite(elapsedMs))
    throw new Error(`Missing timing measurement for ${label}`);
  console.info(
    "timing",
    JSON.stringify({
      label,
      elapsedMs,
      targetMs,
      overTarget: elapsedMs > targetMs,
    }),
  );
}
