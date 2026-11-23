import { md5 } from "hash-wasm";
import { DATA_PATH } from "../consts/path";
import { ONE_SECOND, THREE_MINUTES } from "../consts/time";
import Platform from "../platform/platform";
import QatumEvents from "../qatum/qatum-events";
import {
    ComputorEditableFields,
    ComputorIdDataApi,
    ComputorIdDataMap,
    MiningConfig,
    SolutionData,
    Transaction,
} from "../types/type";
import LOG from "../utils/logger";
import ApiData from "../utils/qli-apis/global-data";
import syncAvgScore from "../utils/qli-apis/sync-avg-score";
import { SocketManager } from "./socket-manager";
import fs from "fs";
import { SolutionManager } from "./solution-manager";
import qliFetch from "../utils/qli-apis/qli-fetch";
import WorkerManager from "./worker-manager";
import { ClusterSocketManager } from "../verification-cluster/cluster-socket-manager";
import Explorer from "../utils/explorer";
import PaymentManager from "./payment-manager";
import QatumDb from "../database/db";
import {
    ANT_SOLUTION_SECURITY_DEPOSIT,
    antSolutionKey,
} from "../utils/bpp9000";
import AntJobManager from "./ant-job-manager";
import NodeManager from "./node-manager";
import { wait } from "../utils/wait";

export namespace ComputorIdManager {
    export const NO_MINER_SCORE = 0xffffffff;

    let miningConfig: MiningConfig = {
        diffHashRateToBalance: 1000, // hashrate difference between highest - lowest to balance
        diffSolutionToBalance: 10, // error difference between worst and best identity before balancing
        avgOverRate: 1.06, // when above average error, target avgScore / avgOverRate
    };

    let computorIdMap: ComputorIdDataMap = {};

    let lastTick = 0;
    let isFetchingScore = false;
    let fetchingTimes = 1;
    let isDiskLoaded = false;
    let isUsingRpcApi = process.env.USE_RPC_API === "true";

    export let lastFetchScoreTime = Date.now();

    export function toApiFormat() {
        let apiData: ComputorIdDataApi[] = [];
        for (let computorId in computorIdMap) {
            apiData.push({
                id: computorId,
                workers: Object.keys(computorIdMap[computorId].workers).length,
                totalHashrate: computorIdMap[computorId].totalHashrate,
                score: computorIdMap[computorId].score,
                bcscore: computorIdMap[computorId].bcscore,
                mining: computorIdMap[computorId].mining,
                followingAvgScore: computorIdMap[computorId].followingAvgScore,
                targetScore: computorIdMap[computorId].targetScore,
                ip: computorIdMap[computorId].ip,
                lastUpdateScoreTime:
                    computorIdMap[computorId].lastUpdateScoreTime,
                balance: computorIdMap[computorId].balance,
                canFundDeposit:
                    computorIdMap[computorId].balance >=
                    ANT_SOLUTION_SECURITY_DEPOSIT,
                submittedSolutions: {
                    isWrittenToBC: Object.values(
                        computorIdMap[computorId].submittedSolutions
                    ).filter((s) => s.isWrittenToBC).length,
                    total: Object.keys(
                        computorIdMap[computorId].submittedSolutions
                    ).length,
                },
                solutionsFetched:
                    computorIdMap[computorId].solutionsFetched.length,
            });
        }

        return apiData;
    }

    export function addDummyComputor() {
        computorIdMap[
            "MSKFZNEKCTUIYBIJCMPGZFQYHHCDBVPLJHOVGFHFXCUDIVQQUQYLGZIGMXPN"
        ] = {
            workers: {},
            totalHashrate: 0,
            score: NO_MINER_SCORE,
            bcscore: NO_MINER_SCORE,
            mining: true,
            ip: "82.197.173.132",
            followingAvgScore: false,
            targetScore: undefined,
            lastUpdateScoreTime: 0,
            balance: 0,
            lastBalanceCheckTime: 0,
            solutionsFetched: [],
            submittedSolutions: {},
        };
    }

    // Keyed the way the node keys its replay filter: (pubkey, parentRef, nonce). The anchor is
    // excluded on purpose - a fresh anchor does not make the same nonce on the same parent a new
    // solution, and resubmitting it would only earn RejectReplay.
    export function writeSolution(
        computorId: string,
        nonce: string,
        parentTick: number,
        parentSolutionIndexInTick: number
    ) {
        if (!computorIdMap[computorId]) {
            return false;
        }

        const key = antSolutionKey(
            computorId,
            parentTick,
            parentSolutionIndexInTick,
            nonce
        );

        //check if this solution is written before
        if (computorIdMap[computorId].submittedSolutions[key]) {
            return false;
        }

        if (
            computorIdMap[computorId].solutionsFetched.find((solution, _) => {
                return (
                    solution.parentTick === parentTick &&
                    solution.parentSolutionIndexInTick ===
                        parentSolutionIndexInTick &&
                    solution.nonce === nonce
                );
            })
        ) {
            return false;
        }

        computorIdMap[computorId].submittedSolutions[key] = {
            isWrittenToBC: false,
            submittedTime: Date.now(),
        };

        return true;
    }

