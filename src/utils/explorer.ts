import { md5 } from "hash-wasm";
import { FIVE_SECONDS, ONE_SECOND } from "../consts/time";
import { ComputorIdManager } from "../managers/computor-id-manger";
import {
    Solution,
    SolutionData,
    TickData,
    TickInfo,
    Transaction,
} from "../types/type";
import { qfetch } from "./qfetch";
import { wait } from "./wait";
import { DATA_PATH } from "../consts/path";
import fs from "fs";
import LOG from "./logger";
import QatumDb from "../database/db";
import Platform from "../platform/platform";
import { ANT_SOLUTION_INPUT_TYPE, antSolutionKey } from "./bpp9000";

namespace Explorer {
    export let ticksData: TickInfo;
    export let currentEpoch: number = 0;
    let initFailedTimes = 0;
    let isDiskLoaded = false;
    let isUsingRpcApi = process.env.USE_RPC_API === "true";
    export async function loadData() {
        await loadFromDisk();
        await loadFromDb();
        currentEpoch = ticksData.tickInfo.epoch;
        isDiskLoaded = true;
    }

    export async function loadFromDb() {
        let dbTicksData = await QatumDb.getPoolConfigType("ticks-data");
        if (dbTicksData) {
            ticksData = {
                ...ticksData,
                ...dbTicksData,
            };
        }
    }

    export async function loadFromDisk() {
        try {
            ticksData = JSON.parse(
                fs.readFileSync(`${DATA_PATH}/ticksData.json`).toString()
            );
        } catch (error: any) {
            if (error.message.includes("no such file or directory")) {
                LOG("sys", `ticksData.json not found, will create new one`);
            } else {
                LOG("error", "Explorer.loadFromDisk" + error.message);
                await Platform.exit(1);
            }
        }
    }

    export async function saveData() {
        if (!isDiskLoaded) return;
        await saveToDisk();
        await saveToDb();
    }

    export async function saveToDb() {
        await QatumDb.setPoolConfigType("ticks-data", ticksData);
    }

    export async function saveToDisk() {
        try {
            fs.writeFileSync(
                `${DATA_PATH}/ticksData.json`,
                JSON.stringify(ticksData)
            );
        } catch (error: any) {
            LOG("error", `Explorer.saveToDisk: ${error.message}`);
        }
    }

    // An ant solution reaches the chain as AntColonyMiningSolutionTransaction: inputType 12, a
    // 48-byte payload of parentTick | parentSolutionIndexInTick | anchorTick | claimedScore | nonce,
    // published by the COMPUTOR under its own key. Unlike the old solution transaction it carries no
    // mining seed - the seed is the epoch's spectrum digest, the same for every solution that epoch.
    export function getAntSolutionDataFromTransaction(
        transaction: Transaction
    ): {
        nonce: string;
        parentTick: number;
        parentSolutionIndexInTick: number;
        anchorTick: number;
        claimedScore: number;
    } | null {
        if (
            transaction.destId !==
                "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFXIB" ||
            transaction.inputType !== ANT_SOLUTION_INPUT_TYPE ||
            transaction.inputHex.length !== 96
        ) {
            return null;
        }

        const readU32 = (offset: number) =>
            Buffer.from(
                transaction.inputHex.slice(offset * 2, offset * 2 + 8),
                "hex"
            ).readUInt32LE(0);

        return {
            parentTick: readU32(0),
            parentSolutionIndexInTick: readU32(4),
            anchorTick: readU32(8),
            claimedScore: readU32(12),
            nonce: transaction.inputHex.slice(32, 96),
        };
    }

    // dont need this anymore, but keep it for future use
    // async function syncEmptyTicks() {
    //     let localEmptyTicks = await qfetch(
    //         `https://rpc.qubic.org/v2/epochs/${ticksData.tickInfo.epoch}/empty-ticks?pageSize=100000`
    //     )
    //         .then((data) => data.json())
    //         .then((data) => data.emptyTicks);

    //     if (Array.isArray(localEmptyTicks)) {
    //         emptyTicks = localEmptyTicks;
    //     } else {
    //         throw new Error("failed to fetch empty ticks");
    //     }
    // }

    export async function init() {
        try {
            if (!isUsingRpcApi) return;
            await Explorer.syncTicksData();
        } catch (error: any) {
            if (initFailedTimes++ > 10) {
                return;
            }
            LOG(
                "error",
                "Explorer.init: failed to connect to qubic rpc server"
            );
            await wait(FIVE_SECONDS);
            return await init();
        }
    }

