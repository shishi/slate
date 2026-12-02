import type React from "react";
import { useCallback, useEffect, useRef } from "react";

const LONG_PRESS_DELAY_MS = 550;
const LONG_PRESS_MOVE_LIMIT_PX = 10;

type PendingPress = {
  timer: ReturnType<typeof setTimeout>;
  x: number;
  y: number;
};

type CompletedPress = {
  origin: HTMLElement;
  removeClickGuard: () => void;
};

export type TouchLongPressHandlers = Pick<
  React.DOMAttributes<HTMLElement>,
  | "onPointerDown"
  | "onPointerMove"
  | "onPointerUp"
  | "onPointerCancel"
  | "onTouchEnd"
  | "onTouchCancel"
>;

// iOS Safari never dispatches contextmenu for a held finger, so context menus
// open from this timer on every touch device. Android Chrome also dispatches
// contextmenu, which opens the same menu through the regular handler.
// A held finger inside a draggable element starts a native drag of the nearest
// draggable ancestor, which cancels the pointer. The pressed element and its
// draggable ancestors stay undraggable until that finger lifts. Mouse and
// trackpad drags keep working.
export function useTouchLongPress(): (
  onLongPress: (origin: HTMLElement, x: number, y: number) => void,
) => TouchLongPressHandlers {
  const pendingRef = useRef<PendingPress | null>(null);
  const completedRef = useRef<CompletedPress | null>(null);
  const undraggedRef = useRef<HTMLElement[]>([]);
  const forgetCompleted = useCallback(() => {
    completedRef.current?.removeClickGuard();
    completedRef.current = null;
  }, []);
  const release = useCallback(() => {
    if (pendingRef.current) clearTimeout(pendingRef.current.timer);
    pendingRef.current = null;
    for (const element of undraggedRef.current) element.draggable = true;
    undraggedRef.current = [];
  }, []);
  useEffect(
    () => () => {
      release();
      forgetCompleted();
    },
    [forgetCompleted, release],
  );

  const complete = useCallback(
    (origin: HTMLElement) => {
      // Lifting the finger after the menu opened must not also activate the
      // pressed element. Only the next click is inspected, so a later tap on
      // the same element still works when the browser sent no click.
      const guard = (event: MouseEvent) => {
        forgetCompleted();
        if (!(event.target instanceof Node && origin.contains(event.target)))
          return;
        event.preventDefault();
        event.stopPropagation();
      };
      document.addEventListener("click", guard, true);
      completedRef.current = {
        origin,
        removeClickGuard: () =>
          document.removeEventListener("click", guard, true),
      };
    },
    [forgetCompleted],
  );

  return useCallback(
    (onLongPress) => ({
      onPointerDown: (event) => {
        if (event.pointerType !== "touch") return;
        release();
        forgetCompleted();
        const origin = event.currentTarget;
        for (
          let element: HTMLElement | null = origin;
          element;
          element = element.parentElement
        ) {
          if (!element.draggable) continue;
          element.draggable = false;
          undraggedRef.current.push(element);
        }
        const x = event.clientX;
        const y = event.clientY;
        pendingRef.current = {
          x,
          y,
          timer: setTimeout(() => {
            pendingRef.current = null;
            complete(origin);
            onLongPress(origin, x, y);
          }, LONG_PRESS_DELAY_MS),
        };
      },
      onPointerMove: (event) => {
        const pending = pendingRef.current;
        if (!pending || event.pointerType !== "touch") return;
        if (
          Math.hypot(event.clientX - pending.x, event.clientY - pending.y) >
          LONG_PRESS_MOVE_LIMIT_PX
        )
          release();
      },
      onPointerUp: release,
      onPointerCancel: release,
      onTouchEnd: (event) => {
        const completed = completedRef.current;
        if (
          completed?.origin !== event.currentTarget ||
          !(
            event.target instanceof Node &&
            completed.origin.contains(event.target)
          )
        )
          return;
        forgetCompleted();
        event.preventDefault();
      },
      onTouchCancel: (event) => {
        if (completedRef.current?.origin === event.currentTarget)
          forgetCompleted();
      },
    }),
    [complete, forgetCompleted, release],
  );
}
