import { expect } from "vitest";

/** The client's end of an accepted upgrade; `next` waits for the next frame. */
export function opened(res: Response) {
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const frames: any[] = [];
  const waiters: (() => void)[] = [];
  ws.addEventListener("message", (e) => {
    frames.push(JSON.parse(e.data as string));
    waiters.splice(0).forEach((w) => w());
  });
  const next = async () => {
    while (!frames.length) await new Promise<void>((r) => waiters.push(r));
    return frames.shift();
  };
  return { ws, next };
}
