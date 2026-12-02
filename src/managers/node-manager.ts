import bindings from "bindings";
import LOG from "../utils/logger";
import { SocketManager } from "./socket-manager";
import QatumEvents from "../qatum/qatum-events";
import { FIVE_SECONDS, ONE_MINUTE, ONE_SECOND } from "../consts/time";
import Platform from "../platform/platform";
import { SolutionManager } from "./solution-manager";
import {
    AntAnchor,
    AntEpochContext,
    AntIdentityTreeNode,
    DifficultyConfig,
    PaymentQutilData,
    SolutionNetState,
    SolutionResult,
} from "../types/type";
import fs from "fs";
import os from "os";
import { DATA_PATH } from "../consts/path";
import QatumDb from "../database/db";
import Explorer from "../utils/explorer";
import fetchWithTimeout from "../utils/fetchWithTimeout";
import { QubicHelper } from "@qubic-lib/qubic-ts-library/dist/qubicHelper";
import crypto from "@qubic-lib/qubic-ts-library";
import { QubicDefinitions } from "@qubic-lib/qubic-ts-library/dist/QubicDefinitions";
import {
    ANT_ROOT_PARENT_SCORE,
    BPP9000_ALGO,
    BPP9000_MAX_SCORE,
    isCanonicalAntNonce,
} from "../utils/bpp9000";
import AntJobManager from "./ant-job-manager";
import AntTreeManager from "./ant-tree-manager";
import { ComputorIdManager } from "./computor-id-manger";

interface Addon {
    initLogger: (cb: (type: string, msg: string) => void) => void;
    initSocket: (ip: string, cb: (isOk: boolean) => void) => boolean;
    getMiningCurrentMiningSeed: (
        ip: string,
        cb: (miningSeed: string, tick: number) => void
    ) => void;
    stopVerifyThread: () => void;
    initVerifyThread: (
        threads: number,
        taskPath: string,
        cb: ({ md5Hash, resultScore }: SolutionResult) => void
    ) => void;
    pushSolutionToVerifyQueue: (
        seed: string,
        nonce: string,
        computorId: string,
        md5Hash: string,
        anchorDigest: string,
        anchorTick: number,
        parentTick: number,
        parentSolutionIndexInTick: number
    ) => void;
    getBpp9000TaskHashes: () => { topologyHash: string; dataHash: string };
    getAntEpochContext: (
        ip: string,
        cb: (context: AntEpochContext | null) => void
    ) => void;
    resolveAntAnchor: (
        ip: string,
        fromTick: number,
        maxWalkBack: number,
        cb: (anchor: { tick: number; digest: string } | null) => void
    ) => void;
    takeAntAnn: (md5Hash: string) => string | null;
    registerAntParentAnn: (
        tick: number,
        index: number,
        annHex: string
    ) => boolean;
    clearAntParentAnn: () => void;
    getAntIdentityTree: (
        ip: string,
        computorId: string,
        operatorSeed: string,
        cb: (nodes: AntIdentityTreeNode[] | null) => void
    ) => void;
    getAntParentAnn: (
        ip: string,
        tick: number,
        index: number,
        operatorSeed: string,
        cb: (result: { answered: boolean; annHex: string | null }) => void
    ) => void;
    prepareAntSolutionData: (
        nonceHex: string,
        computorId: string,
        secretSeed: string,
        myIndentity: string,
        parentTick: number,
        parentSolutionIndexInTick: number,
        anchorTick: number,
        claimedScore: number
    ) => Buffer;
    checkScore: (score: number, threshold: number, algo: number) => boolean;
    pay: (
        ip: string,
        paymentCsvString: string,
        secretSeed: string,
        cb: (tick: number, txhash: string) => void
    ) => void;
    sendSolutionV2: (
        ip: string,
        data: Uint8Array,
        cb: (isOK: boolean) => void
    ) => boolean;
}
let addon: Addon = bindings("q");

// 8-byte header + 96-byte BroadcastMessage envelope + 48-byte AntSolutionBroadcastPayload.
const RawAntSolutionSize = 152;
// How much older than the current tick an anchor is allowed to get before it is rotated. Far inside
// the node's freshnessWindow (15000), so in-flight walks never expire mid-search.
const ANCHOR_MAX_AGE_TICKS = 300;
// Headroom kept between an anchor's age and the freshness window when deciding to submit: the tick
// advances while the broadcast and the computor's publish are in flight.
const ANCHOR_SUBMIT_MARGIN_TICKS = 1000;
// How far back to walk looking for a non-empty tick before giving up this round. The walk runs
// node-side on one socket, so this is bounded by how long an empty stretch we tolerate, not by
// round-trip cost.
const ANCHOR_SEARCH_DEPTH = 50;
// Read from the addon rather than duplicated here: the scorer already enforces these, and a second
// copy in TS would silently drift on the next task rotation. Called fresh on every use, NOT cached at
// module scope: this module is imported (and its top-level code run) before initVerifyThread() loads
// the task file, so a one-time capture here would freeze on the all-zero pre-load hashes forever.
function getOurTaskHashes() {
    return addon.getBpp9000TaskHashes();
}