    export function deleteAllWorkersForAllComputorId(cloneComputorIdMap: any) {
        //@ts-ignore
        let computorIdMap = cloneComputorIdMap || getComputorIds();
        for (let computorId in computorIdMap) {
            computorIdMap[computorId].workers = {};
            computorIdMap[computorId].totalHashrate = 0;
        }
    }

    export async function saveData(
        epoch?: number,
        needToDeleteWorkers: boolean = true
    ) {
        if (!isDiskLoaded) return;
        await saveToDisk(epoch, needToDeleteWorkers);
        await saveToDb();
    }

    export async function saveToDb() {
        await QatumDb.setPoolConfigType<MiningConfig>(
            "mining-config",
            miningConfig
        );
    }

    export async function saveToDisk(
        epoch?: number,
        needToDeleteWorkers: boolean = true
    ) {
        try {
            let clone = structuredClone(computorIdMap);
            deleteAllWorkersForAllComputorId(clone);

            if (needToDeleteWorkers) {
                deleteAllWorkersForAllComputorId(computorIdMap);
            }
            resetTargetForAllComputorId();
            fs.writeFileSync(
                `${DATA_PATH}/computorIdMap-${
                    epoch || Explorer.ticksData?.tickInfo?.epoch
                }.json`,
                JSON.stringify(clone)
            );
            fs.writeFileSync(
                `${DATA_PATH}/miningConfig.json`,
                JSON.stringify(miningConfig)
            );
        } catch (error: any) {
            LOG("error", `ComputorIdManager.saveToDisk: ${error.message}`);
        }
    }

    export function resetTargetForAllComputorId() {
        for (let computorId in computorIdMap) {
            computorIdMap[computorId].targetScore = undefined;
        }
    }

    export async function loadData(epoch?: number) {
        await loadFromDisk(epoch);
        await loadFromDb();

        isDiskLoaded = true;
    }

    export async function loadFromDb() {
        let dbMiningConfig = await QatumDb.getPoolConfigType<MiningConfig>(
            "mining-config"
        );

        if (dbMiningConfig) {
            miningConfig = {
                ...miningConfig,
                ...dbMiningConfig,
            };
        }
    }

    export async function loadFromDisk(epoch?: number) {
        try {
            if (!epoch) {
                LOG(
                    "error",
                    "ComputorIdManager.loadFromDisk: epoch not found (no tick data)"
                );
                await Platform.exit(1);
            }

            computorIdMap = JSON.parse(
                fs
                    .readFileSync(`${DATA_PATH}/computorIdMap-${epoch}.json`)
                    .toString()
            );
        } catch (error: any) {
            if (error.message.includes("no such file or directory")) {
                LOG(
                    "sys",
                    `computorIdMap-${epoch}.json not found, will create new one`
                );
            } else {
                LOG(
                    "error",
                    "ComputorIdManager.loadFromDisk: " + error.message
                );
                await Platform.exit(1);
            }
        }

        try {
            miningConfig = JSON.parse(
                fs.readFileSync(`${DATA_PATH}/miningConfig.json`).toString()
            );
        } catch (error: any) {
            if (error.message.includes("no such file or directory")) {
                LOG("sys", `miningConfig.json not found, will create new one`);
            } else {
                LOG("error", "ComputorIdManager.loadFromDisk" + error.message);
                await Platform.exit(1);
            }
        }
    }

    export function setMiningConfig(newConfig: any) {
        miningConfig = {
            ...miningConfig,
            ...newConfig,
        };
    }

    // The ids currently mining, which is the set whose trees are worth reading.
    export function getMiningIds() {
        return Object.keys(computorIdMap).filter(
            (id) => computorIdMap[id].mining
        );
    }

    export function getMiningConfig() {
        return miningConfig;
    }

