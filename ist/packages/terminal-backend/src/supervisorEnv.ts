/**
 * Supervisor location from the environment — the SAME variables the supervisor daemons read
 * (router-daemon / daemon.js: IST_SUPERVISOR_PIPE, IST_SUPERVISOR_REGISTRY).
 *
 * Without this a client given no `pipePath` dialled the hard-coded default pipe while a daemon
 * started with IST_SUPERVISOR_PIPE listened elsewhere — and next to an old stack on the default
 * pipe, a new client attached to the OLD router silently.
 *
 * Rule: explicit option > IST_SUPERVISOR_PIPE (non-blank) > the supervisor's built-in default
 * (undefined here). A spawned daemon inherits the client env (so IST_SUPERVISOR_REGISTRY follows the
 * same rule) and gets IST_SUPERVISOR_PIPE set to the resolved pipe.
 */
export const SUPERVISOR_PIPE_ENV = 'IST_SUPERVISOR_PIPE'

export function resolveSupervisorPipe(explicit: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (explicit !== undefined) return explicit
  const v = env[SUPERVISOR_PIPE_ENV]
  return typeof v === 'string' && v.trim() !== '' ? v : undefined
}