namespace NodeManager {
    export let internalAddon = addon;
    // this seed is used to mine
    let currentMiningSeed = "";
    //this seed is used to submit solution
    let currentSecretSeed = "";
    export let nodeIps: string[] = [];
    export let nodeIpsInactive: string[] = [];
    let nodeIpsFailedMap: { [key: string]: number } = {};
    let gthreads = 0;
    const MAX_TICK_BEHIND = 20;
    const MAX_FAILED_GET_SEED = 10;
    let myPrivateKey: Uint8Array = new Uint8Array(32).fill(0);
    let myPublicKey: Uint8Array = new Uint8Array(32).fill(0);
    let myIndentity: string;
    export function getMyIdentity() {
        return myIndentity;
    }

    let RELIABLE_NODES_API = "";

    export let lastSuccessSyncSeed = {
        real: Date.now(),
        fake: Date.now(),
    };
    export let lastHighestTick = 0;

    let isDiskLoaded = false;

    export let difficulty: DifficultyConfig = {
        pool: Number(process.env.INITIAL_POOL_DIFFICULTY),
        net: Number(process.env.INITIAL_NET_DIFFICULTY),
    };

    // Per-epoch ant parameters, read from the node. Null until the first successful fetch, and
    // mining stays parked until then: submitting against a guessed threshold or a stale task hash
    // forfeits the computor's deposit on every solution.
    export let antContext: AntEpochContext | null = null;
    // Set when the node's canonical task hashes disagree with the loaded bpp9000.task. Hard stop:
    // the node scores with ITS task, so our claimed score can never match.
    export let antTaskMismatch = false;
    // The tick every current job's mutation walk is bound to. Only non-empty ticks carry an anchor.
    export let currentAnchor: AntAnchor | null = null;

    export let solutionsToSubmitQueue: SolutionNetState[] = [];

    export let initedVerifyThread: boolean = false;

    export async function saveData() {
        if (!isDiskLoaded) return;
        await saveToDisk();
        await saveToDb();
    }

    export async function saveToDb() {
        await QatumDb.getPoolConfigCollection()?.updateOne(
            {
                type: "difficulty",
            },
            {
                $set: {
                    ...difficulty,
                },
            },
            {
                upsert: true,
            }
        );

        await QatumDb.getPoolConfigCollection()?.updateOne(
            {
                type: "nodeips",
            },
            {
                $set: {
                    nodeIps,
                    nodeIpsInactive,
                },
            },
            {
                upsert: true,
            }
        );
    }

    export async function saveToDisk() {
        try {
            fs.writeFileSync(
                `${DATA_PATH}/difficulty.json`,
                JSON.stringify(difficulty)
            );

            if (antContext) {
                fs.writeFileSync(
                    `${DATA_PATH}/antContext.json`,
                    JSON.stringify(antContext)
                );
            }

            fs.writeFileSync(
                `${DATA_PATH}/solutionsToSubmitQueue.json`,
                JSON.stringify(solutionsToSubmitQueue)
            );
        } catch (error) {
            LOG(
                "error",
                `NodeManager.saveToDisk: failed to save difficulty or solutionsToSubmitQueue to disk ${error}`
            );
        }
    }

    export async function loadData() {
        await loadFromDisk();
        await loadFromDb();

        isDiskLoaded = true;
    }

    export async function loadFromDb() {
        let dbDifficulty = (await QatumDb.getPoolConfigCollection()?.findOne(
            {
                type: "difficulty",
            },
            {
                projection: {
                    _id: 0,
                    type: 0,
                },
            }
        )) as any as DifficultyConfig;

        if (dbDifficulty) {
            difficulty = {
                ...difficulty,
                ...dbDifficulty,
            };
        }
    }

