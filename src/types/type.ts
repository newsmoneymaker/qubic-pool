import net from "net";

export type QatumSocket = net.Socket & {
    isConnected: boolean;
    randomUUID: string;
    computorId: string;
    wallet: string;
    worker: string;
    // Whether this client can inherit a parent network (protocol v3). A v2 client only knows how to
    // mine from the root, so it is given root jobs rather than work it would score wrongly.
    supportsTreeJobs: boolean;
};

export interface ClusterData {
    randomUUID: string;
    ip: string;
    cpu: string;
    threads: number;
    solutionsVerified: number;
    isConnected: boolean;
    useThreads: number;
}

export type ClusterSocket = net.Socket & ClusterData;

export interface Transaction {
    sourceId: string;
    destId: string;
    amount: string;
    tickNumber: number;
    inputType: number;
    inputSize: number;
    inputHex: string; // Solution input: 32-byte seed + 32-byte nonce, optionally followed by the 4-byte score and 4 reserved bytes.
    signatureHex: string;
    txId: string;
}

// One accepted solution as read back from chain. Ant transactions carry no mining seed - the seed is
// the epoch's spectrum digest - so a solution is identified by the parent it extends plus its nonce,
// exactly like the node's replay key.
export interface SolutionData {
    nonce: string;
    parentTick: number;
    parentSolutionIndexInTick: number;
}

export interface Solution {
    seed: string;
    nonce: string;
    computorId: string;
    md5Hash: string;
    submittedAt: number;
    from: string; //wallet
    // Ant colony: scoring is bound to the anchor tick's digest and to the parent this child extends,
    // so both travel with the solution through every verify queue (local and cluster).
    anchorTick: number;
    anchorDigest: string;
    parentTick: number;
    parentSolutionIndexInTick: number;
    // The score the child must strictly beat. 0xFFFFFFFF for the virtual root, which every depth-1
    // child beats trivially - the threshold is then the only score gate.
    parentScore: number;
}

export type SolutionPendingToProcess = Solution & {
    workerUUID: string;
};

export interface SolutionResult {
    md5Hash: string;
    resultScore: number;
    algo: number;
}

export type SolutionNetState = Solution & {
    algo: number;
    resultScore: number;
    isSolution: boolean;
    isWritten: boolean;
    isShare: boolean;
};

export interface QWorker {
    name: string;
    isActive: boolean;
    hashrate: number;
    solutions: string[];
    lastActive: number;
    startTimestamp: number;
}

export interface QWorkerApi {
    name: string;
    isActive: boolean;
    hashrate: number;
    solutions: number;
    solutionsVerified: number;
    solutionsWritten: number;
    solutionsShare: number;
    lastActive: number;
    startTimestamp: number;
}

export interface PaymentQutilData {
    id: string;
    amount: number;
}

export interface PaymentDbData {
    solutionsShare: number;
    solutionsVerified: number;
    solutionsWritten: number;
    epoch: number;
    insertedAt: number;
    wallet: string;
    isPaid: boolean;
    txId: string | null;
}

export type PaymentDbDataWithReward = PaymentDbData & {
    reward: number;
};

export interface EpochDbData {
    epoch: number;
    solutionValue: number;
    shareValue: number;
}

export interface ComputorIdData {
    workers: {
        //socketUUID: hashrate
        [key: string]: number | undefined;
    };
    totalHashrate: number;
    score: number;
    bcscore: number;
    mining: boolean;
    followingAvgScore: boolean;
    targetScore: number | undefined;
    ip: string;
    lastUpdateScoreTime: number;
    // QU held by this identity. Every ant solution it publishes stakes a refundable
    // ANT_SOLUTION_SECURITY_DEPOSIT from this balance, so an identity below that cannot publish and
    // its workers mine for nothing.
    balance: number;
    lastBalanceCheckTime: number;
    // we use map for faster access
    submittedSolutions: {
        //md5Hash: {isWrittenToBC, submittedTime}
        [key: string]: {
            isWrittenToBC: boolean;
            submittedTime: number;
        };
    };
    solutionsFetched: SolutionData[];
}

export interface ComputorIdDataApi {
    id: string;
    workers: number;
    totalHashrate: number;
    score: number;
    bcscore: number;
    mining: boolean;
    followingAvgScore: boolean;
    targetScore: number | undefined;
    ip: string;
    lastUpdateScoreTime: number;
    balance: number;
    // True when the identity cannot cover the deposit its next published solution needs.
    canFundDeposit: boolean;
    // we use map for faster access
    submittedSolutions: {
        isWrittenToBC: number;
        total: number;
    };
    solutionsFetched: number;
}

