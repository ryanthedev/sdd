import type { DispatchBinding } from "./jobs.ts";

export class WakeError extends Error {
  constructor(readonly reason: string) {
    super(`wake unavailable (${reason})`);
  }
}

export interface WakeBinding extends DispatchBinding {
  receipt(jobId: string): { origin: string; notificationId: string };
}
