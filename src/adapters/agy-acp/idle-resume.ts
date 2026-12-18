/** A ready durable binding implies the previous child was reaped before settlement.
 * Do not claim the proxy stayed alive: it may also have restarted since that turn. */
export const AGY_IDLE_RESUME_CLARIFICATION =
  '[Runtime note: OpenCodex starts a fresh Antigravity process to resume a saved session. A generic "server restart" notice alone does not mean the conversation was lost.]';
