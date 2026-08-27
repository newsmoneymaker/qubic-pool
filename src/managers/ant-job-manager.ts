import { randomUUID } from "crypto";
import LOG from "../utils/logger";
import NodeManager from "./node-manager";
import AntTreeManager from "./ant-tree-manager";
import QatumEvents from "../qatum/qatum-events";
import { SocketManager } from "./socket-manager";
import { AntJob, QatumSocket } from "../types/type";
import { ANT_ROOT_INDEX_IN_TICK, ANT_ROOT_TICK } from "../utils/bpp9000";

// Jobs rotate with the anchor (every few hundred ticks) but an anchor stays valid for the node's
// freshnessWindow (15000 ticks). Rejecting a submit just because its job is no longer current would
// throw away every walk in flight at rotation time and read as share loss, so recent jobs stay
// acceptable until their anchor actually ages out.
const JOB_HISTORY = 8;

namespace AntJobManager {
    // Per computor, newest first: each identity has its own tree, so each gets its own parent.
    let jobs: Map<string, AntJob[]> = new Map();

    export function getCurrentJob(computorId: string): AntJob | null {
        return jobs.get(computorId)?.[0] || null;
    }

    export function getJob(jobId: string): AntJob | null {
        for (const list of jobs.values()) {
            const found = list.find((job) => job.jobId === jobId);
            if (found) return found;
        }
        return null;
    }

    // A job is still workable while its anchor sits inside the node's freshness window. Keep a margin
    // so a solution submitted right at the edge still publishes in time.
    export function isJobAcceptable(job: AntJob, tip: number): boolean {
        const window = NodeManager.antContext?.freshnessWindow;
        if (!window) return false;
        return tip >= job.anchorTick && tip - job.anchorTick < window / 2;
    }

    // Builds the job for one computor if its inputs moved: the anchor rotated, the threshold or seed
    // changed, or the tree offered a better parent than the one currently being extended.
    function refreshOne(computorId: string): AntJob | null {
        const anchor = NodeManager.currentAnchor!;
        const seed = NodeManager.getMiningSeed();
        const threshold = NodeManager.difficulty.pool;
        const parent = AntTreeManager.selectParent(computorId);

        const current = getCurrentJob(computorId);
        if (
            current &&
            current.anchorTick === anchor.tick &&
            current.threshold === threshold &&
            current.seed === seed &&
            current.parentTick === parent.parentTick &&
            current.parentSolutionIndexInTick ===
                parent.parentSolutionIndexInTick
        ) {
            return null;
        }

        const job: AntJob = {
            jobId: randomUUID(),
            computorId,
            seed,
            anchorTick: anchor.tick,
            anchorDigest: anchor.digest,
            threshold,
            parentTick: parent.parentTick,
            parentSolutionIndexInTick: parent.parentSolutionIndexInTick,
            parentScore: parent.parentScore,
            parentAnnHex: parent.parentAnnHex,
            depth: parent.depth + 1,
            createdAt: Date.now(),
        };

        const list = [job, ...(jobs.get(computorId) || [])].slice(0, JOB_HISTORY);
        jobs.set(computorId, list);
        return job;
    }

    // Safe to call on every sync tick: it only rebuilds and broadcasts what actually changed.
    export function refresh(): boolean {
        if (!NodeManager.canMineAnt()) {
            if (jobs.size) {
                LOG("node", "ant jobs cleared: pool cannot mine right now");
                jobs.clear();
            }
            return false;
        }

        // An all-zero seed is the node's idle marker and would build a pool of zeros.
        const seed = NodeManager.getMiningSeed();
        if (!seed || /^0+$/.test(seed)) return false;

        // Only computors somebody is actually mining for need a job.
        const active = new Set(
            SocketManager.getSockets()
                .filter((socket) => socket.isConnected && socket.computorId)
                .map((socket) => socket.computorId)
        );

        let changed = false;
        for (const computorId of active) {
            const job = refreshOne(computorId);
            if (!job) continue;

            changed = true;
            LOG(
                "node",
                `new ant job ${job.jobId} for ${computorId.slice(0, 8)}… ` +
                    `depth ${job.depth} anchor ${job.anchorTick} threshold ${job.threshold} ` +
                    (job.parentAnnHex
                        ? `parent ${job.parentTick}:${job.parentSolutionIndexInTick} (score ${job.parentScore})`
                        : "parent root")
            );
            broadcastFor(computorId);
        }
        return changed;
    }

    function broadcastFor(computorId: string) {
        const job = getCurrentJob(computorId);
        if (!job) return;

        SocketManager.getSockets().forEach((socket) => {
            if (!socket.isConnected || socket.computorId !== computorId) return;
            sendJobTo(socket, computorId);
        });
    }

    // The job names the computor whose tree the child joins, so a worker moved to a different
    // identity needs a fresh job, not just a NEW_COMPUTOR_ID packet - otherwise it keeps mining for
    // the identity it was moved off until the next anchor rotation.
    export function sendJobTo(socket: QatumSocket, computorId: string) {
        if (!socket) return;

        let job = getCurrentJob(computorId);
        if (!job) {
            // First worker on this computor: build its job now rather than leave it idle.
            if (!NodeManager.canMineAnt()) return;
            job = refreshOne(computorId);
            if (!job) return;
        }

        // A worker that cannot inherit a parent network would mine from the root and produce a score
        // the pool recomputes differently, so it is given a root job instead of a wasted one.
        const canInherit = socket.supportsTreeJobs === true;
        if (job.parentAnnHex && !canInherit) {
            socket.write(
                QatumEvents.getNewJobPacket(rootJobView(job), computorId)
            );
            return;
        }
        socket.write(QatumEvents.getNewJobPacket(job, computorId));
    }

    // The same job with the parent stripped back to the virtual root. Its jobId is kept so the
    // submit path still recognises it; the pool re-scores against what the worker was actually told.
    function rootJobView(job: AntJob): AntJob {
        return {
            ...job,
            parentTick: ANT_ROOT_TICK,
            parentSolutionIndexInTick: ANT_ROOT_INDEX_IN_TICK,
            parentScore: 0xffffffff,
            parentAnnHex: null,
            depth: 1,
        };
    }

    // What a submission from this socket was actually mined against, which is not the stored job
    // when the worker cannot inherit parents.
    export function effectiveJobFor(socket: QatumSocket, job: AntJob): AntJob {
        if (job.parentAnnHex && socket.supportsTreeJobs !== true) {
            return rootJobView(job);
        }
        return job;
    }

    export function clear() {
        jobs.clear();
    }

    export function toJson() {
        return Object.fromEntries(jobs);
    }
}

export default AntJobManager;