    export async function loadFromDisk() {
        try {
            let diskDifficulty = JSON.parse(
                fs.readFileSync(`${DATA_PATH}/difficulty.json`, "utf-8")
            );

            difficulty = diskDifficulty;
        } catch (error: any) {
            if (error.message.includes("no such file or directory")) {
                LOG("sys", `difficulty.json  not found, will create new one`);
            } else {
                LOG("error", "NodeManager.loadFromDisk: " + error.message);
                await Platform.exit(1);
            }
        }

        try {
            let diskSolutionsToSubmitQueue = JSON.parse(
                fs.readFileSync(
                    `${DATA_PATH}/solutionsToSubmitQueue.json`,
                    "utf-8"
                )
            );

            const scoredSolutions = diskSolutionsToSubmitQueue.filter(
                (solution: Partial<SolutionNetState>) =>
                    solution.isSolution && Number.isInteger(solution.resultScore)
            );
            if (
                scoredSolutions.length !== diskSolutionsToSubmitQueue.length
            ) {
                LOG(
                    "warning",
                    `dropped ${
                        diskSolutionsToSubmitQueue.length -
                        scoredSolutions.length
                    } legacy queued solutions without a verified score`
                );
            }
            const validSolutions = scoredSolutions.filter(
                (solution: SolutionNetState) =>
                    solution.algo === BPP9000_ALGO &&
                    isCanonicalAntNonce(solution.nonce) &&
                    Number.isInteger(solution.anchorTick) &&
                    typeof solution.anchorDigest === "string"
            );
            if (validSolutions.length !== scoredSolutions.length) {
                LOG(
                    "warning",
                    `dropped ${
                        scoredSolutions.length - validSolutions.length
                    } queued solutions from obsolete mining algorithms`
                );
            }
            // Not restored for submission: these were queued before the restart, so their anchors
            // have almost certainly left the freshness window and publishing them would forfeit a
            // deposit each. Kept only for the count in the log.
            if (validSolutions.length) {
                LOG(
                    "warning",
                    `discarded ${validSolutions.length} queued solutions from before the restart; ` +
                        `their anchors are stale`
                );
            }
            solutionsToSubmitQueue = [];
        } catch (error: any) {
            if (error.message.includes("no such file or directory")) {
                LOG(
                    "sys",
                    `solutionsToSubmitQueue.json not found, will create new one`
                );
            } else {
                LOG("error", "NodeManager.loadFromDisk: " + error.message);
                await Platform.exit(1);
            }
        }
    }

    export function pushNodeIp(
        nodeIp: string,
        to: "active" | "inactive" = "active"
    ) {
        if (to === "active") {
            if (!nodeIps.includes(nodeIp)) nodeIps.push(nodeIp);
        } else if (to === "inactive") {
            if (!nodeIpsInactive.includes(nodeIp)) nodeIpsInactive.push(nodeIp);
        }
    }

    export function removeNodeIp(
        nodeIp: string,
        from: "active" | "inactive" = "active"
    ) {
        if (from === "active") {
            nodeIps = nodeIps.filter((ip) => ip !== nodeIp);
        } else if (from === "inactive") {
            nodeIpsInactive = nodeIpsInactive.filter((ip) => ip !== nodeIp);
        }
    }

    export function checkAndRemoveIpsIfInactive(
        checkTickIp: {
            ip: string;
            tick: number;
        } = { ip: "", tick: 0 }
    ) {
        let deletedIps: string[] = [];
        let cloneNodeIps = [...nodeIps];
        for (let i = 0; i < nodeIps.length; i++) {
            let ip = nodeIps[i];
            if (
                nodeIpsFailedMap[ip] > MAX_FAILED_GET_SEED ||
                (ip === checkTickIp.ip &&
                    checkTickIp.tick > 0 &&
                    checkTickIp.tick <
                        Explorer.ticksData.tickInfo.tick - MAX_TICK_BEHIND)
            ) {
                deletedIps.push(ip);
                LOG("warning", "node ip inactive: " + ip);
                pushNodeIp(ip, "inactive");
                cloneNodeIps = cloneNodeIps.filter((item) => item !== ip);
                nodeIpsFailedMap[ip] = MAX_FAILED_GET_SEED - 3;
            }
        }

        if (cloneNodeIps.length > 0) {
            nodeIps = cloneNodeIps;
        } else {
            nodeIps = [...nodeIpsInactive];
            nodeIpsInactive = [];
        }

        return deletedIps.includes(checkTickIp.ip);
    }

    function validateDifficulty(candidate: DifficultyConfig) {
        if (
            !Number.isInteger(candidate.pool) ||
            !Number.isInteger(candidate.net) ||
            candidate.pool < 1 ||
            candidate.net < 1 ||
            candidate.pool > BPP9000_MAX_SCORE ||
            candidate.net > BPP9000_MAX_SCORE ||
            candidate.pool < candidate.net
        ) {
            throw new Error(
                `BPP9000 difficulty must use integer scores from 1 to ${BPP9000_MAX_SCORE} with pool >= net`
            );
        }
    }

