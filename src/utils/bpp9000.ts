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

// Ant-colony canonical nonce: algo = 01, L = nonce[1] in [1, 10], K = nonce[2] in [0, 100].
// The standalone rule pinned K to 0; the ant walk restores it as the explore-step count, so a nonce
// the old regex rejected is now valid. The node returns no score at all for a non-canonical nonce
// and the computor forfeits its deposit, so this gate runs before anything reaches the verify queue.
export function isCanonicalAntNonce(nonce: string) {
    return /^01(?:0[1-9]|0a)(?:[0-5][0-9a-f]|6[0-4])[0-9a-f]{58}$/i.test(nonce);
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
