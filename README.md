# Qatum &middot; [![GitHub license](https://img.shields.io/badge/license-MIT-blue.svg)]()

Qatum is the stratum-like mining protocol for qubic.

> The backend implementation for the Qatum protocol are included in this repository.

> The client implementation can be found here https://github.com/hackerby888/Qiner.

## Documentation

The documentation is divided into several sections:

-   [How to interact with Qatum protocol](./docs/how-to-interact-with-qatum.md)
-   [How to host your own Qatum server](./docs/how-to-host-your-own-qatum-server.md)

## Qatum Flow

![alt text](https://imgur.com/bT8K9Es.png)

## Mining model

Qatum mines **ant colony on bpp9000** (Core v1.302.0). A solution is not a standalone search: it is a
**child** of an existing network. You inherit a parent, mutate it under your nonce, and score the
result. The score is an error count in `[0, 8088]` — **lower is better**.

A child is accepted only if it clears the epoch threshold **and** scores **strictly** below its
parent. Each accepted child becomes a tree node that can itself be extended, so the colony converges:
depth is where the score actually improves. The parent is either the mining identity's **virtual
root**, which the worker derives locally, or a tree node the pool names and whose network it sends as
`parentAnnHex`.

The threshold, freshness window and task hashes are read from the node once per epoch and are not
configurable — the node rejects anything above its own threshold. Pool operators still set the
**pool** difficulty through `/difficulty` (share mode); the **net** difficulty follows the node.

A canonical 32-byte nonce is:

| Byte | Meaning | Range |
|---|---|---|
| `nonce[0]` | algorithm selector | `01` (bpp9000) |
| `nonce[1]` | `L`, LUT entries rewritten per mutation step | `01`–`0a` (1–10) |
| `nonce[2]` | `K`, explore-phase length | `00`–`64` (0–100) |
| `nonce[3..31]` | search-path seed | any |

A non-canonical nonce produces no score at all and is rejected. Note that `nonce[2]` is **not** a
reserved byte — it is a real search parameter, and pinning it to `00` gives up the anti-attractor
explore phase.

Publishing a solution costs the **computor** a refundable 1,000,000 QU deposit, returned when the
node's recompute matches the claimed score. Workers post nothing on chain and risk nothing.

The authoritative protocol description is core's
[`doc/ant_colony_mining.md`](https://github.com/qubic/core/blob/main/doc/ant_colony_mining.md).

## Protocol versions

| Version | Behaviour |
|---|---|
| **3** | Can inherit a parent network (`parentAnnHex`) and mine deeper in the tree |
| **2** | Served, but only ever receives root jobs |
| **1** | Refused — core drops the standalone solutions it can build |

A v2 client is never handed a parent, because a worker that ignored `parentAnnHex` would mine from
the root and report a score the pool recomputes differently. Announce `protocolVersion: 3` only if
you actually implement the parent path.

## Qatum Events Id

```ts
{
        SUBSCRIBE: 1,
        NEW_COMPUTOR_ID: 2,
        NEW_SEED: 3,
        SUBMIT: 4,
        REPORT_HASHRATE: 5,
        NEW_DIFFICULTY: 6,
        NEW_JOB: 7
};
```

## Client Packet

```ts
SubscribePacket {
        id: number;
        wallet: string;
        worker: string;
        protocolVersion: number; // 3 = can inherit a parent, 2 = root jobs only
    }

SubmitPacket {
        id: number;
        nonce: string;
        seed: string;
        computorId: string;
        jobId: string;        // the job this nonce was mined against
        claimedScore: number; // the score you computed; the pool re-scores and drops mismatches
    }

ReportHashratePacket {
        id: number;
        computorId: string;
        hashrate: number;
    }
```

## Server Packet

```ts
SubscribePacket {
        id: number;
        result: boolean;
        error: string | null;
        protocolVersion: number;
        // The task the pool's node scores against. Check these against your own task file and stop
        // on a mismatch: your score could never match, and each submission costs a deposit.
        topologyHash: string;
        dataHash: string;
    }

NewComputorIdPacket {
        id: number;
        computorId: string;
    }

NewSeedPacket {
        id: number;
        seed: string; // the epoch spectrum digest; seeds the random2 pool
        isEmpty: boolean;
    }

NewJobPacket {
        id: number;
        jobId: string;
        computorId: string; // whose tree the child joins, and who funds the deposit
        seed: string;
        anchorTick: number;   // ABSOLUTE tick the walk is bound to
        anchorDigest: string; // 32 bytes hex
        threshold: number;    // submit bound (the pool difficulty)
        parentTick: number;                  // (0, 4294967295) = the identity's virtual root
        parentSolutionIndexInTick: number;
        parentScore: number;  // a hit must score STRICTLY below this
        parentAnnHex: string | null; // the parent's network, 1728 bytes as hex; null for the root
        depth: number;
    }

SubmitPacket {
        id: number;
        result: boolean;
        error: string | null;
    }

NewDifficultyPacket {
        id: number;
        difficulty: number;
    }
```

`parentAnnHex` arrives in the node's **canonical** layout — LUT rows dense by updated-neuron
position, not by absolute neuron index. If your scorer indexes rows by neuron number you must convert
first; using the bytes directly scores a different network with no error, and every solution built on
it is rejected. See
[How to interact with Qatum protocol](./docs/how-to-interact-with-qatum.md) for the full wire
contract.

## Technical Support

- Discord: [Feiyu .IV](https://discordapp.com/users/1222420225258164296)
- Telegram: [Nevermine](https://t.me/nevermineio)(@nevermineio)
