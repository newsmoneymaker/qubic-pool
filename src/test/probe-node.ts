// Read-only ant colony probe against a live qubic node. Manual, like test-stratum - it needs a real
// node, so it is not part of `npm test`.
//
//   node ts-build/test/probe-node.js [ip ...]     (defaults to NODE_IPS)
//
// This is the pre-flight an operator should run before pointing the pool at a node: it answers
// whether the node speaks the ant queries, whether our pinned task is the one it scores against, and
// whether an anchor can be resolved. All three have to hold before a single solution is worth mining.
import "dotenv/config";
import bindings from "bindings";

const addon: any = bindings("q");

interface EpochContext {
    spectrumDigest: string;
    topologyHash: string;
    dataHash: string;
    threshold: number;
    freshnessWindow: number;
    solutionCount: number;
    freeAnnSlotsCount: number;
    maxChildrenPerParent: number;
    epoch: number;
}

async function probe(ip: string, taskHashes: { topologyHash: string; dataHash: string }) {
    console.log(`\n=== ${ip} ===`);

    const info = await new Promise<{ seed: string; tick: number }>((resolve) =>
        addon.getMiningCurrentMiningSeed(ip, (seed: string, tick: number) =>
            resolve({ seed, tick })
        )
    );
    if (info.seed === "-1" || !info.tick) {
        console.log("unreachable or not synced");
        return;
    }
    console.log(`tick ${info.tick}`);

    const context = await new Promise<EpochContext | null>((resolve) =>
        addon.getAntEpochContext(ip, resolve)
    );
    if (!context) {
        console.log("REQUEST_ANT_EPOCH_CONTEXT: no answer — ant colony not enabled on this node?");
        return;
    }

    console.log(
        `epoch ${context.epoch}, threshold ${context.threshold}, freshness window ` +
            `${context.freshnessWindow}, child cap ${context.maxChildrenPerParent || "unbound"}, ` +
            `${context.solutionCount} solutions so far`
    );

    // The seed the pool mines with must be the digest every root is derived from, or the node
    // recomputes a different score for every solution we submit.
    const seedMatches =
        context.spectrumDigest.toLowerCase() === info.seed.toLowerCase();
    const taskMatches =
        context.topologyHash === taskHashes.topologyHash &&
        context.dataHash === taskHashes.dataHash;

    console.log(`  spectrum digest is the mining seed: ${seedMatches ? "yes" : "NO"}`);
    console.log(`  node scores our pinned task:        ${taskMatches ? "yes" : "NO"}`);
    if (!taskMatches) {
        console.log(`    node topology ${context.topologyHash}`);
        console.log(`    ours          ${taskHashes.topologyHash}`);
        console.log(`    node data     ${context.dataHash}`);
        console.log(`    ours          ${taskHashes.dataHash}`);
    }

    const started = Date.now();
    const anchor = await new Promise<{ tick: number; digest: string } | null>(
        (resolve) => addon.resolveAntAnchor(ip, info.tick - 1, 50, resolve)
    );
    console.log(
        anchor
            ? `  anchor: tick ${anchor.tick} (${info.tick - anchor.tick} behind tip) ` +
                  `digest ${anchor.digest} [${Date.now() - started}ms]`
            : "  anchor: none in the last 50 ticks"
    );

    console.log(
        seedMatches && taskMatches && anchor
            ? "  -> ready to mine against this node"
            : "  -> NOT usable; fix the above before mining"
    );
}

async function main() {
    addon.initLogger(() => {});
    const taskHashes = addon.getBpp9000TaskHashes();
    console.log(`our task: topology ${taskHashes.topologyHash}`);
    console.log(`          data     ${taskHashes.dataHash}`);

    const ips = (
        process.argv.slice(2).length
            ? process.argv.slice(2)
            : (process.env.NODE_IPS || "").split(",")
    )
        .map((ip) => ip.trim())
        .filter(Boolean);

    if (!ips.length) {
        console.error("no ips: pass them as arguments or set NODE_IPS");
        process.exit(1);
    }

    for (const ip of ips) {
        await probe(ip, taskHashes);
    }
    process.exit(0);
}

main();