    // Scores are error counts, so a HIGHER number is an easier target: pool >= net means workers are
    // credited shares for solutions the network itself would reject, which is the point of share mode.
    export function setDifficulty(newDiff: { pool?: number; net?: number }) {
        const candidate = { ...difficulty, ...newDiff };
        validateDifficulty(candidate);
        difficulty = candidate;

        //broadcast
        SocketManager.broadcast(
            QatumEvents.getNewDifficultyPacket(difficulty.pool)
        );
        // Workers mine to the pool threshold, so a change to it is a new job.
        AntJobManager.refresh();
    }

    // net tracks the node's live epoch threshold rather than a configured value: anything above it is
    // rejected on chain. pool is nudged up with it so share mode never asks for MORE than the net does.
    function applyNetThreshold(threshold: number) {
        if (!Number.isInteger(threshold) || threshold < 1) return;
        if (difficulty.net === threshold) return;

        const pool = Math.max(difficulty.pool, threshold);
        difficulty = { pool, net: threshold };
        LOG("node", `net difficulty follows epoch threshold: ${threshold}`);
        SocketManager.broadcast(
            QatumEvents.getNewDifficultyPacket(difficulty.pool)
        );
        AntJobManager.refresh();
    }

    export function getDifficulty() {
        return difficulty;
    }

    export function stopVerifyThread() {
        LOG("node", "stopping verify thread");
        addon.stopVerifyThread();
    }

    //ID,Amount\n (25)
    export async function pay(
        qutilDataPayments: PaymentQutilData[]
    ): Promise<any> {
        let paymentCsvString =
            qutilDataPayments
                .map((payment) => `${payment.id},${payment.amount}`)
                .join("\n") + "\n";
        return new Promise(async (resolve, reject) => {
            addon.pay(
                await getRandomIpFromList(),
                paymentCsvString,
                currentSecretSeed,
                (tick, txhash) => {
                    if (tick > 0) {
                        resolve({
                            tick,
                            txhash,
                        });
                    } else {
                        reject(
                            new Error(`transaction failed by node connection`)
                        );
                    }
                }
            );
        });
    }

    export async function pushSolutionToVerifyQueue(
        seed: string,
        nonce: string,
        computorId: string,
        md5Hash: string,
        anchorDigest: string,
        anchorTick: number,
        parentTick: number,
        parentSolutionIndexInTick: number
    ) {
        addon.pushSolutionToVerifyQueue(
            seed,
            nonce,
            computorId,
            md5Hash,
            anchorDigest,
            anchorTick,
            parentTick,
            parentSolutionIndexInTick
        );
    }

    export function initLogger() {
        addon.initLogger((type: string, msg: string) => {
            // @ts-ignore
            LOG(type, msg);
        });
    }
    export async function initToNodeSocket() {
        try {
            // let canBreak = false;
            // while (true) {
            //     if (canBreak) break;
            //     try {
            //         await new Promise((resolve, reject) => {
            //             addon.initSocket(
            //                 getRandomIpFromList(),
            //                 (isOk: boolean) => {
            //                     if (isOk) {
            //                         canBreak = true;
            //                         resolve(undefined);
            //                     } else {
            //                         reject(new Error("failed to init socket"));
            //                     }
            //                 }
            //             );
            //         });
            //     } catch (e: any) {
            //         LOG("error", "NodeManager.initToNodeSocket: " + e.message);
            //         continue;
            //     }
            // }

            await syncMiningSeed();
            watchMiningSeed();
        } catch (e: any) {
            LOG("error", "NodeManager.initToNodeSocket: " + e.message);
        }
    }

    // A solution is only publishable while its anchor is inside the node's freshness window. Past
    // that the node answers RejectStale and KEEPS the computor's 1,000,000 QU deposit, so an expired
    // solution has to be dropped rather than sent. Margin, because the tick advances while the
    // transaction is in flight.
    function isSubmittable(solution: SolutionNetState): boolean {
        const window = antContext?.freshnessWindow;
        if (!window) return false;

        const age = lastHighestTick - solution.anchorTick;
        return age >= 0 && age < window - ANCHOR_SUBMIT_MARGIN_TICKS;
    }

