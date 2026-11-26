import net from "net";
import tls from "tls";
import fs from "fs";
import LOG from "../utils/logger";
import { QatumSocket } from "../types/type";
import { randomUUID } from "crypto";
import QatumEvents from "./qatum-events";
import QatumInterface from "./qatum-interface";
import { ComputorIdManager } from "../managers/computor-id-manger";
import NodeManager from "../managers/node-manager";
import { SocketManager } from "../managers/socket-manager";
import { SolutionManager } from "../managers/solution-manager";
import WorkerManager from "../managers/worker-manager";
import { RateLimiterMemory } from "rate-limiter-flexible";
import { isCanonicalAntNonce } from "../utils/bpp9000";
import AntJobManager from "../managers/ant-job-manager";

const rateLimitOptions = {
    points: 10,
    duration: 1,
};

const rateLimiter = new RateLimiterMemory(rateLimitOptions);
const HEX_32_BYTES = /^[0-9a-f]{64}$/i;

namespace QatumServer {
    // tlsPort is optional: some networks' DPI kills a long-lived plain TCP connection that doesn't
    // look like TLS (confirmed on a real user's home network -- see
    // user-home-network-dpi-issue memory). Both servers share the exact same connection handler --
    // a tls.TLSSocket is a net.Socket subclass, every call the handler makes already works on either.
    export async function createServer(port: number, tlsPort?: number): Promise<void> {
        const handleConnection = (socket: net.Socket) => {
            let qatumSocket = socket as QatumSocket;
            qatumSocket.randomUUID = randomUUID();
            socket.setKeepAlive(true);
            socket.setEncoding("utf-8");
            let buffer: string = "";

            const handler = async (data: string) => {
                let jsonObj = JSON.parse(data);
                switch (jsonObj.id) {
                    case QatumEvents.eventsId.SUBSCRIBE:
                        {
                            try {
                                if (qatumSocket.isConnected) {
                                    throw new Error("already subscribed");
                                }

                                let jsonObjTyped =
                                    jsonObj as QatumInterface.Client.SubscribePacket;

                                // Clean break: ant colony changed the job and submit shapes, and the
                                // network drops the solutions a v1 client can build, so refusing is
                                // kinder than letting it burn CPU on work that can never be accepted.
                                const version = jsonObjTyped.protocolVersion;
                                if (
                                    version !== QatumEvents.PROTOCOL_VERSION &&
                                    version !== QatumEvents.PROTOCOL_VERSION_ROOT_ONLY
                                ) {
                                    throw new Error(
                                        `qatum v${QatumEvents.PROTOCOL_VERSION} required: ant-colony mining, please update Qiner`
                                    );
                                }
                                // v2 clients mine from the root only. They still work - they just
                                // never get a job that inherits a parent network.
                                qatumSocket.supportsTreeJobs =
                                    version === QatumEvents.PROTOCOL_VERSION;

                                qatumSocket.wallet = jsonObjTyped.wallet;
                                qatumSocket.worker = jsonObjTyped.worker;
                                let candicateId =
                                    ComputorIdManager.getLowestHashrateActiveComputorId();
                                if (!candicateId) {
                                    qatumSocket.write(
                                        QatumEvents.getAcceptedSubscribePacket(
                                            false,
                                            "No computor id available"
                                        )
                                    );
                                    return;
                                }
                                WorkerManager.createWorker(
                                    qatumSocket.wallet,
                                    qatumSocket.randomUUID,
                                    qatumSocket.worker
                                );
                                qatumSocket.write(
                                    QatumEvents.getAcceptedSubscribePacket(
                                        true,
                                        null,
                                        NodeManager.getTaskHashes()
                                    )
                                );
                                qatumSocket.write(
                                    QatumEvents.getNewDifficultyPacket(
                                        NodeManager.difficulty.pool
                                    )
                                );
                                qatumSocket.write(
                                    QatumEvents.getNewComputorIdPacket(
                                        candicateId
                                    )
                                );
                                qatumSocket.write(
                                    QatumEvents.getNewSeedPacket(
                                        NodeManager.getMiningSeed()
                                    )
                                );
                                qatumSocket.computorId = candicateId;
                                qatumSocket.isConnected = true;
                                SocketManager.addSocket(qatumSocket);

                                // Without a job the worker has no anchor and cannot mine; it simply
                                // waits for the next one rather than guessing.
                                AntJobManager.sendJobTo(
                                    qatumSocket,
                                    candicateId
                                );
                            } catch (e: any) {
                                qatumSocket.write(
                                    QatumEvents.getAcceptedSubscribePacket(
                                        false,
                                        e.message
                                    )
                                );
                            }
                        }
                        break;
                    case QatumEvents.eventsId.SUBMIT:
                        {
                            let jsonObjTyped =
                                jsonObj as QatumInterface.Client.SubmitPacket;
                            try {
                                await rateLimiter
                                    .consume(
                                        (socket.remoteAddress as string) ||
                                            "unknown",
                                        1
                                    )
                                    .then((rateLimiterRes) => {
                                        if (
                                            rateLimiterRes.remainingPoints <= 0
                                        ) {
                                            throw new Error("");
                                        }
                                    })
                                    .catch((e) => {
                                        throw new Error(
                                            `rate limit exceeded ip ${socket.remoteAddress}`
                                        );
                                    });

                                if (!qatumSocket.isConnected) {
                                    throw new Error("worker not subscribed");
                                }

                                if (
                                    jsonObjTyped.computorId.length !== 60 ||
                                    !HEX_32_BYTES.test(jsonObjTyped.seed) ||
                                    !isCanonicalAntNonce(jsonObjTyped.nonce)
                                ) {
                                    throw new Error(
                                        "invalid submit packet (canonical ant nonce required)"
                                    );
                                }

                                // Accept any job whose anchor is still inside the node's freshness
                                // window, not just the current one: jobs rotate every few hundred
                                // ticks while an anchor lives for thousands, and failing a submit on
                                // rotation would discard every walk in flight at that moment.
                                const storedJob = AntJobManager.getJob(
                                    jsonObjTyped.jobId
                                );
                                if (!storedJob) {
                                    throw new Error("unknown job");
                                }
                                // A v2 worker was handed a root view of this job, so that is the
                                // parent its nonce was actually mined against.
                                const job = AntJobManager.effectiveJobFor(
                                    qatumSocket,
                                    storedJob
                                );
                                if (
                                    !AntJobManager.isJobAcceptable(
                                        job,
                                        NodeManager.lastHighestTick
                                    )
                                ) {
                                    throw new Error("job anchor is stale");
                                }
                                if (
                                    !Number.isInteger(
                                        jsonObjTyped.claimedScore
                                    ) ||
                                    jsonObjTyped.claimedScore < 0 ||
                                    jsonObjTyped.claimedScore > job.threshold
                                ) {
                                    throw new Error(
                                        "claimed score is above the epoch threshold"
                                    );
                                }

                                if (
                                    jsonObjTyped.seed.toLocaleLowerCase() !==
                                        NodeManager.getMiningSeed().toLocaleLowerCase() ||
                                    /^0{64}$/.test(jsonObjTyped.seed)
                                ) {
                                    if (!process.env.QATUM_ACCEPT_ALL_SEED)
                                        throw new Error("invalid seed");
                                }

                                if (
                                    !ComputorIdManager.getComputorId(
                                        jsonObjTyped.computorId
                                    )
                                ) {
                                    throw new Error("invalid computor id");
                                }

                                let pushOk =
                                    await SolutionManager.pushToPendingToGetInQueue(
                                        jsonObjTyped.seed,
                                        jsonObjTyped.nonce,
                                        jsonObjTyped.computorId,
                                        qatumSocket.wallet,
                                        qatumSocket.randomUUID,
                                        job
                                    );

                                if (!pushOk) {
                                    throw new Error("duplicate solution");
                                }

                                qatumSocket.write(
                                    QatumEvents.getSubmitResultPacket(true)
                                );
                            } catch (e: any) {
                                qatumSocket.write(
                                    QatumEvents.getSubmitResultPacket(
                                        false,
                                        e.message
                                    )
                                );
                            }
                        }
                        break;
                    case QatumEvents.eventsId.REPORT_HASHRATE:
                        {
                            try {
                                if (!qatumSocket.isConnected) {
                                    throw new Error("worker not subscribed");
                                }

                                let jsonObjTyped =
                                    jsonObj as QatumInterface.Client.ReportHashratePacket;

                                ComputorIdManager.updateHashrate(
                                    jsonObjTyped.computorId ||
                                        qatumSocket.computorId,
                                    qatumSocket.randomUUID,
                                    jsonObjTyped.hashrate
                                );
                                WorkerManager.updateHashrate(
                                    qatumSocket.wallet,
                                    qatumSocket.randomUUID,
                                    jsonObjTyped.hashrate
                                );
                            } catch (e: any) {
                                LOG(
                                    "error",
                                    `QatumServer.createServer.handler.REPORT_HASHRATE: ` +
                                        e.message
                                );
                            }
                        }
                        break;
                    default:
                        socket.destroy();
                        break;
                }
            };

            socket.on("data", (data) => {
                // Prevent ddos
                if (Buffer.byteLength(data, "utf8") > 10240) {
                    return socket.destroy();
                }

                buffer += data;
                let dindex = buffer.indexOf(QatumEvents.DELIMITER);

                while (dindex > -1) {
                    try {
                        let string = buffer.substring(0, dindex);
                        // handler is async: a throw before its first await (e.g. JSON.parse on a
                        // malformed/empty line) becomes a REJECTED PROMISE, not a synchronous throw --
                        // this try/catch alone does not see it. Without this .catch, one bad line from
                        // any client turns into an unhandled rejection that kills the whole process
                        // (confirmed: reproduced the exact crash with a real test client).
                        handler(string).catch((e: any) => {
                            LOG("error", "QatumServer.createServer: " + e.message);
                        });
                    } catch (e: any) {
                        LOG("error", "QatumServer.createServer: " + e.message);
                    }

                    buffer = buffer.substring(
                        dindex + QatumEvents.DELIMITER.length
                    );
                    dindex = buffer.indexOf(QatumEvents.DELIMITER);
                }
            });

            socket.on("error", (err) => {
                if (err.message === "read ECONNRESET") {
                    return;
                }

                LOG("error", "QatumServer.createServer: " + err.message);
            });

            socket.on("close", () => {
                WorkerManager.setInactive(
                    qatumSocket.wallet,
                    qatumSocket.randomUUID
                );
                SocketManager.removeSocket(qatumSocket);
                ComputorIdManager.removeWorker("", qatumSocket.randomUUID);
            });
        };

        const server = net.createServer(handleConnection);
        server.listen(port, () => {
            LOG("stum", `qatum server is listening on port ${port}`);
        });

        if (tlsPort) {
            const tlsServer = tls.createServer(
                {
                    cert: fs.readFileSync("/root/claude/pool/ssl/fullchain.pem"),
                    key: fs.readFileSync("/root/claude/pool/ssl/privkey.pem"),
                },
                handleConnection as any
            );
            tlsServer.listen(tlsPort, () => {
                LOG("stum", `qatum TLS server is listening on port ${tlsPort}`);
            });
        }
    }
}

export default QatumServer;
