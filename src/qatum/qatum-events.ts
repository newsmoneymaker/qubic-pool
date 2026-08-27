import QatumInterface from "./qatum-interface";
import { AntJob } from "../types/type";

namespace QatumEvents {
    export const DELIMITER = "\n";

    // v3 clients can inherit a parent network and mine deeper in the tree. v2 clients only know how
    // to mine from the root; they are still served, just never given a job with a parent, because a
    // worker that ignored parentAnnHex would produce a score the pool recomputes differently.
    // v1 is refused outright: the network drops the solutions it can build.
    export const PROTOCOL_VERSION = 3;
    export const PROTOCOL_VERSION_ROOT_ONLY = 2;

    export const eventsId = {
        SUBSCRIBE: 1,
        NEW_COMPUTOR_ID: 2,
        NEW_SEED: 3,
        SUBMIT: 4,
        REPORT_HASHRATE: 5,
        NEW_DIFFICULTY: 6,
        NEW_JOB: 7,
    };

    export function getAcceptedSubscribePacket(
        result: boolean,
        error: string | null,
        taskHashes?: { topologyHash: string; dataHash: string }
    ): string {
        let packet: QatumInterface.Server.SubscribePacket = {
            id: eventsId.SUBSCRIBE,
            result,
            error,
            protocolVersion: PROTOCOL_VERSION,
            ...taskHashes,
        };
        return JSON.stringify(packet) + DELIMITER;
    }

    // The job is shared across workers except for the computor it is addressed to, which decides
    // whose tree the child joins and whose deposit funds it.
    export function getNewJobPacket(job: AntJob, computorId: string): string {
        let packet: QatumInterface.Server.NewJobPacket = {
            id: eventsId.NEW_JOB,
            jobId: job.jobId,
            computorId,
            seed: job.seed,
            anchorTick: job.anchorTick,
            anchorDigest: job.anchorDigest,
            threshold: job.threshold,
            parentTick: job.parentTick,
            parentSolutionIndexInTick: job.parentSolutionIndexInTick,
            parentScore: job.parentScore,
            parentAnnHex: job.parentAnnHex,
            depth: job.depth,
        };
        return JSON.stringify(packet) + DELIMITER;
    }

    export function getNewComputorIdPacket(computorId: string): string {
        let packet: QatumInterface.Server.NewComputorIdPacket = {
            id: eventsId.NEW_COMPUTOR_ID,
            computorId,
        };
        return JSON.stringify(packet) + DELIMITER;
    }

    export function getNewSeedPacket(seed: string): string {
        let packet: QatumInterface.Server.NewSeedPacket = {
            id: eventsId.NEW_SEED,
            seed,
            isEmpty: parseInt(seed) === 0,
        };
        return JSON.stringify(packet) + DELIMITER;
    }

    export function getSubmitResultPacket(
        result: boolean,
        error?: string
    ): string {
        let packet: QatumInterface.Server.SubmitPacket = {
            id: eventsId.SUBMIT,
            result,
            error: error || null,
        };
        return JSON.stringify(packet) + DELIMITER;
    }

    export function getNewDifficultyPacket(difficulty: number): string {
        let packet: QatumInterface.Server.NewDifficultyPacket = {
            id: eventsId.NEW_DIFFICULTY,
            difficulty,
        };
        return JSON.stringify(packet) + DELIMITER;
    }
}

export default QatumEvents;
