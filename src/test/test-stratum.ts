// Manual smoke client for a running qatum server. Not part of `npm test` - it needs a live pool.
//
//   node ts-build/test/test-stratum.js
//
// It does two things: proves a v1 client is refused (the clean break), then subscribes as v2, waits
// for a job, and submits a nonce against it. The nonce is not mined, so the pool's re-score rejects
// it - which is the point: it exercises the submit path without needing real work.
import "dotenv/config";
import net from "net";
import QatumEvents from "../qatum/qatum-events";
import { isCanonicalAntNonce } from "../utils/bpp9000";

const WALLET = "AAAJYLCWSGXJBERNBNIFQRSUZPBDKBMEVZGKMZQKYCKWLUHBCJBWAQAAZHIL";
const PORT = Number(process.env.QATUM_PORT);

function readPackets(socket: net.Socket, onPacket: (packet: any) => void) {
    let buffer = "";
    socket.on("data", (data) => {
        buffer += data.toString();
        while (buffer.includes(QatumEvents.DELIMITER)) {
            const at = buffer.indexOf(QatumEvents.DELIMITER);
            const raw = buffer.slice(0, at);
            buffer = buffer.slice(at + 1);
            try {
                onPacket(JSON.parse(raw));
            } catch {
                console.error("unparseable packet:", raw);
            }
        }
    });
}

// A canonical ant nonce: algo 01, L in [1, 10], K in [0, 100], then random bytes.
function randomAntNonce() {
    const L = (1 + Math.floor(Math.random() * 10)).toString(16).padStart(2, "0");
    const K = Math.floor(Math.random() * 101)
        .toString(16)
        .padStart(2, "0");
    let tail = "";
    for (let i = 0; i < 29; i++) {
        tail += Math.floor(Math.random() * 256)
            .toString(16)
            .padStart(2, "0");
    }
    const nonce = `01${L}${K}${tail}`;
    if (!isCanonicalAntNonce(nonce)) throw new Error(`built a non-canonical nonce: ${nonce}`);
    return nonce;
}

// A v1 client cannot build a solution the network accepts, so the server must turn it away rather
// than hand it work.
function checkV1IsRefused(): Promise<void> {
    return new Promise((resolve) => {
        const socket = net.connect(PORT, "0.0.0.0", () => {
            socket.write(
                JSON.stringify({
                    id: QatumEvents.eventsId.SUBSCRIBE,
                    wallet: WALLET,
                    worker: "legacy-v1",
                }) + QatumEvents.DELIMITER
            );
        });

        readPackets(socket, (packet) => {
            if (packet.id !== QatumEvents.eventsId.SUBSCRIBE) return;
            console.log(
                packet.result
                    ? "FAIL: the server accepted a v1 subscribe"
                    : `ok: v1 refused — ${packet.error}`
            );
            socket.destroy();
            resolve();
        });
    });
}

function mineOneJob() {
    const socket = net.connect(PORT, "0.0.0.0", () => {
        console.log("connected, subscribing as v2");
        socket.write(
            JSON.stringify({
                id: QatumEvents.eventsId.SUBSCRIBE,
                wallet: WALLET,
                worker: "test-v2",
                protocolVersion: QatumEvents.PROTOCOL_VERSION,
            }) + QatumEvents.DELIMITER
        );
    });

    readPackets(socket, (packet) => {
        console.log(packet);

        if (packet.id === QatumEvents.eventsId.SUBSCRIBE && !packet.result) {
            console.error("subscribe refused:", packet.error);
            socket.destroy();
            return;
        }

        if (packet.id !== QatumEvents.eventsId.NEW_JOB) return;

        // The pool re-scores every submission, so this unmined nonce is expected to come back
        // rejected. What is being checked is that the submit path accepts the packet shape.
        socket.write(
            JSON.stringify({
                id: QatumEvents.eventsId.SUBMIT,
                nonce: randomAntNonce(),
                seed: packet.seed,
                computorId: packet.computorId,
                jobId: packet.jobId,
                claimedScore: packet.threshold,
            }) + QatumEvents.DELIMITER
        );

        socket.write(
            JSON.stringify({
                id: QatumEvents.eventsId.REPORT_HASHRATE,
                computorId: packet.computorId,
                hashrate: 1,
            }) + QatumEvents.DELIMITER
        );
    });
}

checkV1IsRefused().then(mineOneJob);