    export async function init() {
        LOG("sys", "init computor id manager");

        await syncAvgScore();
        await fetchScoreV2();
        setInterval(async () => {
            try {
                await syncAvgScore();
                checkAndRemoveIfTargetScoreReached();

                if (tryLoadAllWorkersToComputorId()?.canBalanceHashrate) {
                    autoBalanceComputorIdHashrate(true);
                }
            } catch (error: any) {
                LOG("error", "ComputorIdManager.init: " + error.message);
            }
        }, THREE_MINUTES);

        setInterval(async () => {
            await fetchScoreV2(
                true,
                fetchingTimes % (THREE_MINUTES / (ONE_SECOND * 10)) === 0
            );
            fetchingTimes++;
        }, ONE_SECOND * 10);

        await syncBalances();
        setInterval(syncBalances, THREE_MINUTES);
    }

    export function createRandomIdWithMaxTotalHashrate(
        maxTotalHashrate: number,
        mining: boolean = true
    ) {
        //random A-Z 60 letters
        let randomId = "";
        let currentHashrate = 0;
        for (let i = 0; i < 60; i++) {
            randomId += String.fromCharCode(
                65 + Math.floor(Math.random() * 26)
            );
        }
        addComputorId(randomId);
        setMining(randomId, mining);

        while (currentHashrate < maxTotalHashrate) {
            let randomHashrate = Math.floor(Math.random() * 100 + 1);
            currentHashrate += randomHashrate;
            addWorker(randomId, randomId + Math.random(), randomHashrate);
        }
    }

    export function getLowestHashrateActiveComputorId(
        needEnableFollow: boolean = false
    ) {
        let computorId = null;
        let hashrate = Infinity;
        for (let id in computorIdMap) {
            if (!computorIdMap[id].mining) continue;
            if (needEnableFollow && !computorIdMap[id].followingAvgScore)
                continue;
            if (computorIdMap[id].totalHashrate <= hashrate) {
                computorId = id;
                hashrate = computorIdMap[id].totalHashrate;
            }
        }
        return computorId;
    }

    export function getLowestScoreActiveComputorId(
        needEnableFollow: boolean = false
    ) {
        let computorId = null;
        let score = Infinity;
        for (let id in computorIdMap) {
            if (!computorIdMap[id].mining) continue;
            if (needEnableFollow && !computorIdMap[id].followingAvgScore)
                continue;
            if (computorIdMap[id].bcscore <= score) {
                computorId = id;
                score = computorIdMap[id].bcscore;
            }
        }
        return computorId;
    }

    export function getHighestScoreActiveComputorId(
        needEnableFollow: boolean = false
    ) {
        let computorId = null;
        let score = 0;
        for (let id in computorIdMap) {
            if (!computorIdMap[id].mining) continue;
            if (needEnableFollow && !computorIdMap[id].followingAvgScore)
                continue;
            if (computorIdMap[id].bcscore >= score) {
                computorId = id;
                score = computorIdMap[id].bcscore;
            }
        }
        return computorId;
    }

    export function getHighestHashrateActiveComputorId(
        needEnableFollow: boolean = false
    ) {
        let computorId = null;
        let hashrate = 0;
        for (let id in computorIdMap) {
            if (!computorIdMap[id].mining) continue;
            if (needEnableFollow && !computorIdMap[id].followingAvgScore)
                continue;
            if (computorIdMap[id].totalHashrate >= hashrate) {
                computorId = id;
                hashrate = computorIdMap[id].totalHashrate;
            }
        }
        return computorId;
    }

    export function getNumberOfActiveComputorId() {
        let count = 0;
        for (let id in computorIdMap) {
            if (computorIdMap[id].mining) count++;
        }
        return count;
    }

    export function syncNewComputorIdForSockets() {
        let socketMap = SocketManager.getSocketMap();
        for (let socketUUID in socketMap) {
            let thisSocket = socketMap[socketUUID];
            let currentComputorId = getComputorIdBySocketUUID(socketUUID);
            if (currentComputorId !== thisSocket.computorId) {
                thisSocket.write(
                    QatumEvents.getNewComputorIdPacket(
                        currentComputorId as string
                    )
                );
                thisSocket.computorId = currentComputorId as string;
                // The job carries the computor, so the reassignment only takes effect once the
                // worker has a job naming the new one.
                AntJobManager.sendJobTo(thisSocket, currentComputorId as string);
            }
        }
    }

    export function isThereComputorIdFollowingTargetScore() {
        for (let computorId in computorIdMap) {
            if (!isNaN(computorIdMap[computorId].targetScore as number))
                return true;
        }
        return false;
    }

    export function checkAndRemoveIfTargetScoreReached() {
        for (let computorId in computorIdMap) {
            if (
                (!isNaN(getComputorId(computorId).targetScore as number) &&
                    getComputorId(computorId).bcscore <=
                        (getComputorId(computorId).targetScore as number)) ||
                !getComputorId(computorId).mining
            ) {
                getComputorId(computorId).targetScore = undefined;
            }
        }
    }