    export function watchAndSubmitSolution() {
        let isProcessing = false;
        setInterval(async () => {
            if (isProcessing) return;
            let solution = solutionsToSubmitQueue[0];
            try {
                isProcessing = true;
                if (solution && !isSubmittable(solution)) {
                    solutionsToSubmitQueue.shift();
                    LOG(
                        "warning",
                        `dropped solution ${solution.md5Hash}: anchor ${solution.anchorTick} is ` +
                            `${lastHighestTick - solution.anchorTick} ticks behind, outside the ` +
                            `freshness window — submitting it would forfeit the deposit`
                    );
                    isProcessing = false;
                    return;
                }
                if (solution) {
                    let rawSolutionData = NodeManager.prepareAntSolutionData(
                        solution.nonce,
                        solution.computorId,
                        solution.parentTick,
                        solution.parentSolutionIndexInTick,
                        solution.anchorTick,
                        solution.resultScore
                    );
                    let signedSolution =
                        await NodeManager.signRawSolutionData(rawSolutionData);

                    await sendSolutionV2(signedSolution);

                    // Hold on to the network it evolved: if the node accepts this solution, that
                    // network is what its children inherit.
                    AntTreeManager.notePendingSolution(solution);

                    LOG("node", `solution submitted: ${solution.md5Hash}`);
                    solutionsToSubmitQueue.shift();
                }
                isProcessing = false;
            } catch (e: any) {
                if (solution) {
                    // Rotate to the back so one unsendable solution does not block the queue. The
                    // freshness check above is what eventually retires it.
                    solutionsToSubmitQueue.shift();
                    solutionsToSubmitQueue.push(solution);
                }
                isProcessing = false;
                LOG(
                    "error",
                    "NodeManager.watchAndSubmitSolution: " + e.message
                );
            }
        }, ONE_SECOND / 2);
    }

    export function handleOnVerifiedSolution(
        solutionResult: SolutionResult = {
            md5Hash: "",
            resultScore: -1,
            algo: 0,
        },
        fromCluster: boolean = false
    ) {
        let { md5Hash, resultScore, algo } = solutionResult;
        if (!md5Hash) return;
        if (md5Hash.length > 32) {
            md5Hash = md5Hash.slice(0, 32);
        }
        let theSolutionForParent =
            SolutionManager.getSolutionFromVerifying(md5Hash) ||
            SolutionManager.getSolutionFromClusterVerifying(md5Hash);
        // Root parents record the worst possible score, so a depth-1 child clears this trivially and
        // the threshold is the only real gate. It becomes load-bearing when the tree walk lands.
        const parentScore =
            theSolutionForParent?.parentScore ?? ANT_ROOT_PARENT_SCORE;

        let isShare = addon.checkScore(resultScore, difficulty.pool, algo);
        let isSolution =
            addon.checkScore(resultScore, difficulty.net, algo) &&
            resultScore < parentScore;

        if (difficulty.pool === difficulty.net) {
            //we dont use share in this case (solo mining)
            isShare = false;
            LOG(
                fromCluster ? "cluster" : "node",
                "verifed solution: " + md5Hash + " is solution " + isSolution
            );
        } else {
            LOG(
                fromCluster ? "cluster" : "node",
                "verifed solution: " +
                    md5Hash +
                    " is share " +
                    isShare +
                    " is solution " +
                    isSolution
            );
        }

        let theSolution = theSolutionForParent;

        if (theSolution) {
            const verified = SolutionManager.markAsVerified(md5Hash, {
                isShare,
                isSolution,
                resultScore,
                algo,
            });
            if (verified?.isSolution) solutionsToSubmitQueue.push(verified);
        }
    }

    export function initVerifyThread(threads: number) {
        gthreads = threads;
        LOG("node", "init verify thread with " + threads + " threads");
        addon.initVerifyThread(
            threads,
            `${DATA_PATH}/bpp9000.task`,
            handleOnVerifiedSolution
        );
        setTimeout(() => {
            initedVerifyThread = true;
        }, ONE_SECOND * 5);
    }

    export function restartVerifyThread() {
        stopVerifyThread();
        initedVerifyThread = false;
        initVerifyThread(gthreads);
    }

    export async function getRandomIpFromList() {
        if (RELIABLE_NODES_API) {
            try {
                let data = await fetchWithTimeout(RELIABLE_NODES_API);
                let json: {
                    most_reliable_node: {
                        address: string;
                    };
                } = await data.json();

                return json.most_reliable_node.address;
            } catch (error: any) {
                LOG(
                    "error",
                    "NodeManager.getRandomIpFromList(failed to get data from reliable api): " +
                        error.message
                );
                return nodeIps[Math.floor(Math.random() * nodeIps.length)];
            }
        }
        return nodeIps[Math.floor(Math.random() * nodeIps.length)];
    }

