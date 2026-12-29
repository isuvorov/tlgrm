export const JOB_KEY = "tlgrmJob";
export const PENDING_KEY = "tlgrmPending";

const FIRST_WAIT_MS = 1000;
const POLL_INTERVAL_MS = 500;
const KEEP_RESULT_MS = 10 * 60_000;
export const MAX_JOB_MS = 60 * 60_000;
export const UNKNOWN_OUTCOME = "check the chat before sending again";

interface JobRequest {
  id: string;
  start?: boolean;
}

type Handler = (args: Record<string, unknown>, extra?: unknown) => unknown;
type Outcome = { result: unknown } | { error: unknown };

const PENDING = Symbol("pending");
const after = (ms: number) =>
  new Promise<typeof PENDING>((done) => setTimeout(done, ms, PENDING));

/** The signal of a call aborts at the package's limit, which a job is there to outlive. */
const detached = (extra: unknown) => ({
  ...(extra as object | undefined),
  signal: new AbortController().signal,
});

export function withJobs(handler: Handler, firstWaitMs = FIRST_WAIT_MS): Handler {
  const jobs = new Map<string, Promise<Outcome>>();

  return async (args, extra) => {
    const request = args?.[JOB_KEY] as JobRequest | undefined;
    if (!request) return handler(args, extra);
    const { [JOB_KEY]: _request, ...rest } = args;

    if (request.start) {
      const job = (async () => handler(rest, detached(extra)))().then(
        (result): Outcome => ({ result }),
        (error): Outcome => ({ error }),
      );
      jobs.set(request.id, job);
      void job.then(() => {
        setTimeout(() => jobs.delete(request.id), KEEP_RESULT_MS).unref();
      });
    }
    const job = jobs.get(request.id);
    if (!job) {
      throw new Error(
        `the Telegram connection restarted during the transfer; ${UNKNOWN_OUTCOME}`,
      );
    }
    const outcome = await Promise.race([job, after(request.start ? firstWaitMs : 0)]);
    if (outcome === PENDING) return { [PENDING_KEY]: true };
    if ("error" in outcome) throw outcome.error;
    return outcome.result;
  };
}

export async function runJob(params: {
  id: string;
  args: Record<string, unknown>;
  call: (args: Record<string, unknown>) => Promise<unknown>;
  pollMs?: number;
  maxMs?: number;
}): Promise<unknown> {
  const { id, args, call, pollMs = POLL_INTERVAL_MS, maxMs = MAX_JOB_MS } = params;
  const deadline = Date.now() + maxMs;
  let result = await call({ ...args, [JOB_KEY]: { id, start: true } });
  while ((result as Record<string, unknown> | undefined)?.[PENDING_KEY]) {
    if (Date.now() > deadline) {
      throw new Error(`the transfer is still running; ${UNKNOWN_OUTCOME}`);
    }
    await after(pollMs);
    result = await call({ [JOB_KEY]: { id } });
  }
  return result;
}