    export function tryLoadAllWorkersToComputorId() {
        let lowestTotalHashrateIdEnabledFollowing =
            getLowestHashrateActiveComputorId(true) as string;

        if (isThereComputorIdFollowingTargetScore()) {
            return {
                canBalanceHashrate: false,
            };
        }

        // Lower BPP9000 errors are better; direct workers to the worst identity.
        let highestscoreId = getHighestScoreActiveComputorId();
        let lowestscoreId = getLowestScoreActiveComputorId();

        if (highestscoreId && lowestscoreId) {
            if (
                getComputorId(highestscoreId).bcscore -
                    getComputorId(lowestscoreId).bcscore >
                miningConfig.diffSolutionToBalance
            ) {
                getComputorId(highestscoreId).targetScore =
                    getComputorId(lowestscoreId).bcscore;

                for (let computorId in computorIdMap) {
                    if (computorId === highestscoreId) continue;

                    moveAllWorkersFromComputorId(computorId, highestscoreId);
                }

                syncNewComputorIdForSockets();

                return {
                    canBalanceHashrate: false,
                };
            }
        }

        //check follow avg score
        if (!lowestTotalHashrateIdEnabledFollowing) {
            return {
                canBalanceHashrate: true,
            };
        }
        if (
            ApiData.avgScore > 0 &&
            (getComputorId(lowestTotalHashrateIdEnabledFollowing)
                .bcscore as number) > ApiData.avgScore
        ) {
            getComputorId(lowestTotalHashrateIdEnabledFollowing).targetScore =
                ApiData.avgScore / miningConfig.avgOverRate;

            for (let computorId in computorIdMap) {
                if (computorId === lowestTotalHashrateIdEnabledFollowing)
                    continue;

                moveAllWorkersFromComputorId(
                    computorId,
                    lowestTotalHashrateIdEnabledFollowing
                );
            }

            syncNewComputorIdForSockets();

            return {
                canBalanceHashrate: false,
            };
        }

        return {
            canBalanceHashrate: true,
        };
    }

    export function autoBalanceComputorIdHashrate(isBroadcast: boolean = true) {
        let maxHashrate = getComputorId(
            getHighestHashrateActiveComputorId() || ""
        )?.totalHashrate;
        let minHashrate = getComputorId(
            getLowestHashrateActiveComputorId() || ""
        )?.totalHashrate;
        let totalHashrate = getTotalHashrateActiveComputorId();

        if (isNaN(maxHashrate) || isNaN(minHashrate)) return;

        let avgHashrate = totalHashrate / getNumberOfActiveComputorId();
        let positiveDiffArr: any[] = [];

        for (let id in computorIdMap) {
            let theComputorId = getComputorId(id);
            let diff = theComputorId.totalHashrate - avgHashrate;

            if (!theComputorId.mining && theComputorId.totalHashrate > 0) {
                let workersKey = Object.keys(theComputorId.workers);
                let workersArray = workersKey.map((workerUuid) => {
                    return {
                        uuid: workerUuid,
                        currentIts: theComputorId.workers[workerUuid],
                    };
                });

                positiveDiffArr.push({
                    id: id,
                    diff: diff,
                    candicates: workersArray,
                });
                continue;
            }

            if (maxHashrate - minHashrate < miningConfig.diffHashRateToBalance)
                continue;

            if (diff > 0) {
                let workersKey = Object.keys(theComputorId.workers);
                let workersArray = workersKey
                    .map((workerUuid) => {
                        return {
                            uuid: workerUuid,
                            currentHashrate: theComputorId.workers[
                                workerUuid
                            ] as number,
                        };
                    })
                    .sort((a, b) => a.currentHashrate - b.currentHashrate);

                let currentCandidateTotalIts = 0;
                let lastCandicateIndex = -1;
                for (let i = 0; i < workersArray.length; i++) {
                    if (
                        currentCandidateTotalIts +
                            workersArray[i].currentHashrate <
                        diff
                    ) {
                        currentCandidateTotalIts +=
                            workersArray[i].currentHashrate;
                        lastCandicateIndex = i;
                    } else {
                        break;
                    }
                }

                if (lastCandicateIndex === -1) continue;
                let candicatesArray = workersArray.slice(0, lastCandicateIndex);

                positiveDiffArr.push({
                    id: id,
                    diff: diff,
                    candicates: candicatesArray,
                });
            }
        }

        //balancing hashrate
        for (let positiveDiff of positiveDiffArr) {
            for (let candicate of positiveDiff.candicates) {
                let lowestTotalHashrateId =
                    getLowestHashrateActiveComputorId() || "";
                if (!lowestTotalHashrateId) continue;
                moveWorkerToComputorId(lowestTotalHashrateId, candicate.uuid);

                if (isBroadcast) {
                    let thisSocket = SocketManager.getSocket(candicate.uuid);
                    if (!thisSocket) continue;
                    thisSocket?.write(
                        QatumEvents.getNewComputorIdPacket(
                            lowestTotalHashrateId
                        )
                    );
                    SocketManager.getSocket(candicate.uuid).computorId =
                        lowestTotalHashrateId;
                    AntJobManager.sendJobTo(thisSocket, lowestTotalHashrateId);
                }
            }
        }
    }

