import express, { Request } from "express";
import cors from "cors";
import LOG from "../utils/logger";
import { ComputorIdManager } from "../managers/computor-id-manger";
import WorkerManager from "../managers/worker-manager";
import { SolutionManager } from "../managers/solution-manager";
import NodeManager from "../managers/node-manager";
import QatumDb from "../database/db";
import PaymentManager from "../managers/payment-manager";
import {
    ComputorEditableFields,
    ComputorIdDataApi,
    EpochDbData,
    MiningConfig,
} from "../types/type";
import ApiData from "../utils/qli-apis/global-data";
import { ClusterSocketManager } from "../verification-cluster/cluster-socket-manager";
import jwt from "jsonwebtoken";
import Explorer from "../utils/explorer";
import AntTreeManager from "../managers/ant-tree-manager";
import { BPP9000_MAX_SCORE } from "../utils/bpp9000";

namespace HttpServer {
    function verifyTokenMiddleware(req: Request, res: any, next: any) {
        try {
            if (!req.headers.token) {
                res.status(401).send({
                    error: "token is required",
                });
                return;
            }
            let token = (req.headers.token as string).split(" ")[1] as string;
            try {
                jwt.verify(token, process.env.SECRET_SEED as string);
            } catch (e: any) {
                res.status(401).send({
                    error: e.message,
                });
                return;
            }

            next();
        } catch (e: any) {
            res.status(500).send({
                error: e.message,
            });
        }
    }
    export async function createServer(httpPort: number) {
        const app = express();
        app.use(cors());
        app.use(express.json({ limit: "50mb" }));
        app.use(express.urlencoded({ limit: "50mb", extended: true }));

        app.get("/", (req, res) => {
            res.send("Hello Qubic!");
        });

        app.get("/status", (req, res) => {
            res.send({
                lastSuccessSyncSeed: NodeManager.lastSuccessSyncSeed.real,
                lastFetchScoreTime: ComputorIdManager.lastFetchScoreTime,
                lastHighestTickFromCurrentNodes: NodeManager.lastHighestTick,
                lastHighestTickFromExplorer: Explorer.ticksData.tickInfo.tick,
                // Ant colony health. canMineAnt false means no work is being handed out at all:
                // either the epoch context has not been read yet, the task hashes disagree with the
                // node, or no non-empty tick could be found to anchor on.
                antContext: NodeManager.antContext,
                antTaskMismatch: NodeManager.antTaskMismatch,
                currentAnchor: NodeManager.currentAnchor,
                canMineAnt: NodeManager.canMineAnt(),
                antTree: AntTreeManager.toJson(),
            });
        });

        app.post("/login", (req, res) => {
            try {
                let user = req.body.user as string;
                let password = req.body.password as string;
                if (
                    user !== process.env.ADMIN_USERNAME ||
                    password !== process.env.ADMIN_PASSWORD
                ) {
                    res.status(401).send({
                        error: "invalid username or password",
                    });
                    return;
                }
                const token = jwt.sign(
                    { user: user },
                    process.env.SECRET_SEED as string,
                    {
                        expiresIn: "24h",
                    }
                );
                res.status(200).send({
                    isOk: true,
                    token,
                });
            } catch (e: any) {
                res.status(500).send({
                    error: e.message,
                });
            }
        });

        app.get("/nodes", verifyTokenMiddleware, (req, res) => {
            try {
                res.send({
                    nodeIps: NodeManager.nodeIps,
                    nodeIpsInactive: NodeManager.nodeIpsInactive,
                });
            } catch (e: any) {
                res.status(500).send({
                    error: e.message,
                });
            }
        });

        app.post("/nodes", verifyTokenMiddleware, (req, res) => {
            try {
                let nodesData = req.body as {
                    nodeIps: {
                        add: string[];
                        delete: string[];
                    };
                    nodeIpsInactive: {
                        add: string[];
                        delete: string[];
                    };
                };

                for (let ip of nodesData.nodeIps.add) {
                    NodeManager.pushNodeIp(ip);
                }

                for (let ip of nodesData.nodeIps.delete) {
                    NodeManager.removeNodeIp(ip);
                }

                for (let ip of nodesData.nodeIpsInactive.add) {
                    NodeManager.pushNodeIp(ip, "inactive");
                }

                for (let ip of nodesData.nodeIpsInactive.delete) {
                    NodeManager.removeNodeIp(ip, "inactive");
                }

                res.status(200).send({
                    isOk: true,
                });
            } catch (e: any) {
                res.status(500).send({
                    error: e.message,
                });
            }
        });

        app.get("/cluster", verifyTokenMiddleware, (req, res) => {
            res.send(ClusterSocketManager.toJson());
        });

        app.post(
            "/cluster/clear-inactive",
            verifyTokenMiddleware,
            (req, res) => {
                try {
                    ClusterSocketManager.clearInactiveSockets();
                    res.send({
                        isOk: true,
                    });
                } catch (e: any) {
                    res.status(500).send({
                        error: e.message,
                    });
                }
            }
        );

        app.get("/mining-config", verifyTokenMiddleware, (_, res) => {
            try {
                res.send(ComputorIdManager.getMiningConfig());
            } catch (e: any) {
                res.status(500).send({
                    error: e.message,
                });
            }
        });

        app.post("/mining-config", verifyTokenMiddleware, async (req, res) => {
            try {
                let miningConfig: MiningConfig = req.body as any;
                if (!miningConfig) {
                    res.status(400).send({
                        error: "miningConfig is required",
                    });
                    return;
                }
                ComputorIdManager.setMiningConfig(miningConfig);
                await ComputorIdManager.saveToDb();
                res.status(200).send({
                    isOk: true,
                });
            } catch (e: any) {
                res.status(500).send({
                    error: e.message,
                });
            }
        });

        app.get("/computor-id/detail", verifyTokenMiddleware, (req, res) => {
            try {
                let walletMap: {
                    [wallet: string]: {
                        workers: number;
                        hashrate: number;
                    };
                } = {};

                let computorId = req.query.computorId as string;

                if (!computorId) {
                    res.status(400).send({
                        error: "computorId is required",
                    });
                    return;
                }

                let theComputorId = ComputorIdManager.getComputorId(computorId);

                for (let workerId in theComputorId.workers) {
                    let wallet = WorkerManager.getWalletFromWorkerId(workerId);
                    if (wallet) {
                        if (!walletMap[wallet])
                            walletMap[wallet] = { workers: 0, hashrate: 0 };

                        walletMap[wallet].workers++;
                        walletMap[wallet].hashrate +=
                            theComputorId.workers[workerId] || 0;
                    }
                }

                let walletArray = Object.keys(walletMap).map((wallet) => {
                    return {
                        wallet,
                        ...walletMap[wallet],
                    };
                });

                res.status(200).send({
                    walletArray,
                });
            } catch (e: any) {
                res.status(500).send({
                    error: e.message,
                });
            }
        });

        app.get("/computor-ids", verifyTokenMiddleware, (req, res) => {
            try {
                res.send(ComputorIdManager.toApiFormat());
            } catch (e: any) {
                res.status(500).send({
                    error: e.message,
                });
            }
        });

        app.post("/computor-ids", verifyTokenMiddleware, async (req, res) => {
            try {
                let computorIds: ComputorIdDataApi[] = req.body.computorIds;

                if (!computorIds) {
                    res.status(400).send({
                        error: "computorIds is required",
                    });
                    return;
                }

                // we sort the computorIds by workers to make sure we always handle the delete after all
                computorIds = computorIds.sort((a, b) => b.workers - a.workers);

                let haveAddComputorId = false;

                for (let computorId of computorIds) {
                    if (!computorId?.id) {
                        continue;
                    }
                    //detect add
                    if (!ComputorIdManager.getComputorId(computorId.id)) {
                        ComputorIdManager.addComputorId(computorId.id, {
                            mining: computorId.mining,
                            followingAvgScore: computorId.followingAvgScore,
                            ip: computorId.ip,
                        });
                        haveAddComputorId = true;
                        continue;
                    }

                    //detect delete .workers = -1 means delete
                    if (computorId.workers === -1) {
                        if (ComputorIdManager.getComputorId(computorId.id)) {
                            ComputorIdManager.removeComputorId(computorId.id);
                            ComputorIdManager.syncNewComputorIdForSockets();
                        }
                        continue;
                    }

                    //detect update
                    let editableFields: ComputorEditableFields = {};
                    if (computorId.mining !== undefined)
                        editableFields.mining = computorId.mining;
                    if (computorId.followingAvgScore !== undefined)
                        editableFields.followingAvgScore =
                            computorId.followingAvgScore;
                    if (computorId.ip !== undefined)
                        editableFields.ip = computorId.ip;
                    ComputorIdManager.updateComputorId(
                        computorId.id,
                        editableFields
                    );
                    continue;
                }

                if (haveAddComputorId) {
                    await ComputorIdManager.fetchScoreV2(false, false, true);
                }

                res.status(200).send({
                    isOk: true,
                });
            } catch (e: any) {
                res.status(500).send({
                    error: e.message,
                });
            }
        });

        app.get("/workers", (req, res) => {
            try {
                let wallet = req.query.wallet as string;
                let needActive = req.query.needActive === "true";
                if (!wallet) {
                    res.status(400).send({
                        error: "wallet is required",
                    });
                    return;
                }
                res.send(WorkerManager.getWorkers(wallet, needActive, true));
            } catch (e: any) {
                res.status(500).send({
                    error: e.message,
                });
            }
        });

        app.post(
            "/solutions/system/enable",
            verifyTokenMiddleware,
            (req, res) => {
                try {
                    let enable = req.body.enable;
                    if (enable) SolutionManager.enable();
                    else SolutionManager.disable();
                    res.send({
                        isOk: true,
                    });
                } catch (e: any) {
                    res.status(500).send({
                        error: e.message,
                    });
                }
            }
        );

        app.get(
            "/solutions/system/enable",
            verifyTokenMiddleware,
            (req, res) => {
                res.send({
                    enable: SolutionManager.getIsEnable(),
                });
            }
        );

        app.get("/solutions", verifyTokenMiddleware, async (req, res) => {
            try {
                let epoch = Number(req.query.epoch);
                if (
                    isNaN(epoch) ||
                    epoch === Explorer.ticksData.tickInfo.epoch
                ) {
                    res.send({
                        ...SolutionManager.toJson(),
                        solutionsToSubmitQueue:
                            NodeManager.solutionsToSubmitQueue,
                    });
                } else {
                    //query from db
                    res.send(await QatumDb.getTotalSolutions(epoch));
                }
            } catch (e: any) {
                res.status(500).send({
                    error: e.message,
                });
            }
        });

        // The most recently SETTLED epoch's real per-solution QU value (null until a real epoch has
        // actually paid out at least once -- same honest "stays null until real data exists" pattern
        // Riecoin's pool_hours_to_block already uses in profitability.py, not a guessed placeholder).
        // Used by profitability.py to build a genuine $/day estimate for Qubic WITHOUT pretending it
        // has a hashrate/block-reward model like every other coin there.
        app.get("/api/lastEpochValue", async (req, res) => {
            try {
                const epoch = Explorer.ticksData.tickInfo.epoch;
                let data = await QatumDb.getEpochSolutionValue(epoch - 1);
                res.send({
                    epoch: epoch - 1,
                    solutionValue: data ? (data as any).solutionValue : null,
                });
            } catch (e: any) {
                res.status(500).send({ error: e.message });
            }
        });

        app.get("/globalStats", (req, res) => {
            res.send({
                ...WorkerManager.getGlobalStats(),
                isShareModeEpoch:
                    NodeManager.difficulty.pool > NodeManager.difficulty.net,
                epoch: Explorer.ticksData.tickInfo.epoch,
                estimatedIts: ApiData.estimatedIts,
                solutionsPerHour: ApiData.solutionsPerHour,
                solutionsPerHourEpoch: ApiData.solutionsPerHourEpoch,
                avgScore: ApiData.avgScore,
            });
        });

        // Dvandal cryptonote-nodejs-pool-shaped stats, same top-level config/network/pool structure
        // every other pool-pay.com coin already serves at this exact path -- third-party aggregators
        // like miningpoolstats.stream auto-discover a new coin from the hub link and poll THIS path by
        // convention. Fields that are genuinely block-based concepts (lastblock, a blocks list) don't
        // exist for Qubic's epoch/ant-colony model and are deliberately left out rather than filled
        // with fabricated numbers. `charts` below WAS also left out for the same reason until
        // 2026-11-26 -- WorkerManager now genuinely tracks real history (hashrate = reported
        // attempts/hour, see REPORT_HASHRATE; workers = active worker count), sampled every 3 minutes,
        // so it's populated with real data, not a guess.
        app.get("/api/stats", (req, res) => {
            try {
                const g = WorkerManager.getGlobalStats();
                res.send({
                    config: {
                        poolHost: "qubic.pool-pay.com",
                        ports: [
                            {
                                port: 3001,
                                desc: "Qubic Qatum protocol (plain TCP, newline-delimited JSON -- not stratum)",
                            },
                        ],
                        fee: 1,
                        coin: "QUBIC",
                        coinUnits: 1,
                        coinDecimalPlaces: 0,
                        symbol: "QUBIC",
                        algorithms: ["bpp9000"],
                    },
                    network: {
                        height: Explorer.ticksData.tickInfo.tick,
                        epoch: Explorer.ticksData.tickInfo.epoch,
                        algorithm: "bpp9000",
                        // From qubic.li's own public API (Score/Get), NOT this pool -- real network-wide
                        // figures, kept here (not under "pool") so nothing implies they're our own.
                        // Found mislabeled as pool.* in both this endpoint and the website 2026-11-24.
                        solutionsPerHour: ApiData.solutionsPerHour,
                        solutionsPerHourEpoch: ApiData.solutionsPerHourEpoch,
                        avgScore: ApiData.avgScore,
                    },
                    pool: {
                        hashrate: g.hashrate,
                        miners: g.wallets,
                        workers: g.workers,
                        solutionsVerified: g.solutionsVerified,
                        solutionsWritten: g.solutionsWritten,
                    },
                    // "hashrate" here is really attempts/hour (see the REPORT_HASHRATE comment in
                    // WorkerManager) -- a real H/s number doesn't exist for this algorithm.
                    charts: {
                        hashrate: g.hashrateList,
                        workers: g.workersList,
                    },
                });
            } catch (e: any) {
                res.status(500).send({
                    error: e.message,
                });
            }
        });

        app.get("/restartThread", verifyTokenMiddleware, (req, res) => {
            try {
                NodeManager.restartVerifyThread();
                res.status(200).send({
                    isOk: true,
                });
            } catch (error: any) {
                res.status(500).send({
                    error: error.message,
                });
            }
        });

        app.post("/difficulty", verifyTokenMiddleware, async (req, res) => {
            try {
                let difficulty = req.body.difficulty as {
                    pool?: number;
                    net?: number;
                };

                if (!difficulty) {
                    res.status(400).send({
                        error: "difficulty is required",
                    });
                    return;
                }

                try {
                    NodeManager.setDifficulty(difficulty);
                } catch (error: any) {
                    res.status(400).send({ error: error.message });
                    return;
                }
                await NodeManager.saveToDb();
                res.status(200).send({
                    isOk: true,
                });
            } catch (error: any) {
                res.status(500).send({
                    error: error.message,
                });
            }
        });

        app.get("/difficulty", verifyTokenMiddleware, (req, res) => {
            res.send({
                ...NodeManager.getDifficulty(),
                // net is derived from the node's live epoch threshold, so the UI shows it read-only.
                netIsDerived: true,
                threshold: NodeManager.antContext?.threshold ?? null,
                epoch: NodeManager.antContext?.epoch ?? null,
                freshnessWindow:
                    NodeManager.antContext?.freshnessWindow ?? null,
                maxScore: BPP9000_MAX_SCORE,
                // Ant health, on the same panel because it answers the same question the operator
                // came here to ask: are we mining, and at what threshold?
                canMineAnt: NodeManager.canMineAnt(),
                antTaskMismatch: NodeManager.antTaskMismatch,
                anchorTick: NodeManager.currentAnchor?.tick ?? null,
            });
        });

        app.get("/solutionData", verifyTokenMiddleware, async (req, res) => {
            try {
                let epoch = Number(req.query.epoch);
                if (!epoch) {
                    res.status(400).send({
                        error: "epoch is required",
                    });
                    return;
                }
                let result = await QatumDb.getEpochSolutionValue(epoch);
                if (result) res.send(result);
                else res.send({});
            } catch (error: any) {
                res.status(500).send({
                    error: error.message,
                });
            }
        });

        app.post("/solutionData", verifyTokenMiddleware, (req, res) => {
            try {
                let epochData = req.body as EpochDbData;
                epochData.epoch = Number(epochData.epoch);
                epochData.solutionValue = Number(epochData.solutionValue);
                epochData.shareValue = Number(epochData.shareValue);

                if (
                    isNaN(epochData.epoch) ||
                    isNaN(epochData.solutionValue) ||
                    isNaN(epochData.shareValue)
                ) {
                    res.status(400).send({
                        error: "epochData is required",
                    });
                    return;
                }

                QatumDb.setEpochSolutionValue(epochData);

                res.status(200).send({
                    isOk: true,
                });
            } catch (error: any) {
                res.status(500).send({
                    error: error.message,
                });
            }
        });

        app.get(
            "/payments/system/epoch",
            verifyTokenMiddleware,
            async (req, res) => {
                try {
                    res.send({
                        epochs: PaymentManager.getEpochsNeedToPay(),
                    });
                } catch (error: any) {
                    res.status(500).send({
                        error: error.message,
                    });
                }
            }
        );

        app.post(
            "/payments/system/epoch",
            verifyTokenMiddleware,
            async (req, res) => {
                try {
                    let epochs: {
                        add: number[];
                        remove: number[];
                    } = req.body.epochs;
                    if (!epochs) {
                        res.status(400).send({
                            error: "epochs is required",
                        });
                        return;
                    }

                    for (let epoch of epochs?.add || []) {
                        PaymentManager.pushEpochToPay(epoch);
                    }

                    for (let epoch of epochs?.remove || []) {
                        PaymentManager.removeEpochToPay(epoch);
                    }

                    res.send({ isOk: true });
                } catch (error: any) {
                    res.status(500).send({
                        error: error.message,
                    });
                }
            }
        );

        app.get(
            "/payments/system/enable",
            verifyTokenMiddleware,
            async (req, res) => {
                res.send({
                    enable: PaymentManager.isPaymentEnabled(),
                });
            }
        );

        app.post(
            "/payments/system/enable",
            verifyTokenMiddleware,
            async (req, res) => {
                try {
                    let enable = req.body.enable;
                    if (enable) PaymentManager.enablePayment();
                    else PaymentManager.disablePayment();
                    res.send({
                        isOk: true,
                    });
                } catch (error: any) {
                    res.status(500).send({
                        error: error.message,
                    });
                }
            }
        );

        app.get(
            "/payments/totalSolutions",
            verifyTokenMiddleware,
            async (req, res) => {
                try {
                    let epoch = Number(req.query.epoch);
                    if (isNaN(epoch)) {
                        res.status(400).send({
                            error: "epoch is required",
                        });
                        return;
                    }
                    res.send(await QatumDb.getTotalSolutions(epoch));
                } catch (error: any) {
                    res.status(500).send({
                        error: error.message,
                    });
                }
            }
        );

        app.get("/payments", async (req, res) => {
            try {
                let wallet = req.query.wallet as string;
                let limit = Number(req.query.limit);
                let offset = Number(req.query.offset);
                let type = req.query.type as "all" | "paid" | "unpaid";
                if (wallet) {
                    res.send(
                        await QatumDb.getPaymentsAlongWithSolutionsValue(
                            -1,
                            type,
                            limit,
                            offset,
                            wallet
                        )
                    );
                } else {
                    let epoch = Number(req.query.epoch);
                    if (isNaN(epoch)) {
                        res.status(400).send({
                            error: "epoch is required",
                        });
                        return;
                    }

                    verifyTokenMiddleware(req, res, async () => {
                        res.send(
                            await QatumDb.getPaymentsAlongWithSolutionsValue(
                                epoch,
                                type,
                                limit,
                                offset
                            )
                        );
                    });
                }
            } catch (error: any) {
                res.status(500).send({
                    error: error.message,
                });
            }
        });

        app.put("/payments", verifyTokenMiddleware, async (req, res) => {
            try {
                let paymentData = req.body as {
                    wallet: string;
                    epoch: number;
                    txId: string;
                };

                if (
                    !paymentData.wallet ||
                    !paymentData.epoch ||
                    !paymentData.txId
                ) {
                    res.status(400).send({
                        error: "paymentData is required",
                    });
                    return;
                }

                await QatumDb.markPaymentAsPaid(
                    paymentData.wallet,
                    paymentData.epoch,
                    paymentData.txId
                );

                res.status(200).send({
                    isOk: true,
                });
            } catch (error: any) {
                res.status(500).send({
                    error: error.message,
                });
            }
        });

        app.listen(httpPort, () => {
            LOG("http", `http server listening on port ${httpPort}`);
        });
    }
}

export default HttpServer;
