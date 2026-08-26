import { randomUUID } from "crypto";
import LOG from "../utils/logger";
import NodeManager from "./node-manager";
import QatumEvents from "../qatum/qatum-events";
import { SocketManager } from "./socket-manager";
import { AntJob, QatumSocket } from "../types/type";
import {
    ANT_ROOT_INDEX_IN_TICK,
    ANT_ROOT_PARENT_SCORE,
    ANT_ROOT_TICK,
} from "../utils/bpp9000";

// Jobs rotate with the anchor (every few hundred ticks) but an anchor stays valid for the node's
// freshnessWindow (15000 ticks). Rejecting a submit just because its job is no longer current would
// throw away every walk in flight at rotation time and read as share loss, so recent jobs stay
// acceptable until their anchor actually ages out.
const JOB_HISTORY = 8;

namespace AntJobManager {
    // Newest first.
    let jobs: AntJob[] = [];

    export function getCurrentJob(): AntJob | null {
        return jobs[0] || null;
    }

    export function getJob(jobId: string): AntJob | null {
        return jobs.find((job) => job.jobId === jobId) || null;
    }

    // A job is still workable while its anchor sits inside the node's freshness window. Keep a margin
    // so a solution submitted right at the edge still publishes in time.
    export function isJobAcceptable(job: AntJob, tip: number): boolean {
        const window = NodeManager.antContext?.freshnessWindow;
        if (!window) return false;
        return tip >= job.anchorTick && tip - job.anchorTick < window / 2;
    }

    // Rebuilds the current job whenever the inputs behind it move: the anchor rotates, the epoch
    // threshold changes, or the seed rolls over. Broadcasts only when something actually changed, so
    // this is safe to call on every sync tick.
    export function refresh(): boolean {
        if (!NodeManager.canMineAnt()) {
            if (jobs.length) {
                LOG("node", "ant job cleared: pool cannot mine right now");
                jobs = [];
            }
            return false;
        }

        const anchor = NodeManager.currentAnchor!;
        // An all-zero seed is the node's "idle" marker and would build a pool of zeros, so it is
        // not a seed we can mine against.
        const seed = NodeManager.getMiningSeed();
        if (!seed || /^0+$/.test(seed)) return false;

        // Workers mine to the POOL threshold, not the net one. In share mode pool > net (a higher
        // error count is an easier target), and a worker held to the net threshold would never earn
        // a share. The pool re-checks each hit against the net threshold before broadcasting it.
        const threshold = NodeManager.difficulty.pool;

        const current = getCurrentJob();
        if (
            current &&
            current.anchorTick === anchor.tick &&
            current.threshold === threshold &&
            current.seed === seed
        ) {
            return false;
        }

        // computorId is per-worker (each socket mines for the id it was assigned), so it is filled in
        // when the job is serialised rather than baked into the shared job.
        const job: AntJob = {
            jobId: randomUUID(),
            computorId: "",
            seed,
            anchorTick: anchor.tick,
            anchorDigest: anchor.digest,
            threshold,
            // Phase 1 mines depth-1 children only: every job extends the identity's virtual root, so
            // no parent ANN has to cross the wire. Phase 2 fills these from the identity tree.
            parentTick: ANT_ROOT_TICK,
            parentSolutionIndexInTick: ANT_ROOT_INDEX_IN_TICK,
            parentScore: ANT_ROOT_PARENT_SCORE,
            createdAt: Date.now(),
        };

        jobs = [job, ...jobs].slice(0, JOB_HISTORY);
        LOG(
            "node",
            `new ant job ${job.jobId} anchor=${job.anchorTick} threshold=${job.threshold}`
        );
        broadcast();
        return true;
    }

    // The job names the computor whose tree the child joins, so a worker moved to a different
    // identity needs a fresh job, not just a NEW_COMPUTOR_ID packet - otherwise it keeps mining for
    // the identity it was moved off until the next anchor rotation.
    export function sendJobTo(socket: QatumSocket, computorId: string) {
        const job = getCurrentJob();
        if (!job || !socket) return;
        socket.write(QatumEvents.getNewJobPacket(job, computorId));
    }

    // Each socket gets the job addressed to the computor it was assigned.
    export function broadcast() {
        const job = getCurrentJob();
        if (!job) return;

        SocketManager.getSockets().forEach((socket) => {
            if (!socket.isConnected || !socket.computorId) return;
            socket.write(QatumEvents.getNewJobPacket(job, socket.computorId));
        });
    }

    export function clear() {
        jobs = [];
    }

    export function toJson() {
        return jobs;
    }
}

export default AntJobManager;