    export async function init(ips: string, secretSeed: string) {
        LOG("node", "init node manager");
        validateDifficulty(difficulty);
        RELIABLE_NODES_API = process.env.RELIABLE_NODES_API || "";
        if (!RELIABLE_NODES_API)
            LOG(
                "warning",
                "RELIABLE_NODES_API is not defined, will use node ip from local NODE_IPS"
            );
        if (nodeIps.length === 0) {
            nodeIps = ips.split(",").map((ip) => ip.trim());
        }

        for (let i = 0; i < nodeIps.length; i++) {
            nodeIpsFailedMap[nodeIps[i]] = 0;
            LOG("node", "using node ip: " + nodeIps[i]);
        }
        currentSecretSeed = secretSeed;
        watchAndSubmitSolution();
        initLogger();
        initVerifyThread(
            Number(process.env.MAX_VERIFICATION_THREADS) || os.cpus().length
        );
        let helper = new QubicHelper();
        let idPackage = await helper.createIdPackage(currentSecretSeed);
        myPrivateKey = idPackage.privateKey;
        myPublicKey = idPackage.publicKey;
        myIndentity = idPackage.publicId;
        LOG("node", "my identity: " + myIndentity);

        await initToNodeSocket();

        // Mining stays parked until the node tells us this epoch's threshold, task hashes and a live
        // anchor. Everything after this is driven by watchMiningSeed's periodic refresh.
        AntTreeManager.init(process.env.OPERATOR_SEED || "");
        AntTreeManager.watch();

        if (!(await syncAntEpochContext())) {
            LOG("warning", "could not read the ant epoch context yet; mining is parked");
        }
        await syncAnchor(true);
        AntJobManager.refresh();
    }

    export async function signRawSolutionData(
        data: Uint8Array
    ): Promise<Uint8Array> {
        // K12 over everything past the request header, signature appended.
        if (data.length !== RawAntSolutionSize) {
            throw new Error(
                `Invalid data size: ${data.length}, expected: ${RawAntSolutionSize}`
            );
        }
        // check if private key or public key is all zero
        if (
            myPrivateKey.length !== 32 ||
            myPublicKey.length !== 32 ||
            myPrivateKey.every((byte) => byte === 0) ||
            myPublicKey.every((byte) => byte === 0)
        ) {
            throw new Error("Invalid private or public key");
        }

        let { schnorrq, K12 } = await crypto.crypto;
        const digest = new Uint8Array(QubicDefinitions.DIGEST_LENGTH).fill(0);

        // skip request response header
        let dataToSign = data.slice(8);

        K12(dataToSign, digest, QubicDefinitions.DIGEST_LENGTH);
        const signature = schnorrq.sign(myPrivateKey, myPublicKey, digest);

        // append signature to data
        const signedData = new Uint8Array(data.length + signature.length);
        signedData.set(data, 0);
        signedData.set(signature, data.length);

        // return signed data
        return signedData;
    }

    // Stage 1 of an ant submission: hand the solution to the computor that owns the tree. That
    // computor's node re-scores it, publishes the on-chain transaction and funds the 1,000,000 QU
    // deposit from its own balance - the pool posts nothing on chain and risks nothing here.
    export function prepareAntSolutionData(
        nonceHex: string,
        computorId: string,
        parentTick: number,
        parentSolutionIndexInTick: number,
        anchorTick: number,
        claimedScore: number
    ): Buffer {
        if (nonceHex.length !== 64) {
            throw new Error(`Invalid nonce length: ${nonceHex.length}`);
        }
        if (computorId.length !== 60) {
            throw new Error(
                `Invalid computorId length: ${computorId.length}, expected: 60`
            );
        }
        if (
            !Number.isInteger(claimedScore) ||
            claimedScore < 0 ||
            claimedScore > BPP9000_MAX_SCORE
        ) {
            throw new Error(`Invalid BPP9000 score: ${claimedScore}`);
        }
        if (!Number.isInteger(anchorTick) || anchorTick <= 0) {
            throw new Error(`Invalid anchor tick: ${anchorTick}`);
        }
        if (!myIndentity || myIndentity.length !== 60) {
            throw new Error(
                "Identity is not set, please init node manager first"
            );
        }

        return addon.prepareAntSolutionData(
            nonceHex,
            computorId,
            currentSecretSeed,
            myIndentity,
            parentTick,
            parentSolutionIndexInTick,
            anchorTick,
            claimedScore
        );
    }

    export async function sendSolutionV2(data: Uint8Array): Promise<boolean> {
        return new Promise(async (resolve, reject) => {
            let ip = await getRandomIpFromList();
            if (!ip) {
                return reject(new Error("ip to submit not found"));
            }
            addon.sendSolutionV2(ip, data, (isOK: boolean) => {
                if (isOK) {
                    resolve(isOK);
                } else {
                    reject(new Error("failed to send solution v2"));
                }
            });
        });
    }

