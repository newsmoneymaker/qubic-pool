namespace QatumInterface {
    export namespace Client {
        export interface SubscribePacket {
            id: number;
            wallet: string;
            worker: string;
            // 3 = can inherit a parent network and mine deeper; 2 = root jobs only. Anything else
            // is refused: the network drops the solutions a v1 client can build.
            protocolVersion?: number;
        }

        export interface SubmitPacket {
            id: number;
            nonce: string;
            seed: string;
            computorId: string;
            // Names the job whose anchor and parent this walk was bound to.
            jobId: string;
            // The score the worker computed. The node drops a mismatch for free at the broadcast
            // stage, but checking here saves the round trip.
            claimedScore: number;
        }

        export interface ReportHashratePacket {
            id: number;
            computorId: string;
            hashrate: number;
        }
    }

    export namespace Server {
        export interface SubscribePacket {
            id: number;
            result: boolean;
            error: string | null;
            protocolVersion?: number;
            // The task the node scores against. Epoch-stable, so it is sent once per connection; a
            // miner holding a different task must stop rather than forfeit deposits on every solution.
            topologyHash?: string;
            dataHash?: string;
        }

        export interface NewComputorIdPacket {
            id: number;
            computorId: string;
        }

        export interface NewSeedPacket {
            id: number;
            seed: string;
            isEmpty: boolean;
        }

        export interface SubmitPacket {
            id: number;
            result: boolean;
            error: string | null;
        }

        export interface NewDifficultyPacket {
            id: number;
            difficulty: number;
        }

        // One unit of ant work. parentTick/parentSolutionIndexInTick is (0, 0xFFFFFFFF) for the
        // identity's virtual root, which the worker derives itself; anything else names a tree node
        // and carries that node's network in parentAnnHex.
        export interface NewJobPacket {
            id: number;
            jobId: string;
            computorId: string;
            seed: string;
            anchorTick: number;
            anchorDigest: string;
            threshold: number;
            parentTick: number;
            parentSolutionIndexInTick: number;
            parentScore: number;
            // The parent's network, 1728 bytes as hex. Null for the root, which the worker derives
            // itself, and always null for a v2 client.
            parentAnnHex: string | null;
            depth: number;
        }
    }
}
export default QatumInterface;
