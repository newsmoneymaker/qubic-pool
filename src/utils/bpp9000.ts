export const BPP9000_ALGO = 1;
export const BPP9000_MAX_SCORE = 8088;

// AntColonyMiningSolutionTransaction. The computor publishes it under its own key and funds the
// 1,000,000 QU deposit from its own balance; the pool never builds or signs one.
export const ANT_SOLUTION_INPUT_TYPE = 12;

// A depth-1 child names the identity's virtual root as its parent.
export const ANT_ROOT_TICK = 0;
export const ANT_ROOT_INDEX_IN_TICK = 0xffffffff;

// The root's recorded score is the worst possible value, so any child beats it and the threshold is
// the only score gate at depth 1. Lives here rather than beside the job manager so node-manager can
// read it without the two importing each other.
export const ANT_ROOT_PARENT_SCORE = 0xffffffff;

// Ant-colony canonical nonce, matching the current production scorer's isCanonicalNonceCommon +
// isCanonicalAntNonce (qubic/core's score_bpp9000.h) exactly: algo = 01, L = nonce[1] & 0x0F in
// [1, 10], mode = (nonce[1] >> 4) & 0x03 must be WIRING (2), the top two bits of nonce[1] clear, and
// K = nonce[2] <= numberOfMutations (1000) -- always true for a single byte (max 255), so no check is
// needed there. This replaced an OLDER encoding (L = nonce[1] directly, no mode, K pinned/ranged
// differently) that belonged to a previous algorithm generation -- see
// critical-qatum-addon-old-algorithm-version.md. The node returns no score at all for a non-canonical
// nonce and the computor forfeits its deposit, so this gate runs before anything reaches the verify
// queue.
export function isCanonicalAntNonce(nonce: string) {
    if (!/^[0-9a-f]{64}$/i.test(nonce)) {
        return false;
    }
    const algo = parseInt(nonce.slice(0, 2), 16);
    const b1 = parseInt(nonce.slice(2, 4), 16);
    if (algo !== BPP9000_ALGO) {
        return false;
    }
    const L = b1 & 0x0f;
    const mode = (b1 >> 4) & 0x03;
    const BPP9000_MODE_WIRING = 2;
    return L >= 1 && L <= 10 && mode === BPP9000_MODE_WIRING && (b1 & 0xc0) === 0;
}

// The node's on-chain replay key is (pubkey, parentRef, nonce) - the anchor is deliberately NOT part
// of it, so re-submitting the same nonce on the same parent with a fresh anchor is still a replay.
// Mirror that exactly, or the pool will keep resubmitting solutions the node rejects.
export function antSolutionKey(
    computorId: string,
    parentTick: number,
    parentSolutionIndexInTick: number,
    nonce: string
) {
    return `${computorId}:${parentTick}:${parentSolutionIndexInTick}:${nonce.toLowerCase()}`;
}

// SOLUTION_SECURITY_DEPOSIT: what a computor stakes on every ant solution it publishes. Refunded when
// the solution is accepted and its claimed score matches the node's recompute, kept otherwise.
export const ANT_SOLUTION_SECURITY_DEPOSIT = 1_000_000;