    export function getMiningSeed() {
        return currentMiningSeed;
    }

    // ------------------------------------------------------------------------------------------
    // Ant colony: tree reads and the parent-network store
    // ------------------------------------------------------------------------------------------

    // The network a verified solution evolved. Taken once - the caller owns it after this.
    export function takeAntAnn(md5Hash: string): string | null {
        return addon.takeAntAnn(md5Hash);
    }

    // Makes a network extendable: verification refuses to score a child whose parent is unknown.
    export function registerAntParentAnn(
        tick: number,
        index: number,
        annHex: string
    ) {
        return addon.registerAntParentAnn(tick, index, annHex);
    }

    export function clearAntParentAnn() {
        addon.clearAntParentAnn();
    }

    // Both reads are operator-signed and resolve to null on any failure, because a pool that cannot
    // read its tree is not broken - it just mines from the root.
    export async function getAntIdentityTree(
        ip: string,
        computorId: string,
        operatorSeed: string
    ): Promise<AntIdentityTreeNode[] | null> {
        return new Promise((resolve) => {
            addon.getAntIdentityTree(ip, computorId, operatorSeed, resolve);
        });
    }

    // `answered` false means the node did not reply at all - worth retrying. `answered` true with a
    // null annHex is the node saying it has no stored network for that ref, which is final.
    export async function getAntParentAnn(
        ip: string,
        tick: number,
        index: number,
        operatorSeed: string
    ): Promise<{ answered: boolean; annHex: string | null }> {
        return new Promise((resolve) => {
            addon.getAntParentAnn(ip, tick, index, operatorSeed, resolve);
        });
    }

    // ------------------------------------------------------------------------------------------
    // Ant colony: epoch context and anchors
    // ------------------------------------------------------------------------------------------

    // True when the pool knows enough to hand out work. Everything else is a hard stop rather than a
    // degraded mode, because a wrong threshold or a wrong task costs 1,000,000 QU per submission.
    // The task hashes this build scores against; sent to workers so they can refuse a wrong task file
    // before wasting a single walk.
    export function getTaskHashes() {
        return getOurTaskHashes();
    }

    export function canMineAnt() {
        return antContext !== null && !antTaskMismatch && currentAnchor !== null;
    }

    export async function syncAntEpochContext(): Promise<boolean> {
        const ip = await getRandomIpFromList();
        if (!ip) return false;

        const context = await new Promise<AntEpochContext | null>((resolve) => {
            addon.getAntEpochContext(ip, resolve);
        });
        if (!context) return false;

        // A zero spectrum digest means the node has not initialised its colony for this epoch. Every
        // root derived from it would be wrong, so treat it as "no context yet" rather than mining
        // against a pool of zeros.
        if (/^0+$/.test(context.spectrumDigest)) {
            LOG(
                "warning",
                "node returned a zero spectrum digest; ant colony not initialised there yet"
            );
            return false;
        }

        // The node scores against ITS pinned task. If ours differs, every claimed score is wrong and
        // every submission forfeits the deposit - so stop rather than mine garbage.
        const ourHashes = getOurTaskHashes();
        const mismatch =
            context.topologyHash.toLowerCase() !== ourHashes.topologyHash.toLowerCase() ||
            context.dataHash.toLowerCase() !== ourHashes.dataHash.toLowerCase();
        if (mismatch !== antTaskMismatch) {
            antTaskMismatch = mismatch;
            if (mismatch) {
                LOG(
                    "error",
                    `TASK MISMATCH: node scores against a different bpp9000 task ` +
                        `(topology ${context.topologyHash}, data ${context.dataHash}). Mining is halted.`
                );
            } else {
                LOG("node", "bpp9000 task matches the node's canonical hashes");
            }
        }

        // The spectrum digest IS the mining seed the random2 pool is built from. If the two node
        // reads disagree we are mid-transition; trust the epoch context and let the next sync settle.
        if (
            currentMiningSeed &&
            context.spectrumDigest.toLowerCase() !==
                currentMiningSeed.toLowerCase()
        ) {
            LOG(
                "warning",
                "epoch spectrum digest differs from the synced mining seed; epoch transition?"
            );
        }

        const previousEpoch = antContext?.epoch;
        antContext = context;
        applyNetThreshold(context.threshold);

        if (previousEpoch !== undefined && previousEpoch !== context.epoch) {
            await onAntEpochChanged(previousEpoch, context.epoch);
        }
        return true;
    }

