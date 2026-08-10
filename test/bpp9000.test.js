const test = require("node:test");
const assert = require("node:assert/strict");
const bindings = require("bindings");
const { QubicHelper } = require("@qubic-lib/qubic-ts-library/dist/qubicHelper");
const { isCanonicalBpp9000Nonce } = require("../ts-build/utils/bpp9000");
const Explorer = require("../ts-build/utils/explorer").default;
const NodeManager = require("../ts-build/managers/node-manager").default;
const { ComputorIdManager } = require("../ts-build/managers/computor-id-manger");

const addon = bindings("q");
const destination = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFXIB";

test("BPP9000 boundaries and canonical nonce", () => {
    assert.equal(addon.checkScore(3838, 3838, 1), true);
    assert.equal(addon.checkScore(3839, 3838, 1), false);
    assert.equal(addon.checkScore(0, 1, 1), true);
    assert.equal(addon.checkScore(3838, 3838, 0), false);

    assert.equal(
        isCanonicalBpp9000Nonce(
            "0101000000000000000000000000000000000000000000000000000000000000"
        ),
        true
    );
    assert.equal(
        isCanonicalBpp9000Nonce(
            "010b000000000000000000000000000000000000000000000000000000000000"
        ),
        false
    );
    assert.equal(
        isCanonicalBpp9000Nonce(
            "0001000000000000000000000000000000000000000000000000000000000000"
        ),
        false
    );
});

test("Core solution packets carry the score", async () => {
    const secretSeed = "a".repeat(55);
    const identity = (await new QubicHelper().createIdPackage(secretSeed)).publicId;
    const packet = addon.prepareSolutionData(
        "0101000000000000000000000000000000000000000000000000000000000000",
        "01".padEnd(64, "0"),
        identity,
        secretSeed,
        identity,
        3838
    );

    assert.equal(packet.length, 172);
    assert.equal(packet.readUIntLE(0, 3), 236);
});

test("explorer reads legacy and score-bearing solution inputs", () => {
    const seed = "11".repeat(32);
    const nonce = "010100" + "22".repeat(29);
    const transaction = {
        destId: destination,
        inputType: 2,
        inputHex: seed + nonce,
    };

    assert.deepEqual(Explorer.getSolutionDataFromTransaction(transaction), {
        miningSeed: seed,
        nonce,
    });
    transaction.inputHex += "7856341200000000";
    assert.deepEqual(Explorer.getSolutionDataFromTransaction(transaction), {
        miningSeed: seed,
        nonce,
    });
});

test("difficulty and identity balancing use lower-is-better errors", () => {
    assert.throws(
        () => NodeManager.setDifficulty({ pool: 3800, net: 3838 }),
        /pool >= net/
    );
    NodeManager.setDifficulty({ pool: 4000, net: 3838 });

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
