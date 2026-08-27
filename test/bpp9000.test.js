const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const bindings = require("bindings");
const { QubicHelper } = require("@qubic-lib/qubic-ts-library/dist/qubicHelper");
const net = require("node:net");
const { isCanonicalAntNonce } = require("../ts-build/utils/bpp9000");
const QatumServer = require("../ts-build/qatum/qatum-server").default;
const QatumEvents = require("../ts-build/qatum/qatum-events").default;
const Explorer = require("../ts-build/utils/explorer").default;
const NodeManager = require("../ts-build/managers/node-manager").default;
const { ComputorIdManager } = require("../ts-build/managers/computor-id-manger");

const addon = bindings("q");
const destination = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFXIB";

test("BPP9000 boundaries and canonical ant nonce", () => {
    assert.equal(addon.checkScore(4000, 4000, 1), true);
    assert.equal(addon.checkScore(4001, 4000, 1), false);
    assert.equal(addon.checkScore(0, 1, 1), true);
    assert.equal(addon.checkScore(4000, 4000, 0), false);

    // algo=01, L=nonce[1] in [1,10], K=nonce[2] in [0,100]. The ant rule frees K, which the
    // standalone rule pinned to 0.
    assert.equal(isCanonicalAntNonce("010100" + "0".repeat(58)), true);
    assert.equal(isCanonicalAntNonce("010a64" + "0".repeat(58)), true);
    assert.equal(isCanonicalAntNonce("010165" + "0".repeat(58)), false); // K = 101
    assert.equal(isCanonicalAntNonce("010b00" + "0".repeat(58)), false); // L = 11
    assert.equal(isCanonicalAntNonce("010000" + "0".repeat(58)), false); // L = 0
    assert.equal(isCanonicalAntNonce("000100" + "0".repeat(58)), false); // wrong algo
});

// The one check that gates everything else: the pool must reproduce the node's ant score bit-exactly.
// A mismatch means the node's recompute disagrees with the claimed score, which forfeits the
// computor's 1,000,000 QU deposit on EVERY submission. Vectors are core's own
// test/data/gt_ant_production.csv, copied verbatim; never regenerate them from this code.
test("ant scoring matches core ground truth", async () => {
    const rows = fs
        .readFileSync(path.join(__dirname, "data/gt_ant_production.csv"), "utf-8")
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => line.split(",").map((cell) => cell.trim()))
        .map(([chain, depth, pubkey, nonce, anchor, seed, score]) => ({
            depth: Number(depth),
            pubkey,
            nonce,
            anchor,
            seed,
            score: Number(score),
        }))
        // Depth > 0 inherits a parent ANN the pool does not carry until the tree walk lands.
        .filter((row) => row.depth === 0);

    assert.ok(rows.length > 0, "no depth-0 ground truth vectors");

    const helper = new QubicHelper();
    const expected = new Map();
    for (const row of rows) {
        row.id = await helper.getIdentity(Uint8Array.from(Buffer.from(row.pubkey, "hex")));
        // The verify callback correlates on md5Hash; any stable 32-char key works.
        row.key = row.nonce.slice(0, 32);
        expected.set(row.key, row);
    }

    // log() calls into a threadsafe function that initLogger owns; without it the verify thread aborts.
    addon.initLogger(() => {});

    const mismatches = [];
    await new Promise((resolve) => {
        let seen = 0;
        addon.initVerifyThread(1, path.join(__dirname, "../data/bpp9000.task"), (result) => {
            const row = expected.get(result.md5Hash);
            if (!row || result.resultScore !== row.score) {
                mismatches.push(`${result.md5Hash}: got ${result.resultScore}, want ${row && row.score}`);
            }
            if (++seen === rows.length) resolve();
        });
        setTimeout(() => {
            for (const row of rows) {
                addon.pushSolutionToVerifyQueue(
                    row.seed,
                    row.nonce,
                    row.id,
                    row.key,
                    row.anchor,
                    1000, // anchorTick: not part of the score, only the digest is
                    0, // parentTick        \ ANT_ROOT_TICK
                    0xffffffff // parentSolutionIndexInTick / ANT_ROOT_INDEX_IN_TICK
                );
            }
        }, 300);
    });
    addon.stopVerifyThread();

    assert.deepEqual(mismatches, []);
});

