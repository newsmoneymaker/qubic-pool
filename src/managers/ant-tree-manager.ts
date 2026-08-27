import LOG from "../utils/logger";
import NodeManager from "./node-manager";
import { AntIdentityTreeNode, AntOwnNode, AntParentChoice } from "../types/type";
import {
    ANT_ROOT_INDEX_IN_TICK,
    ANT_ROOT_PARENT_SCORE,
    ANT_ROOT_TICK,
} from "../utils/bpp9000";
import { ComputorIdManager } from "./computor-id-manger";
import { ONE_SECOND } from "../consts/time";

// Everything here is an optimisation over mining from the root, and the root always works. So every
// failure - no operator key, a node that will not answer, an ANN we cannot confirm - resolves to
// "mine from the root" rather than to an error. The pool must never stop mining because the tree is
// unavailable.
namespace AntTreeManager {
    // A solution we broadcast, waiting to find out which tree node it became.
    interface PendingSolution {
        md5Hash: string;
        computorId: string;
        score: number;
        anchorTick: number;
        parentTick: number;
        parentSolutionIndexInTick: number;
        depth: number;
        annHex: string;
        resolveAttempts: number;
    }

    let nodesByComputor: Map<string, Map<string, AntOwnNode>> = new Map();
    let pending: PendingSolution[] = [];

    let operatorSeed = "";
    // Only nodes built with our key as their OPERATOR answer a tree read, and a pool's node list is
    // usually mixed. Picking at random would fail most of the time and look like the tree being
    // unavailable, so the ones that answer are remembered and preferred.
    let operatorCapableIps: Set<string> = new Set();
    let operatorRefusedIps: Set<string> = new Set();
    // Nodes get reconfigured, so a refusal is not held against an ip forever.
    let lastCapabilityReset = Date.now();
    const CAPABILITY_RESET_MS = ONE_SECOND * 600;
    // How many different nodes to try before concluding the tree is unreadable this round.
    const MAX_IPS_PER_ROUND = 4;
    // Consecutive rounds in which no node answered. Tree reads back off after enough of them and are
    // retried later; mining continues from the root throughout.
    let queryFailures: Map<string, number> = new Map();
    // Computors we have already reported as having no server-side ANNs to check against.
    let warnedUnverifiable: Set<string> = new Set();
    // The node that answered the last tree read; the ANN cross-check has to ask the same one.
    let readIp = "";
    const MAX_QUERY_FAILURES = 5;
    // Give up matching a solution to a tree node after this many polls. It was almost certainly
    // rejected - most likely the score did not reproduce on the node.
    const MAX_RESOLVE_ATTEMPTS = 6;
    // 1-in-N rounds branch from a random node instead of the best one, so the search does not
    // descend a single basin forever.
    const EXPLORE_ONE_IN = 8;

    export function init(seed: string) {
        operatorSeed = seed || "";
        if (!isEnabled()) {
            LOG(
                "warning",
                "OPERATOR_SEED is not set: the pool cannot read its identity trees and will mine " +
                    "depth-1 children from the root only"
            );
        }
    }

    // Tree walking needs an operator key the node accepts. Without one the pool is not broken, just
    // limited to depth 1.
    export function isEnabled() {
        return operatorSeed.length === 55;
    }

    function refKey(tick: number, index: number) {
        return `${tick}:${index}`;
    }

    function nodesOf(computorId: string) {
        let nodes = nodesByComputor.get(computorId);
        if (!nodes) {
            nodes = new Map();
            nodesByComputor.set(computorId, nodes);
        }
        return nodes;
    }

    // Called once a solution has been broadcast. The network it evolved is what a child of it would
    // inherit, so it is taken from the scorer now and held until the node tells us the solution's ref.
    export function notePendingSolution(solution: {
        md5Hash: string;
        computorId: string;
        resultScore: number;
        anchorTick: number;
        parentTick: number;
        parentSolutionIndexInTick: number;
    }) {
        if (!isEnabled()) return;

        const annHex = NodeManager.takeAntAnn(solution.md5Hash);
        if (!annHex) return;

        const parent = nodesOf(solution.computorId).get(
            refKey(solution.parentTick, solution.parentSolutionIndexInTick)
        );

        pending.push({
            md5Hash: solution.md5Hash,
            computorId: solution.computorId,
            score: solution.resultScore,
            anchorTick: solution.anchorTick,
            parentTick: solution.parentTick,
            parentSolutionIndexInTick: solution.parentSolutionIndexInTick,
            depth: (parent?.depth ?? 0) + 1,
            annHex,
            resolveAttempts: 0,
        });
    }

    // The listing carries no nonce and no pubkey, so a submission is matched on the fields it does
    // carry. Those are not unique in principle: two solutions with the same score on the same parent
    // and anchor are indistinguishable here, and attaching to the wrong one would mean mining
    // children off a network the node does not have. Ambiguous matches are therefore left unresolved
    // rather than guessed, and the ANN check below is what confirms an unambiguous one.
    function findMatches(
        entry: PendingSolution,
        listing: AntIdentityTreeNode[]
    ): AntIdentityTreeNode[] {
        return listing.filter(
            (node) =>
                node.score === entry.score &&
                node.anchorTick === entry.anchorTick &&
                node.depth === entry.depth &&
                node.parentTick === entry.parentTick &&
                node.parentSolutionIndexInTick ===
                    entry.parentSolutionIndexInTick
        );
    }