    // Trees and roots reset with the new spectrum digest, and the node's anchor ring is rebuilt, so
    // everything still in flight from the old epoch is unsubmittable. Drop it rather than let it
    // trickle out and get rejected.
    async function onAntEpochChanged(oldEpoch: number, newEpoch: number) {
        LOG("node", `ant epoch ${oldEpoch} -> ${newEpoch}, flushing in-flight work`);
        currentAnchor = null;
        solutionsToSubmitQueue = [];
        SolutionManager.clearAllQueue();
        ComputorIdManager.clearSubmittedSolutions();
        // Trees reset with the new spectrum digest: last epoch's refs name nothing.
        AntTreeManager.clear();
        await syncAnchor(true);
    }

    // Anchors come only from non-empty ticks: an empty tick records no TickData and therefore no
    // anchor digest, and a solution anchored on one is rejected as stale WITH the deposit forfeited.
    // Walk back from the latest tick until the node hands us a real one.
    export async function syncAnchor(force = false): Promise<boolean> {
        if (antTaskMismatch) return false;

        const tip = Math.max(lastHighestTick, Explorer?.ticksData?.tickInfo?.tick || 0);
        if (!tip) return false;

        if (
            !force &&
            currentAnchor &&
            tip - currentAnchor.tick < ANCHOR_MAX_AGE_TICKS
        ) {
            return true;
        }

        const ip = await getRandomIpFromList();
        if (!ip) return false;

        // Start one behind the tip: the current tick has no committed TickData yet.
        const anchor = await new Promise<{
            tick: number;
            digest: string;
        } | null>((resolve) => {
            addon.resolveAntAnchor(ip, tip - 1, ANCHOR_SEARCH_DEPTH, resolve);
        });

        if (!anchor) {
            LOG(
                "warning",
                `no anchored tick in the ${ANCHOR_SEARCH_DEPTH} ticks below ${tip}`
            );
            return false;
        }

        if (currentAnchor?.tick !== anchor.tick) {
            currentAnchor = { tick: anchor.tick, digest: anchor.digest };
            LOG("node", `anchor tick ${anchor.tick} digest=${anchor.digest}`);
        }
        return true;
    }

    export async function syncMiningSeed() {
        let canBreak = false;
        while (true) {
            try {
                if (canBreak) break;
                let candicateIp = await getRandomIpFromList();
                await new Promise((resolve, reject) => {
                    addon.getMiningCurrentMiningSeed(
                        candicateIp,
                        async (newSeed: string, tick: number) => {
                            if (tick > lastHighestTick) lastHighestTick = tick;
                            if (
                                checkAndRemoveIpsIfInactive({
                                    ip: candicateIp,
                                    tick,
                                }) ||
                                newSeed === "-1"
                            ) {
                                if (candicateIp in nodeIpsFailedMap)
                                    nodeIpsFailedMap[candicateIp]++;
                                await new Promise((resolve) => {
                                    setTimeout(() => {
                                        resolve(undefined);
                                    }, FIVE_SECONDS);
                                });
                                return reject(
                                    new Error("failed to get new seed")
                                );
                            }
                            currentMiningSeed = newSeed;
                            canBreak = true;
                            lastSuccessSyncSeed.fake = Date.now();
                            lastSuccessSyncSeed.real = Date.now();
                            nodeIpsFailedMap[candicateIp] = 0;
                            resolve(undefined);
                        }
                    );
                });
            } catch (e: any) {
                //  LOG("error", "NodeManager.syncMiningSeed: " + e.message);
                continue;
            }
        }
    }

    export function watchMiningSeed() {
        let isProcessing = false;
        let failedCount = 0;
        setInterval(async () => {
            try {
                if (Date.now() - lastSuccessSyncSeed.fake > ONE_MINUTE * 1) {
                    LOG("warning", "failed to get new seed for 1 minute");
                    lastSuccessSyncSeed.fake = Date.now();
                }
                if (isProcessing) return;

                isProcessing = true;
                let oldSeed = currentMiningSeed;
                await syncMiningSeed();
                if (oldSeed !== currentMiningSeed) {
                    SocketManager.broadcast(
                        QatumEvents.getNewSeedPacket(currentMiningSeed)
                    );
                    LOG("node", "new seed: " + currentMiningSeed);
                }
                await syncAntEpochContext();
                await syncAnchor();
                AntJobManager.refresh();
                isProcessing = false;
                failedCount = 0;
            } catch (e: any) {
                if (failedCount > 3) LOG("warning", e.message);
            }
        }, FIVE_SECONDS * 2);
    }
}

export default NodeManager;