    export function updateHashrate(
        computorId: string,
        workerUuid: string,
        newHashrate: number
    ) {
        if (!getComputorId(computorId)) return;
        let previousHashrate =
            getComputorId(computorId).workers[workerUuid] || 0;
        getComputorId(computorId).workers[workerUuid] = newHashrate;
        getComputorId(computorId).totalHashrate +=
            newHashrate - previousHashrate;
    }

    export function getTotalHashrateActiveComputorId() {
        let hashrate = 0;
        for (let id in computorIdMap) {
            if (computorIdMap[id].mining) continue;
            hashrate += computorIdMap[id].totalHashrate;
        }
        return hashrate;
    }

    export async function resetComputorData() {
        for (let computorId in computorIdMap) {
            getComputorId(computorId).score = NO_MINER_SCORE;
            getComputorId(computorId).bcscore = NO_MINER_SCORE;
            getComputorId(computorId).lastUpdateScoreTime = 0;
            getComputorId(computorId).solutionsFetched = [];
            getComputorId(computorId).submittedSolutions = {};
        }
        resetTargetForAllComputorId();
    }

    export function markSolutionAsWrittenToBC(
        computorId: string,
        nonce: string,
        parentTick: number,
        parentSolutionIndexInTick: number
    ) {
        if (!getComputorId(computorId)) return;
        const key = antSolutionKey(
            computorId,
            parentTick,
            parentSolutionIndexInTick,
            nonce
        );
        if (!getComputorId(computorId).submittedSolutions[key]) return;
        getComputorId(computorId).submittedSolutions[key].isWrittenToBC = true;
    }

    // Trees and roots reset with the epoch's new spectrum digest, so last epoch's replay keys mean
    // nothing and holding them would block legitimate resubmissions.
    export function clearSubmittedSolutions() {
        for (let computorId in computorIdMap) {
            computorIdMap[computorId].submittedSolutions = {};
        }
    }

    export function pushToFetched(computorId: string, solution: SolutionData) {
        if (!getComputorId(computorId)) return;
        if (
            getComputorId(computorId).solutionsFetched.find(
                (s) =>
                    s.parentTick === solution.parentTick &&
                    s.parentSolutionIndexInTick ===
                        solution.parentSolutionIndexInTick &&
                    s.nonce === solution.nonce
            )
        )
            return;
        getComputorId(computorId).solutionsFetched.push(solution);
    }

    // 2% pool fee (matches every other pool-pay.com coin's real live config: 1% shown publicly +
    // 1% folded-in clone-protection donation that would otherwise be a separate on-chain tx -- see
    // new-coin-launch-checklist.md section 3). Qubic has no blockUnlocker/poolFee config field to
    // read this from (this whole backend is bespoke, not the usual template), so it lives here as
    // the one place the real payout number for an epoch gets computed.
    const POOL_FEE_RATE = 0.02;
    const EPOCH_SNAPSHOT_PATH = `${DATA_PATH}/epoch-incoming-snapshot.json`;

    function readIncomingSnapshot(): number | null {
        try {
            const raw = JSON.parse(
                fs.readFileSync(EPOCH_SNAPSHOT_PATH, "utf-8")
            );
            return Number.isFinite(raw?.incomingAmount)
                ? raw.incomingAmount
                : null;
        } catch {
            return null;
        }
    }

    function writeIncomingSnapshot(incomingAmount: number) {
        fs.writeFileSync(
            EPOCH_SNAPSHOT_PATH,
            JSON.stringify({ incomingAmount, savedAt: Date.now() })
        );
    }

