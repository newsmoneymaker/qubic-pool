const fs = require("node:fs");
const path = require("node:path");
const bindings = require("bindings");
const { QubicHelper } = require("@qubic-lib/qubic-ts-library/dist/qubicHelper");

const addon = bindings("q");

async function main() {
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
        .filter((row) => row.depth === 0);

    console.log("depth-0 rows:", rows.length);
    console.log("sample row:", JSON.stringify(rows[0]));
    console.log("lens: pubkey", rows[0].pubkey.length, "nonce", rows[0].nonce.length, "anchor", rows[0].anchor.length, "seed", rows[0].seed.length);

    const helper = new QubicHelper();
    const expected = new Map();
    for (const row of rows) {
        row.id = await helper.getIdentity(Uint8Array.from(Buffer.from(row.pubkey, "hex")));
        row.key = row.nonce.slice(0, 32);
        expected.set(row.key, row);
    }

    addon.initLogger((msg) => console.log("[log]", msg));

    const mismatches = [];
    await new Promise((resolve) => {
        let seen = 0;
        try {
            addon.initVerifyThread(1, path.join(__dirname, "../data/bpp9000.task"), (result) => {
                const row = expected.get(result.md5Hash);
                console.log("got", JSON.stringify(result), "want=", row && row.score);
                if (!row || result.resultScore !== row.score) {
                    mismatches.push(`${result.md5Hash}: got ${result.resultScore}, want ${row && row.score}`);
                }
                if (++seen === rows.length) resolve();
            });
            console.log("initVerifyThread returned ok");
        } catch (e) {
            console.log("initVerifyThread THREW:", e.message);
            resolve();
            return;
        }
        setTimeout(() => {
            console.log("pushing", rows.length, "solutions");
            for (const row of rows) {
                try {
                    addon.pushSolutionToVerifyQueue(
                        row.seed,
                        row.nonce,
                        row.id,
                        row.key,
                        row.anchor,
                        1000,
                        0,
                        0xffffffff
                    );
                } catch (e) {
                    console.log("push THREW:", e.message);
                }
            }
            console.log("push loop done");
        }, 300);
        setTimeout(() => {
            console.log("giving up waiting after 180s, seen=", seen);
            resolve();
        }, 180000);
    });
    addon.stopVerifyThread();

    console.log("MISMATCHES:", mismatches.length);
    for (const m of mismatches) console.log(" ", m);
    process.exit(mismatches.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(2); });