test("ant solution packets have the stage-1 broadcast shape", async () => {
    const secretSeed = "a".repeat(55);
    const identity = (await new QubicHelper().createIdPackage(secretSeed)).publicId;
    const packet = addon.prepareAntSolutionData(
        "010100" + "0".repeat(58),
        identity, // computor: owns the tree and funds the deposit
        secretSeed,
        identity, // pool signing identity
        0, // parentTick
        0xffffffff, // parentSolutionIndexInTick -> the virtual root
        12345, // anchorTick
        3900 // claimedScore
    );

    // 8-byte header + 96-byte BroadcastMessage envelope + 48-byte payload.
    assert.equal(packet.length, 152);
    // The header's declared size includes the 64-byte signature the caller appends.
    assert.equal(packet.readUIntLE(0, 3), 216);
});

// The node switches on the first byte of the gamming key to decide what a broadcast is. Get that
// wrong and every submission is read as some other message type and silently discarded, so decrypt
// the packet the same way the node does and check both the selector and the payload round-trip.
test("ant solution packets decrypt to MESSAGE_TYPE_ANT_SOLUTION", async () => {
    const secretSeed = "b".repeat(55);
    const helper = new QubicHelper();
    const poolIdentity = (await helper.createIdPackage(secretSeed)).publicId;
    // A different identity than the signer, so the node treats the message as unencrypted and the
    // shared-key half of the preimage is 32 zero bytes - the same branch a pool always takes.
    const computorId = (await helper.createIdPackage("c".repeat(55))).publicId;

    const nonce = "010a64" + "5b".repeat(29);
    const parentTick = 0;
    const parentIndex = 0xffffffff;
    const anchorTick = 73_912_345;
    const claimedScore = 3901;

    const packet = addon.prepareAntSolutionData(
        nonce,
        computorId,
        secretSeed,
        poolIdentity,
        parentTick,
        parentIndex,
        anchorTick,
        claimedScore
    );

    const gammingNonce = packet.subarray(8 + 64, 8 + 96);
    const encrypted = packet.subarray(8 + 96);
    assert.equal(encrypted.length, 48);

    const { K12 } = await require("@qubic-lib/qubic-ts-library").default.crypto;

    const sharedKeyAndGammingNonce = new Uint8Array(64);
    sharedKeyAndGammingNonce.set(gammingNonce, 32);
    const gammingKey = new Uint8Array(32);
    K12(sharedKeyAndGammingNonce, gammingKey, 32);

    // MESSAGE_TYPE_ANT_SOLUTION
    assert.equal(gammingKey[0], 3);

    const gamma = new Uint8Array(48);
    K12(gammingKey, gamma, 48);
    const payload = Buffer.from(encrypted.map((byte, i) => byte ^ gamma[i]));

    assert.equal(payload.readUInt32LE(0), parentTick);
    assert.equal(payload.readUInt32LE(4), parentIndex);
    assert.equal(payload.readUInt32LE(8), anchorTick);
    assert.equal(payload.readUInt32LE(12), claimedScore);
    assert.equal(payload.subarray(16).toString("hex"), nonce);
});

test("explorer reads ant solution transactions", () => {
    const nonce = "010164" + "22".repeat(29);
    // parentTick | parentSolutionIndexInTick | anchorTick | claimedScore, all little-endian uint32.
    const payload = Buffer.alloc(16);
    payload.writeUInt32LE(0, 0);
    payload.writeUInt32LE(0xffffffff, 4);
    payload.writeUInt32LE(73_900_000, 8);
    payload.writeUInt32LE(3901, 12);

    assert.deepEqual(
        Explorer.getAntSolutionDataFromTransaction({
            destId: destination,
            inputType: 12,
            inputHex: payload.toString("hex") + nonce,
        }),
        {
            parentTick: 0,
            parentSolutionIndexInTick: 0xffffffff,
            anchorTick: 73_900_000,
            claimedScore: 3901,
            nonce,
        }
    );

    // The standalone solution transaction (inputType 2) is not an ant solution; core drops those.
    assert.equal(
        Explorer.getAntSolutionDataFromTransaction({
            destId: destination,
            inputType: 2,
            inputHex: "11".repeat(32) + nonce,
        }),
        null
    );
});

test("difficulty and identity balancing use lower-is-better errors", () => {
    assert.throws(
        () => NodeManager.setDifficulty({ pool: 3900, net: 4000 }),
        /pool >= net/
    );
    NodeManager.setDifficulty({ pool: 4200, net: 4000 });

    const best = "A".repeat(60);
    const worst = "B".repeat(60);
    ComputorIdManager.addComputorId(best, { mining: true });
    ComputorIdManager.addComputorId(worst, { mining: true });
    ComputorIdManager.getComputorId(best).bcscore = 100;
    ComputorIdManager.getComputorId(worst).bcscore = 200;

    assert.equal(
        ComputorIdManager.tryLoadAllWorkersToComputorId().canBalanceHashrate,
        false
    );
    assert.equal(ComputorIdManager.getComputorId(worst).targetScore, 100);

    ComputorIdManager.removeComputorId(best);
    ComputorIdManager.removeComputorId(worst);
});