    export async function syncTicksData() {
        let localTicksData: TickInfo = await Explorer.getTickInfo();

        if (!isNaN(localTicksData?.tickInfo?.epoch)) {
            ticksData = localTicksData;
        } else {
            throw new Error("failed to fetch ticks data");
        }

        let localTicksData2 = await Explorer.getGeneralTickData(
            ticksData.tickInfo.epoch
        );

        if (
            !Array.isArray(localTicksData2?.ticks) ||
            !((localTicksData2?.ticks as TickData[]).length > 0)
        ) {
            throw new Error("failed to fetch ticks data");
        }

        ticksData.tickInfo.tick = localTicksData2.ticks[0].tickNumber;
    }

    export async function getTransactionDataInTick(tick: number) {
        while (true) {
            try {
                let res = await qfetch(
                    `https://rpc.qubic.org/v1/ticks/${tick}/approved-transactions`
                );

                if (res.status === 200) {
                    let transactions = (await res.json())
                        .approvedTransactions as Transaction[];
                    return transactions;
                } else if (res.status === 400) {
                    //handle case where tick is skipped
                    let data: {
                        code: number;
                    } = await res.json();
                    if (data.code === 11) {
                        return [];
                    } else {
                        await wait(FIVE_SECONDS);
                        continue;
                    }
                } else {
                    await wait(FIVE_SECONDS);
                    continue;
                }
            } catch (e: any) {
                await wait(FIVE_SECONDS);
                continue;
            }
        }
    }

    export async function getSolutionsDataInTick(tick: number) {
        let solutionsData: Solution[] = [];
        while (true) {
            try {
                let transactions = await getTransactionDataInTick(tick);
                for (let transaction of transactions) {
                    if (!ComputorIdManager.getComputorId(transaction.sourceId))
                        continue;

                    let antData =
                        getAntSolutionDataFromTransaction(transaction);

                    if (antData)
                        solutionsData.push({
                            // The seed is not carried on chain any more; it is the epoch's spectrum
                            // digest, identical for every solution in the epoch.
                            seed: "",
                            nonce: antData.nonce,
                            computorId: transaction.sourceId,
                            md5Hash: await md5(
                                antSolutionKey(
                                    transaction.sourceId,
                                    antData.parentTick,
                                    antData.parentSolutionIndexInTick,
                                    antData.nonce
                                )
                            ),
                            submittedAt: 0,
                            from: "network",
                            anchorTick: antData.anchorTick,
                            anchorDigest: "",
                            parentTick: antData.parentTick,
                            parentSolutionIndexInTick:
                                antData.parentSolutionIndexInTick,
                            parentScore: 0xffffffff,
                        });
                }

                return solutionsData;
            } catch (e: any) {
                await wait(ONE_SECOND);
                continue;
            }
        }
    }

    export async function getTickInfo(): Promise<TickInfo> {
        return await qfetch(`https://rpc.qubic.org/v1/tick-info`).then((data) =>
            data.json()
        );
    }

    export async function getGeneralTickData(epoch: number) {
        return (await qfetch(
            `https://rpc.qubic.org/v2/epochs/${epoch}/ticks?desc=true&pageSize=1&page=1`
        ).then((data) => data.json())) as {
            ticks: TickData[];
        };
    }

    // Every ant solution a computor publishes carries a refundable SOLUTION_SECURITY_DEPOSIT that the
    // COMPUTOR funds from its own balance. An identity below that cannot publish at all, so its
    // workers mine for nothing - which is why the balance is worth surfacing next to the id.
    export async function getBalanceOfAId(computorId: string): Promise<number> {
        const response = await qfetch(
            `https://rpc.qubic.org/v1/balances/${computorId}`
        );
        const json = await response.json();
        const balance = Number(json?.balance?.balance);
        return Number.isFinite(balance) ? balance : 0;
    }

    // Lifetime cumulative incoming total -- unlike the plain balance above, this is NOT affected by
    // our own outgoing payout transactions, which makes it the right number to diff across an epoch
    // boundary to find "how much did the network actually credit us this epoch" (see
    // ComputorIdManager's epoch-settlement, computor-id-manger.ts). A plain balance delta would
    // under-count whatever we paid out to miners in between the two readings.
    export async function getIncomingAmountOfAId(
        computorId: string
    ): Promise<number> {
        const response = await qfetch(
            `https://rpc.qubic.org/v1/balances/${computorId}`
        );
        const json = await response.json();
        const incoming = Number(json?.balance?.incomingAmount);
        return Number.isFinite(incoming) ? incoming : 0;
    }

    export async function getTransactionsOfAId(
        computorId: string,
        startTick: number,
        endTick: number
    ) {
        return await qfetch(
            `https://rpc.qubic.org/v2/identities/${computorId}/transfers?startTick=${startTick}&endTick=${endTick}`
        );
    }
}

export default Explorer;
