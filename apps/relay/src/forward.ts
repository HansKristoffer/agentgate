/** A JSON answer the relay itself gives; never cached. */
export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });

interface Pending<S> {
  socket: S;
  resolve: (r: Response) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Requests forwarded over a node's socket and answered by its frames, for node channels and remote endpoints. A request
 * is never replayed after a timeout, a cancel or a dropped socket: the node may already have acted on it.
 */
export class Forwarder<S extends { send(text: string): void }> {
  private pending = new Map<string, Pending<S>>();

  constructor(
    private timeoutMs: number,
    private errors: Record<"timeout" | "cancelled" | "offline", () => Response>,
  ) {}

  inFlight(socket: S): number {
    let n = 0;
    for (const p of this.pending.values()) if (p.socket === socket) n++;
    return n;
  }

  /** Sends `{t: "req", id, ...frame}`; a caller that goes away sends `{t: "cancel", id}`. */
  forward(req: Request, socket: S, frame: object): Promise<Response> {
    const id = crypto.randomUUID();
    const response = new Promise<Response>((resolve) => {
      const timer = setTimeout(() => this.settle(id, this.errors.timeout()), this.timeoutMs);
      this.pending.set(id, { socket, resolve, timer });
    });
    req.signal.addEventListener("abort", () => {
      if (!this.pending.has(id)) return;
      try {
        socket.send(JSON.stringify({ t: "cancel", id }));
      } catch {
        // The socket is already gone; its close fails the call.
      }
      this.settle(id, this.errors.cancelled());
    });
    try {
      socket.send(JSON.stringify({ t: "req", id, ...frame }));
    } catch {
      this.settle(id, this.errors.offline());
    }
    return response;
  }

  /** Whether `id` is waiting for this socket's answer; a late, cancelled or misrouted answer is not. */
  awaits(id: string, socket: S): boolean {
    return this.pending.get(id)?.socket === socket;
  }

  settle(id: string, res: Response) {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    p.resolve(res);
  }

  /** Fails what waits on `socket`, or everything when no socket is given. */
  fail(socket?: S, res = this.errors.offline) {
    for (const [id, p] of this.pending) if (!socket || p.socket === socket) this.settle(id, res());
  }
}