    // Candidate nodes for an operator-signed read, ones known to accept our key first.
    async function operatorIps(): Promise<string[]> {
        if (Date.now() - lastCapabilityReset > CAPABILITY_RESET_MS) {
            lastCapabilityReset = Date.now();
            operatorRefusedIps.clear();
        }

        const ips: string[] = [];
        for (let i = 0; i < MAX_IPS_PER_ROUND * 2 && ips.length < MAX_IPS_PER_ROUND; i++) {
            const ip = await NodeManager.getRandomIpFromList();
            if (ip && !ips.includes(ip)) ips.push(ip);
        }

        return ips.sort((a, b) => {
            const rank = (ip: string) =>
                operatorCapableIps.has(ip) ? 0 : operatorRefusedIps.has(ip) ? 2 : 1;
            return rank(a) - rank(b);
        });
    }

    async function resolveFor(computorId: string, ips: string[]) {
        let listing = null;
        for (const candidate of ips) {
            listing = await NodeManager.getAntIdentityTree(
                candidate,
                computorId,
                operatorSeed
            );
            if (listing) {
                operatorCapableIps.add(candidate);
                operatorRefusedIps.delete(candidate);
                readIp = candidate;
                break;
            }
            // A node that will not answer is almost always one without our operator key.
            operatorCapableIps.delete(candidate);
            operatorRefusedIps.add(candidate);
        }

        if (!listing) {
            const failures = (queryFailures.get(computorId) || 0) + 1;
            queryFailures.set(computorId, failures);
            if (failures === MAX_QUERY_FAILURES) {
                LOG(
                    "warning",
                    `identity tree unreadable for ${computorId} on any of ${ips.length} nodes ` +
                        `(is OPERATOR_SEED the key they were built with?); mining from the root`
                );
            }
            return;
        }
        queryFailures.set(computorId, 0);

        const nodes = nodesOf(computorId);
        const known = new Set(
            [...nodes.values()].map((n) =>
                refKey(n.selfTick, n.selfSolutionIndexInTick)
            )
        );

        const stillPending: PendingSolution[] = [];
        for (const entry of pending) {
            if (entry.computorId !== computorId) {
                stillPending.push(entry);
                continue;
            }

            const matches = findMatches(entry, listing).filter(
                (node) =>
                    !known.has(refKey(node.selfTick, node.selfSolutionIndexInTick))
            );

            if (matches.length !== 1) {
                entry.resolveAttempts++;
                if (matches.length > 1) {
                    LOG(
                        "warning",
                        `solution ${entry.md5Hash} matches ${matches.length} tree nodes; ` +
                            `leaving it unresolved rather than risk extending the wrong one`
                    );
                }
                if (entry.resolveAttempts < MAX_RESOLVE_ATTEMPTS) {
                    stillPending.push(entry);
                } else {
                    LOG(
                        "warning",
                        `solution ${entry.md5Hash} (score ${entry.score}, anchor ${entry.anchorTick}) ` +
                            `never appeared on chain; giving up on it`
                    );
                }
                continue;
            }

            const match = matches[0];
            const node: AntOwnNode = {
                selfTick: match.selfTick,
                selfSolutionIndexInTick: match.selfSolutionIndexInTick,
                parentTick: match.parentTick,
                parentSolutionIndexInTick: match.parentSolutionIndexInTick,
                score: match.score,
                depth: match.depth,
                childCount: match.childCount,
                anchorTick: match.anchorTick,
                annHex: entry.annHex,
                lutChecked: false,
                lutMismatch: false,
                lutUnverified: false,
            };
            nodes.set(refKey(node.selfTick, node.selfSolutionIndexInTick), node);
            known.add(refKey(node.selfTick, node.selfSolutionIndexInTick));

            // Registering it is what lets the scorer verify a child against it later.
            NodeManager.registerAntParentAnn(
                node.selfTick,
                node.selfSolutionIndexInTick,
                node.annHex
            );

            LOG(
                "node",
                `solution accepted: ${computorId.slice(0, 8)}… depth ${node.depth} ` +
                    `score ${node.score} ref ${node.selfTick}:${node.selfSolutionIndexInTick}`
            );
        }
        pending = stillPending;

        // Child counts move as others extend our nodes, and a full parent takes no more children.
        for (const entry of listing) {
            const node = nodes.get(
                refKey(entry.selfTick, entry.selfSolutionIndexInTick)
            );
            if (node) node.childCount = entry.childCount;
        }
    }