    // Called right as an epoch ends (see the "new epoch" block in fetchScoreV2 below). Figures out
    // how much the real network credited our identity during the epoch that just ended -- diffed
    // against lifetime incomingAmount, NOT plain balance, so our own outgoing payouts in between
    // don't make this look smaller than it really was -- takes the pool fee off the top, divides by
    // the epoch's real total accepted solutions, and posts the result the same way an admin would
    // via POST /solutionData, so PaymentManager.calculateAndInsertRewardPayments (called right after
    // this, same block) and the real payout queue downstream of it have a real number to work with
    // without a human needing to compute and enter it by hand every single epoch.
    export async function settleEpochPayout(endedEpoch: number) {
        try {
            const myId = NodeManager.getMyIdentity();
            if (!myId) return;

            const currentIncoming = await Explorer.getIncomingAmountOfAId(
                myId
            );
            const previousIncoming = readIncomingSnapshot();

            if (previousIncoming === null) {
                // First time this has ever run: nothing to compare against yet (and the snapshot
                // would otherwise include the original funding deposit as if it were epoch reward).
                writeIncomingSnapshot(currentIncoming);
                LOG(
                    "wallet",
                    `epoch ${endedEpoch}: no prior incoming snapshot, seeding one at ${currentIncoming} QU (nothing paid this epoch)`
                );
                return;
            }

            const earnedThisEpoch = currentIncoming - previousIncoming;
            writeIncomingSnapshot(currentIncoming);

            if (earnedThisEpoch <= 0) {
                LOG(
                    "wallet",
                    `epoch ${endedEpoch}: no new incoming QU since last epoch (${currentIncoming} QU total) -- nothing to pay out`
                );
                return;
            }

            const solutions = (await QatumDb.getSolutionsInEpoch(
                endedEpoch
            )) as { isWritten?: boolean }[] | undefined;
            const totalWritten =
                solutions?.filter((s) => s.isWritten).length || 0;

            if (totalWritten === 0) {
                LOG(
                    "warning",
                    `epoch ${endedEpoch}: earned ${earnedThisEpoch} QU but tracked 0 written solutions -- cannot split it per-wallet, leaving it for manual review`
                );
                return;
            }

            const netAfterFee = Math.floor(
                earnedThisEpoch * (1 - POOL_FEE_RATE)
            );
            const solutionValue = Math.floor(netAfterFee / totalWritten);

            QatumDb.setEpochSolutionValue({
                epoch: endedEpoch,
                solutionValue,
                shareValue: solutionValue,
            });

            LOG(
                "wallet",
                `epoch ${endedEpoch} settled: earned ${earnedThisEpoch} QU, ` +
                    `${(POOL_FEE_RATE * 100).toFixed(0)}% fee -> ${netAfterFee} QU net, ` +
                    `${totalWritten} solutions -> solutionValue ${solutionValue} QU each`
            );
        } catch (error: any) {
            LOG(
                "error",
                `ComputorIdManager.settleEpochPayout: ${error.message}`
            );
        }
    }

