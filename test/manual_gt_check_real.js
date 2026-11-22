const fs = require("node:fs");
const path = require("node:path");
const bindings = require("bindings");
const { QubicHelper } = require("@qubic-lib/qubic-ts-library/dist/qubicHelper");

const addon = bindings("q");

async function main() {
    const csvPath = process.argv[2] || "/root/claude/qubic-core-test-data/gt_ant_production.csv";
    const taskPath = process.argv[3] || "/root/claude/qubic-core-data/bpp9000.task";
    const maxRows = process.argv[4] ? Number(process.argv[4]) : Infinity;

    const rows = fs
        .readFileSync(csvPath, "utf-8")
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => line.split(",").map((cell) => cell.trim()))
        .map(([chain, depth, pubkey, nonce, anchor, seed, shift, score]) => ({
            depth: Number(depth),
            pubkey,
            nonce,
            anchor,
            seed,
            score: Number(score),
        }))
        .filter((row) => row.depth === 0)
        .slice(0, maxRows);

    console.log("depth-0 rows to check:", rows.length);

    const helper = new QubicHelper();
    const expected = new Map();
    for (const row of rows) {
        row.id = await helper.getIdentity(Uint8Array.from(Buffer.from(row.pubkey, "hex")));
        row.key = row.nonce.slice(0, 32);
        expected.set(row.key, row);
    }

    addon.initLogger((msg) => console.log("[log]", msg));

    const mismatches = [];
    let seen = 0;
    await new Promise((resolve, reject) => {
        try {
            addon.initVerifyThread(1, taskPath, (result) => {
                const row = expected.get(result.md5Hash);
                if (!row || result.resultScore !== row.score) {
                    mismatches.push(`${result.md5Hash}: got ${result.resultScore}, want ${row && row.score}`);
                    console.log("MISMATCH", result.md5Hash, "got", result.resultScore, "want", row && row.score);
                }
                if (++seen === rows.length) resolve();
            });
        } catch (e) {
            console.log("initVerifyThread THREW:", e.message);
            reject(e);
            return;
        }
        setTimeout(() => {
            for (const row of rows) {
                addon.pushSolutionToVerifyQueue(row.seed, row.nonce, row.id, row.key, row.anchor, 1000, 0, 0xffffffff);
            }
        }, 300);
        setTimeout(() => {
            console.log("timeout, seen=", seen, "of", rows.length);
            resolve();
        }, 3600000);
    });
    addon.stopVerifyThread();

    console.log(`RESULT: ${rows.length - mismatches.length}/${rows.length} matched`);
    process.exit(mismatches.length === 0 && seen === rows.length ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(2); });