// The clean break, end to end on a real socket: a v1 client cannot build a solution the network
// accepts, so the server has to turn it away rather than hand it work it will waste CPU on. The
// version gate runs before any computor lookup, so this needs no node and no configured ids.
test("a v1 client is refused at subscribe", async () => {
    const port = 34567;
    await QatumServer.createServer(port);

    const subscribe = (packet) =>
        new Promise((resolve, reject) => {
            const socket = net.connect(port, "127.0.0.1", () => {
                socket.write(JSON.stringify(packet) + QatumEvents.DELIMITER);
            });
            socket.setEncoding("utf-8");
            let buffer = "";
            socket.on("data", (chunk) => {
                buffer += chunk;
                const at = buffer.indexOf(QatumEvents.DELIMITER);
                if (at === -1) return;
                socket.destroy();
                resolve(JSON.parse(buffer.slice(0, at)));
            });
            socket.on("error", reject);
            setTimeout(() => {
                socket.destroy();
                reject(new Error("no subscribe response"));
            }, 5000);
        });

    const wallet = "A".repeat(60);

    const v1 = await subscribe({
        id: QatumEvents.eventsId.SUBSCRIBE,
        wallet,
        worker: "legacy",
    });
    assert.equal(v1.id, QatumEvents.eventsId.SUBSCRIBE);
    assert.equal(v1.result, false);
    assert.match(v1.error, /qatum v2 required/);

    // A v2 client gets past the gate. It still fails here for want of a computor id, which is the
    // next check - what matters is that the version is no longer what stops it.
    const v2 = await subscribe({
        id: QatumEvents.eventsId.SUBSCRIBE,
        wallet,
        worker: "current",
        protocolVersion: QatumEvents.PROTOCOL_VERSION,
    });
    assert.equal(v2.result, false);
    assert.equal(v2.error, "No computor id available");
});

// Publishing past the freshness window is not a missed opportunity, it is a 1,000,000 QU loss: the
// node answers RejectStale and keeps the computor's deposit. So an aged solution has to leave the
// queue unsent.
test("a stale-anchored solution is dropped instead of submitted", async () => {
    const NodeManagerModule = require("../ts-build/managers/node-manager").default;

    NodeManagerModule.antContext = {
        spectrumDigest: "a".repeat(64),
        ...NodeManagerModule.getTaskHashes(),
        threshold: 4000,
        freshnessWindow: 15000,
        solutionCount: 0,
        freeAnnSlotsCount: 0,
        maxChildrenPerParent: 0,
        epoch: 228,
    };
    NodeManagerModule.lastHighestTick = 1_000_000;

    const make = (anchorTick) => ({
        seed: "b".repeat(64),
        nonce: "010a64" + "c".repeat(58),
        computorId: "D".repeat(60),
        md5Hash: `anchor-${anchorTick}`,
        submittedAt: Date.now(),
        from: "test",
        anchorTick,
        anchorDigest: "e".repeat(64),
        parentTick: 0,
        parentSolutionIndexInTick: 0xffffffff,
        parentScore: 0xffffffff,
        algo: 1,
        resultScore: 3900,
        isSolution: true,
        isWritten: false,
        isShare: false,
    });

    // Fresh, exactly at the margin, and long expired.
    NodeManagerModule.solutionsToSubmitQueue.length = 0;
    NodeManagerModule.solutionsToSubmitQueue.push(
        make(1_000_000 - 20_000), // older than the whole window
        make(1_000_000 - 14_500), // inside the window but past the in-flight margin
        make(1_000_000 - 100) // fresh
    );

    NodeManager.watchAndSubmitSolution();

    // The submit timer runs twice a second; two ticks are enough to retire both stale entries.
    await new Promise((resolve) => setTimeout(resolve, 2000));

    const left = NodeManagerModule.solutionsToSubmitQueue.map((s) => s.md5Hash);
    assert.ok(
        !left.includes("anchor-980000"),
        "a solution older than the freshness window must not stay queued"
    );
    assert.ok(
        !left.includes("anchor-985500"),
        "a solution inside the in-flight margin must not stay queued"
    );
});

test("verification refuses a missing BPP9000 task before starting", () => {
    assert.throws(
        () => addon.initVerifyThread(1, "/missing/bpp9000.task", () => {}),
        /missing or has the wrong size/
    );
});