    export async function fetchScoreV2(
        fromLastTick: boolean = false,
        isSyncScore: boolean = false,
        waitTillAvailable: boolean = false
    ) {
        if (!isUsingRpcApi) {
            await SolutionManager.processPendingToGetProcessQueue();
            await syncScoreFromQli();
            return;
        }
        if (waitTillAvailable && isFetchingScore) {
            await new Promise((resolve) => {
                let interval = setInterval(() => {
                    if (!isFetchingScore) {
                        clearInterval(interval);
                        resolve(undefined);
                    }
                }, 500);
            });
        }
        if (isFetchingScore) return;
        isFetchingScore = true;
        try {
            await Explorer.syncTicksData();
        } catch (error: any) {
            LOG(
                "error",
                `ComputorIdManager.fetchScoreV2: ${error.message}, skip sync score`
            );
            await wait(ONE_SECOND);
            isFetchingScore = false;
            return await fetchScoreV2(fromLastTick, isSyncScore);
        }

        if (
            Explorer.currentEpoch !== Explorer.ticksData.tickInfo.epoch &&
            Explorer.currentEpoch !== 0
        ) {
            //new epoch
            LOG("sys", `new epoch ${Explorer.ticksData.tickInfo.epoch}`);
            // Order vs. the next call doesn't matter (that one only counts solutions per wallet;
            // the dollar/QU amount is computed lazily later, in getPaymentsAlongWithSolutionsValue,
            // from whatever this writes to the epoch collection) -- grouped here just because both
            // only make sense to run once, right as the epoch that just ended is still fresh.
            await settleEpochPayout(Explorer.currentEpoch);
            await PaymentManager.calculateAndInsertRewardPayments(
                Explorer.currentEpoch
            );
            // Auto-queue the just-ended epoch for real payout -- without this, PaymentManager's
            // watchAndPay() loop never pays anything: epochsNeedTopPay only ever grows via a manual
            // POST /payments/system/epoch admin call. A real pool must pay out automatically, same
            // as every other dvandal-template pool here does once a round/block matures -- no human
            // has to press a button every epoch. isEnablePayment (the operator's own on/off switch,
            // still toggleable via the same admin endpoint) is the real safety gate, not this queue.
            PaymentManager.pushEpochToPay(Explorer.currentEpoch);
            WorkerManager.saveToDisk(Explorer.currentEpoch, false);
            WorkerManager.clearSolutionsForAllWallets();
            ComputorIdManager.saveToDisk(Explorer.currentEpoch, false);
            SolutionManager.saveToDisk(Explorer.currentEpoch);
            SolutionManager.clearAllQueue();
            ClusterSocketManager.resetSolutionsVerifiedForAll();
            await resetComputorData();
        }

        Explorer.currentEpoch = Explorer.ticksData.tickInfo.epoch;

        if (fromLastTick) {
            //scan throught all ticks from last to sync solutions to current tick
            for (
                let tick = lastTick + 1;
                tick <= Explorer.ticksData.tickInfo.tick;
                tick++
            ) {
                let solutionsData = await Explorer.getSolutionsDataInTick(tick);
                for (let solution of solutionsData) {
                    pushToFetched(solution.computorId, {
                        nonce: solution.nonce,
                        parentTick: solution.parentTick,
                        parentSolutionIndexInTick:
                            solution.parentSolutionIndexInTick,
                    });

                    SolutionManager.trySetWritten(solution.md5Hash);

                    markSolutionAsWrittenToBC(
                        solution.computorId,
                        solution.nonce,
                        solution.parentTick,
                        solution.parentSolutionIndexInTick
                    );
                }
            }

            //should only process when have latest solutions
            await SolutionManager.processPendingToGetProcessQueue();
        } else {
            for (let i = 0; i < Object.keys(computorIdMap).length; i++) {
                let computorId = Object.keys(computorIdMap)[i];
                try {
                    let data = await Explorer.getTransactionsOfAId(
                        computorId,
                        Explorer.ticksData.tickInfo.initialTick,
                        Explorer.ticksData.tickInfo.tick
                    );
                    let transactions = (await data.json()).transactions as {
                        transactions: {
                            moneyFlew: boolean;
                            transaction: Transaction;
                        }[];
                    }[];

                    let solutionsFetched: SolutionData[] = [];
                    for (let fatherTx of transactions) {
                        for (let tx of fatherTx.transactions) {
                            if (
                                tx.transaction.sourceId === computorId &&
                                tx.moneyFlew
                            ) {
                                let solutionData =
                                    Explorer.getAntSolutionDataFromTransaction(
                                        tx.transaction
                                    );

                                if (!solutionData) continue;

                                solutionsFetched.push({
                                    nonce: solutionData.nonce,
                                    parentTick: solutionData.parentTick,
                                    parentSolutionIndexInTick:
                                        solutionData.parentSolutionIndexInTick,
                                });

                                let md5Hash = await md5(
                                    antSolutionKey(
                                        computorId,
                                        solutionData.parentTick,
                                        solutionData.parentSolutionIndexInTick,
                                        solutionData.nonce
                                    )
                                );

                                SolutionManager.trySetWritten(md5Hash);

                                markSolutionAsWrittenToBC(
                                    computorId,
                                    solutionData.nonce,
                                    solutionData.parentTick,
                                    solutionData.parentSolutionIndexInTick
                                );
                            }
                        }
                    }

                    if (
                        getComputorId(computorId).solutionsFetched.length === 0
                    ) {
                        getComputorId(computorId).solutionsFetched =
                            solutionsFetched;
                    } else {
                        for (let solution of solutionsFetched) {
                            pushToFetched(computorId, solution);
                        }
                    }
                } catch (error: any) {
                    i--;
                    LOG(
                        "error",
                        "ComputorIdManager.fetchScoreV2: " + error.message
                    );
                }
            }
        }

        if (Explorer.ticksData.tickInfo.tick > lastTick)
            lastTick = Explorer.ticksData.tickInfo.tick;

        if (fromLastTick) {
            if (isSyncScore) await syncScoreFromQli();
        } else {
            await syncScoreFromQli();
        }

        isFetchingScore = false;
        lastFetchScoreTime = Date.now();
    }

    export async function syncScoreFromQli() {
        let qliScores: {
            scores: {
                identity: string;
                score: number;
                adminScore: number;
            }[];
        };

        try {
            qliScores = await qliFetch(`https://api.qubic.li/Score/Get`);

            for (let computorId in computorIdMap) {
                computorIdMap[computorId].score =
                    qliScores?.scores?.find((s) => s.identity === computorId)
                        ?.score ?? NO_MINER_SCORE;
                computorIdMap[computorId].bcscore =
                    qliScores?.scores?.find((s) => s.identity === computorId)
                        ?.adminScore ?? NO_MINER_SCORE;
                computorIdMap[computorId].lastUpdateScoreTime = Date.now();
            }
        } catch (error: any) {
            LOG(
                "error",
                `ComputorIdManager.syncScoreFromQli: ${error.message}, skip sync score`
            );
            return await syncScoreFromQli();
        }
    }

