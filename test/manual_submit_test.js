const net = require("node:net");
const bindings = require("bindings");
const addon = bindings("q");

const IDENTITY = "MZGAPECIOPMMVBRHYAZTUSCYWZQAPFXVBHMBPJVEVCEYVSBYLUSEMSZBRVYE";
const DELIMITER = "\n";

function send(socket, obj) {
    socket.write(JSON.stringify(obj) + DELIMITER);
}

const socket = net.connect(3001, "127.0.0.1", () => {
    console.log("connected, subscribing...");
    send(socket, { id: 1, wallet: IDENTITY, worker: "testworker", protocolVersion: 2 });
});

socket.setEncoding("utf-8");
let buffer = "";
let job = null;
let computorId = null;
let seed = null;

socket.on("data", (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf(DELIMITER)) !== -1) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        console.log("RECV:", JSON.stringify(msg).slice(0, 300));
        if (msg.id === 1) {
            console.log("subscribe result:", msg.result, msg.error);
        } else if (msg.id === 2) {
            computorId = msg.computorId;
        } else if (msg.id === 3) {
            seed = msg.seed;
        } else if (msg.id === 7) {
            job = msg;
            tryMine();
        } else if (msg.id === 4) {
            console.log("SUBMIT RESPONSE:", JSON.stringify(msg));
            process.exit(msg.result ? 0 : 1);
        }
    }
});

socket.on("error", (e) => { console.log("socket error:", e.message); process.exit(2); });

let mining = false;
function tryMine() {
    if (mining || !job || !computorId || !seed) return;
    mining = true;
    console.log("job received, computing a real score (this takes real CPU time)...");
    console.log("job:", JSON.stringify(job));

    // A canonical ant nonce: algo=1, L in [1,10], mode=WIRING(2), top bits clear, K<=numberOfMutations.
    // nonce[0]=0x01 (algo), nonce[1]: L=5 in low nibble, mode=2 in high nibble -> 0x25. nonce[2]=K=1 (small, fast-ish).
    const nonce = Buffer.alloc(32, 0);
    nonce[0] = 0x01;
    nonce[1] = 0x25; // L=5, mode=WIRING
    nonce[2] = 0x01; // K=1
    // rest stays zero -- a valid, if arbitrary, nonce tail.
    const nonceHex = nonce.toString("hex");

    addon.initLogger((t, m) => console.log("[addonlog]", t, m));
    let seen = false;
    const key = nonceHex.slice(0, 32);
    addon.initVerifyThread(1, "data/bpp9000.task", (result) => {
        if (result.md5Hash !== key) return;
        seen = true;
        console.log("computed score:", result.resultScore);
        addon.stopVerifyThread();
        if (result.resultScore === 0xffffffff) {
            console.log("invalid score, not submitting");
            process.exit(1);
            return;
        }
        send(socket, {
            id: 4,
            nonce: nonceHex,
            seed: seed,
            computorId: computorId,
            jobId: job.jobId,
            claimedScore: result.resultScore,
        });
        console.log("submitted, waiting for response...");
    });
    setTimeout(() => {
        addon.pushSolutionToVerifyQueue(
            seed,
            nonceHex,
            computorId,
            key,
            job.anchorDigest,
            job.anchorTick,
            job.parentTick,
            job.parentSolutionIndexInTick
        );
    }, 300);
    setTimeout(() => {
        if (!seen) {
            console.log("timed out waiting for score computation");
            process.exit(3);
        }
    }, 600000);
}

setTimeout(() => {
    console.log("overall timeout");
    process.exit(4);
}, 650000);
