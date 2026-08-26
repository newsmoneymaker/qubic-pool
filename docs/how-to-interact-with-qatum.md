> Qatum use `\n` as the delimiter for packets

> **Protocol v2 (ant colony).** Qubic's core no longer accepts standalone bpp9000 solutions - a node
> drops them without scoring - so a v1 client cannot produce an accepted solution at all. v2 clients
> must announce `protocolVersion: 2` on subscribe; anything else is refused.
>
> What changed: a solution is now a **child** of a parent network, not a standalone walk. The pool
> tells you which parent to extend and which tick to anchor on (`NewJobPacket`), and you return the
> score you computed (`SubmitPacket.claimedScore`). See core `doc/ant_colony_mining.md`.

### Step 1

Open TCP socket to Qatum server

> Public Qatum server is : server.qatum.org:7777

> Rate limit for public server is : 10 submit solution packets / 1 ip

### Step 2

Send a `SubscribePacket` packet

```ts
{
        id: 1,
        wallet: "your qubic wallet", // string : 60 uppercase characters qubic id
        worker: "your worker name", // string
        protocolVersion: 2, // integer : required, must be 2
}
```

Server will response with `SubscribePacket (Response)`

```ts
{
    id: 1;
    result: true; // true | false : if result is false, qatum communication ends here
    error: null; // string | null : error message if there is a error
    protocolVersion: 2;
    // The task the pool's node scores against. Check these against your own bpp9000 task file and
    // STOP if they differ: the node scores with its task, so your score can never match and every
    // submission forfeits the computor's deposit.
    topologyHash: "13e99d5b2fca56aa789cb959575f48392f1a44909a8eaf27f2de8f8d74b07a6b";
    dataHash: "979cdc2247d2ca4ed3d614bf27896384cb1c9c3d804af6ede6b59fc52c0e3dfa";
}
```

These packets will be sent by the server as well if it responds to the `SubscribePacket` with
`result: true`.

```ts
// NewDifficultyPacket
{
    id: 6;
    difficulty: 4200; // integer BPP9000 error threshold; a nonce passes when score <= difficulty
}
```

```ts
// NewComputorIdPacket
{
    id: 2;
    computorId: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; // string : the computor id that client need to work on
}
```

```ts
// NewSeedPacket
{
    id: 3;
    seed: "81fc8bb834fb7e50bedb54609b25258eeba39a6be69ebbbd8982121d7639b95b"; // string : hex format of seed (32 bytes)
    isEmpty: false; // true | false : if true then we are in idle phrase
}
```

The seed is the epoch's spectrum digest and seeds your `random2` pool. It is stable for the whole
epoch, so it changes only at an epoch boundary.

```ts
// NewJobPacket - the unit of ant work
{
    id: 7;
    jobId: "5f0f3f7a-...";  // string : echo this back on submit
    computorId: "AAAA...AAAA"; // string : whose tree the child joins, and who funds the deposit
    seed: "81fc8bb8...";       // string : same value as NewSeedPacket
    anchorTick: 73912345;      // integer : ABSOLUTE tick the walk is bound to
    anchorDigest: "54ba8fded70f55d660977d169d6a2ab6d7711b11f2b49596fbab1d5bf968a961"; // 32 bytes hex
    threshold: 4200;           // integer : SUBMIT bound - the pool difficulty, same value as
                               //           NewDifficultyPacket. In share mode this is looser than
                               //           the network threshold; the pool applies that one itself.
    parentTick: 0;                     // integer : (0, 4294967295) means the identity's virtual root
    parentSolutionIndexInTick: 4294967295;
    parentScore: 4294967295;   // integer : a hit must score STRICTLY below this
}
```

A new job is sent on subscribe and whenever the anchor rotates. Submissions against an older job are
still accepted while that job's anchor is inside the node's freshness window, so a rotation never
discards work already in flight.

### Step 3

Mining a job:

1. Build the `random2` pool from `seed`.
2. Derive the parent network. While `parentTick`/`parentSolutionIndexInTick` is
   `(0, 4294967295)` this is `deriveRootANN(computorId's public key, pool)` - computed locally, never
   fetched.
3. Pick a **canonical** nonce: `nonce[0] = 1`, `nonce[1] = L` in `[1, 10]`, `nonce[2] = K` in
   `[0, 100]`, `nonce[3..31]` free. A non-canonical nonce scores as invalid and is rejected.
4. `computeScoreFromParent(parentLUT, publicKey, nonce, anchorDigest)`.
5. Keep it when `score <= threshold` **and** `score < parentScore`. Lower is better - the score is an
   error count.

When the client found a nonce, they should submit to the pool immediately using `SubmitPacket`

```ts
{
    id: 4;
    nonce: "010a64....."; // 32 bytes: algo 01, L 01..0a, K 00..64, then the walk seed
    seed: "81fc8bb834fb7e50bedb54609b25258eeba39a6be69ebbbd8982121d7639b95b"; // string : hex format of seed (32 bytes)
    computorId: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; // string : computor id that the nonce belongs to
    jobId: "5f0f3f7a-..."; // string : the job this nonce was mined against
    claimedScore: 3901;    // integer : the score you computed; the pool re-scores and drops mismatches
}
```

### Step 4

The client should report their hashrate to the pool periodically, ideally is every 3 minues using `ReportHashratePacket`

```ts
{
    id: 5;
    computorId: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; // string, the computor id that the client is working on
    hashrate: 123; // number, current client hashrate
}
```