export interface ComputorIdDataMap {
    //ID
    [key: string]: ComputorIdData;
}

export interface ComputorEditableFields {
    mining?: boolean;
    followingAvgScore?: boolean;
    ip?: string;
}

export interface MiningConfig {
    diffHashRateToBalance: number; // hashrate difference between highest - lowest to balance
    diffSolutionToBalance: number; // error difference between worst and best identity before balancing
    avgOverRate: number; // target divisor when an identity has a worse error score than average
}

export interface TickInfo {
    tickInfo: {
        tick: number;
        duration: number;
        epoch: number;
        initialTick: number;
    };
}

export interface TickData {
    tickNumber: number;
    isEmpty: boolean;
}

export interface NodesApiGetData {
    nodeIps: string[];
    nodeIpsInactive: string[];
}

export interface NodesApiPostData {
    nodeIps: {
        add: string[];
        delete: string[];
    };
    nodeIpsInactive: {
        add: string[];
        delete: string[];
    };
}

export interface DifficultyConfig {
    pool: number;
    // Derived from the live epoch context, not configurable: the node rejects anything above it.
    net: number;
}

// Per-epoch ant parameters, read from RESPOND_ANT_EPOCH_CONTEXT. The doc is explicit that these
// change between epochs and must never be hardcoded.
export interface AntEpochContext {
    spectrumDigest: string;
    topologyHash: string;
    dataHash: string;
    threshold: number;
    freshnessWindow: number;
    solutionCount: number;
    freeAnnSlotsCount: number;
    maxChildrenPerParent: number;
    epoch: number;
}

// The tick a child's mutation walk is bound to. Only non-empty ticks carry an anchor.
export interface AntAnchor {
    tick: number;
    digest: string;
}

// One node of a computor's tree, as the node reports it. There is deliberately no nonce or pubkey
// here: the listing identifies a node by where it sits, not by what produced it.
export interface AntIdentityTreeNode {
    selfTick: number;
    selfSolutionIndexInTick: number;
    parentTick: number;
    parentSolutionIndexInTick: number;
    score: number;
    childCount: number;
    anchorTick: number;
    depth: number;
}

// One of our own accepted solutions, plus the network it evolved - which is what a child of it
// inherits, and the reason we do not have to fetch ANNs back to keep mining deeper.
export interface AntOwnNode extends AntIdentityTreeNode {
    annHex: string;
    // Whether the node's stored ANN has been compared against ours, and whether it disagreed.
    lutChecked: boolean;
    lutMismatch: boolean;
    // The node answered but keeps no stored network for this ref, so there was nothing to compare.
    // We still extend it - the network is one we computed ourselves - just without confirmation.
    lutUnverified: boolean;
}

// What the next job should extend. parentAnnHex is null for the virtual root, which every worker
// derives locally.
export interface AntParentChoice {
    parentTick: number;
    parentSolutionIndexInTick: number;
    parentScore: number;
    parentAnnHex: string | null;
    depth: number;
}

// One unit of work handed to a worker. Phase 1 always points at the virtual root, so no parent ANN
// needs to cross the wire; phase 2 adds parentAnnHex here.
export interface AntJob {
    jobId: string;
    computorId: string;
    seed: string;
    anchorTick: number;
    anchorDigest: string;
    threshold: number;
    parentTick: number;
    parentSolutionIndexInTick: number;
    parentScore: number;
    // The parent's network, 1728 bytes as hex. Null for the root, which the worker derives itself.
    parentAnnHex: string | null;
    depth: number;
    createdAt: number;
}

export interface TotalSolutionsStats {
    totalSolutionsShare: number;
    totalSolutionsWritten: number;
    totalSolutionVerified: number;
}

export interface SystemStatusApi {
    lastSuccessSyncSeed: number;
    lastFetchScoreTime: number;
    lastHighestTickFromCurrentNodes: number;
    lastHighestTickFromExplorer: number;
    antContext: AntEpochContext | null;
    antTaskMismatch: boolean;
    currentAnchor: AntAnchor | null;
    canMineAnt: boolean;
    // Tree-walking state. `enabled` false means no operator key, so the pool mines depth-1 children
    // from the root only - which is a working mode, not a fault.
    antTree: {
        enabled: boolean;
        pending: number;
        operatorNodes: { accepting: string[]; refusing: string[] };
        computors: Record<
            string,
            {
                nodes: number;
                bestScore: number | null;
                maxDepth: number;
                mismatched: number;
                unverified: number;
            }
        >;
    };
}

export type PaymentDbState = "all" | "unpaid" | "paid";
