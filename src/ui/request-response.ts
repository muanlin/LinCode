/** Wait for a UI response independently of the event dispatch timeout. */
export function requestUiResponse<T>(
  fallback: T,
  signal: AbortSignal,
  emit: (respond: (answer: T) => void, claim: () => boolean) => Promise<void>
): Promise<T> {
  if (signal.aborted) {
    return Promise.resolve(fallback);
  }
  return new Promise<T>((resolve) => {
    let claimed = false;
    let settled = false;
    const respond = (answer: T): void => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(answer);
    };
    const onAbort = (): void => respond(fallback);
    const claim = (): boolean => {
      if (settled || claimed) {
        return false;
      }
      claimed = true;
      return true;
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void emit(respond, claim).then(
      () => {
        if (!claimed) {
          respond(fallback);
        }
      },
      onAbort
    );
  });
}