    // Confirms the network we hold for a node is the one the node recorded. A child mined from a
    // wrong local copy scores differently on chain: wasted work and a forfeited deposit every time.
    // One fetch per accepted solution, once.
    //
    // This is a cross-check, not a dependency: we computed these networks ourselves, so a node that
    // will not serve them back costs us the confirmation, not the ability to mine. Nodes only ever
    // keep a bounded live ANN pool, so NOT_FOUND is a normal answer rather than a fault.
    async function verifyLut(computorId: string, ip: string) {
        for (const node of nodesOf(computorId).values()) {
            if (node.lutChecked) continue;

            const stored = await NodeManager.getAntParentAnn(
                ip,
                node.selfTick,
                node.selfSolutionIndexInTick,
                operatorSeed
            );

            if (!stored.answered) {
                // No reply at all: transient, so leave it unchecked and come back to it.
                return;
            }

            node.lutChecked = true;

            if (!stored.annHex) {
                // The node answered and has nothing stored for this ref. Final: stop asking, keep
                // using our own copy, and say so once per computor so it is not silent.
                node.lutUnverified = true;
                if (!warnedUnverifiable.has(computorId)) {
                    warnedUnverifiable.add(computorId);
                    LOG(
                        "warning",
                        `node serves no stored ANN for ${computorId.slice(0, 8)}…'s solutions, so ` +
                            `they cannot be cross-checked; extending our own copies unverified`
                    );
                }
                continue;
            }

            if (stored.annHex.toLowerCase() !== node.annHex.toLowerCase()) {
                node.lutMismatch = true;
                LOG(
                    "warning",
                    `LUT mismatch on ${node.selfTick}:${node.selfSolutionIndexInTick}; ` +
                        `excluded from parent selection`
                );
            }
        }
    }

    // The parent the next job should extend. Falls back to the root whenever the tree cannot supply
    // a usable node, which is the normal case early in an epoch.
    export function selectParent(computorId: string): AntParentChoice {
        const root: AntParentChoice = {
            parentTick: ANT_ROOT_TICK,
            parentSolutionIndexInTick: ANT_ROOT_INDEX_IN_TICK,
            parentScore: ANT_ROOT_PARENT_SCORE,
            parentAnnHex: null,
            depth: 0,
        };
        if (!isEnabled()) return root;

        const cap = NodeManager.antContext?.maxChildrenPerParent ?? 0;
        const usable = [...nodesOf(computorId).values()].filter(
            (node) =>
                !node.lutMismatch &&
                node.annHex &&
                (cap === 0 || node.childCount < cap)
        );
        if (!usable.length) return root;

        // Mostly descend the best branch; occasionally jump elsewhere so one basin cannot trap the
        // whole search.
        const explore = Math.floor(Math.random() * EXPLORE_ONE_IN) === 0;
        const chosen = explore
            ? usable[Math.floor(Math.random() * usable.length)]
            : usable.reduce((best, node) =>
                  node.score < best.score ? node : best
              );

        return {
            parentTick: chosen.selfTick,
            parentSolutionIndexInTick: chosen.selfSolutionIndexInTick,
            parentScore: chosen.score,
            parentAnnHex: chosen.annHex,
            depth: chosen.depth,
        };
    }

    export function clear() {
        nodesByComputor.clear();
        pending = [];
        queryFailures.clear();
        warnedUnverifiable.clear();
        operatorCapableIps.clear();
        operatorRefusedIps.clear();
        NodeManager.clearAntParentAnn();
    }

    export function toJson() {
        const out: Record<string, any> = {};
        for (const [computorId, nodes] of nodesByComputor) {
            const all = [...nodes.values()];
            out[computorId] = {
                nodes: all.length,
                bestScore: all.length
                    ? Math.min(...all.map((n) => n.score))
                    : null,
                maxDepth: all.length ? Math.max(...all.map((n) => n.depth)) : 0,
                mismatched: all.filter((n) => n.lutMismatch).length,
                unverified: all.filter((n) => n.lutUnverified).length,
            };
        }
        return {
            enabled: isEnabled(),
            pending: pending.length,
            // Which nodes accept the operator key. All-refused is the usual reason tree mining is
            // not happening on a pool that has OPERATOR_SEED set.
            operatorNodes: {
                accepting: [...operatorCapableIps],
                refusing: [...operatorRefusedIps],
            },
            computors: out,
        };
    }

    // One pass: learn which tree nodes our submissions became, and confirm the networks we hold for
    // them. Separate from the timer so it can be driven directly.
    export async function pollOnce() {
        if (!isEnabled()) return;

        const ips = await operatorIps();
        if (!ips.length) return;

        for (const computorId of ComputorIdManager.getMiningIds()) {
            if ((queryFailures.get(computorId) || 0) >= MAX_QUERY_FAILURES) {
                // Backed off. Retried when the capability set resets, on an epoch change, or after a
                // restart; the root keeps working throughout.
                continue;
            }
            readIp = "";
            await resolveFor(computorId, ips);
            // Only the node that served the tree can be expected to serve the networks behind it.
            if (readIp) await verifyLut(computorId, readIp);
        }
    }

    export function watch() {
        if (!isEnabled()) return;

        let isProcessing = false;
        setInterval(async () => {
            if (isProcessing) return;
            isProcessing = true;
            try {
                await pollOnce();
            } catch (e: any) {
                LOG("error", "AntTreeManager.watch: " + e.message);
            } finally {
                isProcessing = false;
            }
        }, ONE_SECOND * 10);
    }
}

export default AntTreeManager;