    export async function setScoreForAllComputorId() {
        await fetchScoreV2();
    }

    // A computor that cannot cover the deposit publishes nothing, so its workers mine for nothing.
    // The balance moves slowly, so this runs on its own slow timer rather than with the score sync.
    export async function syncBalances() {
        for (let computorId in computorIdMap) {
            try {
                computorIdMap[computorId].balance =
                    await Explorer.getBalanceOfAId(computorId);
                computorIdMap[computorId].lastBalanceCheckTime = Date.now();

                if (
                    computorIdMap[computorId].mining &&
                    computorIdMap[computorId].balance <
                        ANT_SOLUTION_SECURITY_DEPOSIT
                ) {
                    LOG(
                        "warning",
                        `${computorId} holds ${computorIdMap[computorId].balance} QU, ` +
                            `below the ${ANT_SOLUTION_SECURITY_DEPOSIT} QU ant solution deposit - ` +
                            `it cannot publish solutions`
                    );
                }
            } catch (error: any) {
                LOG(
                    "error",
                    `ComputorIdManager.syncBalances(${computorId}): ${error.message}`
                );
            }
        }
    }

    export function addComputorId(
        computorId: string,
        newSettings: ComputorEditableFields = {}
    ) {
        if (computorIdMap[computorId]) return;
        computorIdMap[computorId] = {
            workers: {},
            totalHashrate: 0,
            score: NO_MINER_SCORE,
            bcscore: NO_MINER_SCORE,
            mining: false,
            followingAvgScore: false,
            targetScore: undefined,
            ip: "",
            lastUpdateScoreTime: 0,
            balance: 0,
            lastBalanceCheckTime: 0,
            solutionsFetched: [],
            submittedSolutions: {},
            ...newSettings,
        };
    }

    export function updateComputorId(
        computorId: string,
        newSettings: ComputorEditableFields = {}
    ) {
        if (!computorIdMap[computorId]) return;
        computorIdMap[computorId] = {
            ...computorIdMap[computorId],
            ...newSettings,
        };
    }

    export function setMining(computorId: string, mining: boolean) {
        computorIdMap[computorId].mining = mining;
    }

    export function removeComputorId(computorId: string) {
        computorIdMap[computorId].mining = false;
        let workers = Object.keys(computorIdMap[computorId].workers);
        while (workers.length > 0) {
            moveWorkerToComputorId(
                getLowestHashrateActiveComputorId() as string,
                workers.pop() as string
            );
        }

        delete computorIdMap[computorId];
    }

    export function addWorker(
        computorId: string,
        socketUUID: string,
        hashrate: number
    ) {
        computorIdMap[computorId].workers[socketUUID] = hashrate;
        computorIdMap[computorId].totalHashrate += hashrate;
    }

    export function removeWorker(computorId: string, socketUUID: string) {
        if (!computorId) {
            computorId = getComputorIdBySocketUUID(socketUUID) as string;
        }
        if (!computorId || !getComputorId(computorId)) return;
        computorIdMap[computorId].totalHashrate -=
            computorIdMap[computorId].workers[socketUUID] || 0;
        delete computorIdMap[computorId].workers[socketUUID];
    }

    export function getComputorId(computorId: string) {
        return computorIdMap[computorId];
    }

    export function getComputorIds() {
        return computorIdMap;
    }

    export function getComputorIdBySocketUUID(socketUUID: string) {
        for (let computorId in computorIdMap) {
            if (
                !isNaN(computorIdMap[computorId].workers[socketUUID] as number)
            ) {
                return computorId;
            }
        }
        return null;
    }

    export function moveWorkerToComputorId(
        computorId: string,
        socketUUID: string
    ) {
        let oldComputorId = getComputorIdBySocketUUID(socketUUID);
        if (oldComputorId) {
            let hashrate = computorIdMap[oldComputorId].workers[socketUUID];
            removeWorker(oldComputorId, socketUUID);
            addWorker(computorId, socketUUID, hashrate as number);
        }
    }

    export function moveAllWorkersFromComputorId(
        oldComputorId: string,
        newComputorId: string
    ) {
        let workers = computorIdMap[oldComputorId].workers;
        for (let socketUUID in workers) {
            addWorker(newComputorId, socketUUID, workers[socketUUID] as number);
            removeWorker(oldComputorId, socketUUID);
        }
    }
}
