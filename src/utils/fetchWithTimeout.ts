// Every outbound fetch() in this project talks to a third-party host (rpc.qubic.org, api.qubic.li)
// with NO timeout at all. If that host ever stalls (slow, rate-limiting, half-open TCP), the
// request hangs forever and its socket is never released. Combined with the tight retry loops in
// explorer.ts/computor-id-manger.ts (some fire every ~1-2s on failure), this silently leaks file
// descriptors until the process hits its ulimit -- at which point its OWN admin HTTP server can no
// longer accept connections either, and every subsequent fetch fails immediately too. Confirmed
// live 2026-12-02: qubic-pool.service had 10032/10032 FDs open after ~1.5 days uptime; a restart
// (not a code fix) was the immediate recovery, this timeout is the actual fix. See
// [[critical-qubic-pool-task-mismatch-halts-mining]] for the earlier, different epoch-mismatch bug --
// this is a separate issue that looks superficially similar ("pool stopped working") but is not it.
const DEFAULT_TIMEOUT_MS = 15000;

export default function fetchWithTimeout(
    url: string,
    options: RequestInit = {}
): Promise<Response> {
    return fetch(url, {
        ...options,
        signal: options.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
}
