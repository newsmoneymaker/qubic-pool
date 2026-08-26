const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const bindings = require("bindings");
const { QubicHelper } = require("@qubic-lib/qubic-ts-library/dist/qubicHelper");
const { isCanonicalAntNonce } = require("../ts-build/utils/bpp9000");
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

test("verification refuses a missing BPP9000 task before starting", () => {
    assert.throws(
        () => addon.initVerifyThread(1, "/missing/bpp9000.task", () => {}),
        /missing or has the wrong size/
    );
});
