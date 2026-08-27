# Backend

> For linux you should run these commands first:
> `sudo apt-get update` > `sudo apt-get install build-essential`
> 
> How to host your own RELIABLE_NODES_API [https://github.com/qubic/go-qubic-nodes](https://github.com/qubic/go-qubic-nodes)

##### Requirement

-   Nodejs
-   Linux : GCC or Clang | Windows: MSVC Compiler
-   Python >= 3.12
-   AVX2 or AVX512

##### Run

-   npm install
-   npm run configure
-   npm run build
-   npm start

##### Environment Variable

Create `.env` file on project's root folder and edit following variables

Example for `main` mode

```
# database (optional)
MONGODB = "mongodb://localhost:27017/" # payment system won't work if database is not used
# true or false | if you dont use rpc, all solutions will be considered as not written
USE_RPC_API = "true"
# if you dont use reliable nodes api, the system will use ips in NODE_IPS
RELIABLE_NODES_API = "https://your-api-here/status" # public api is: http://server.qatum.org:8080/status

# admin credentials (go to /login)
ADMIN_USERNAME = "admin"
ADMIN_PASSWORD = "admin"

MODE = "main" # main | verify
# main: your server will be a pool that miners can connect and mining
# verify: your server will help the main server speed up verification process, miners can't connect to this server and mining

MAX_VERIFICATION_THREADS = 1 # remove this line to use max threads
HTTP_PORT = 3000
QATUM_PORT = 3001
CLUSTER_PORT = 3002
NODE_IPS = "0.0.0.0,127.0.0.1" # qubic nodes ip, should add 4 ips with highest ticks in https://app.qubic.li/network/live
SECRET_SEED = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" # qubic secret seed used to submit solution (must has at least 1 billion qubic) and pay reward for miners

# Optional. Signs the identity-tree reads that let the pool extend its own accepted solutions
# instead of restarting from the root every time. Without it the pool still mines, at depth 1 only.
# It must be the operator key configured on the nodes in NODE_IPS.
OPERATOR_SEED = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

# BPP9000 scores are error counts: lower is better, and a solution passes when score <= threshold.
# So a HIGHER difficulty number is an EASIER target.
# POOL equal to NET --> Solo Mode
# POOL greater than NET --> Share Mode
# NET is no longer yours to set: the pool reads the epoch threshold from the node and follows it.
# This value only covers the window before the first successful epoch-context read.
INITIAL_POOL_DIFFICULTY = 4200
INITIAL_NET_DIFFICULTY = 4000
```
Example for `verify` mode

```
MODE = "verify" # main | verify
# main: your server will be a pool that miners can connect and mining
# verify: your server will help the main server speed up verification process, miners can't connect to this server and mining

MAX_VERIFICATION_THREADS = 1 # remove this line to use max threads

# BPP9000 scores are error counts: lower is better, and a solution passes when score <= threshold.
# So a HIGHER difficulty number is an EASIER target.
# POOL equal to NET --> Solo Mode
# POOL greater than NET --> Share Mode
# NET is no longer yours to set: the pool reads the epoch threshold from the node and follows it.
# This value only covers the window before the first successful epoch-context read.
INITIAL_POOL_DIFFICULTY = 4200
INITIAL_NET_DIFFICULTY = 4000

# only set when MODE = "verify"
CLUSTER_MAIN_SERVER = "host:port" # qatum main server which this verification server will help
```

##### Ant colony requirements

Mining is ant colony on bpp9000, which adds three things a pool operator has to get right. The pool
refuses to hand out work rather than mine into a void if any of them is wrong, and `GET /status`
(`canMineAnt`, `antTaskMismatch`, `currentAnchor`) says which.

1. **The task file.** `data/bpp9000.task` must be the epoch's canonical task. The pool checks its
   topology/data hashes against the ones the node reports and halts on a mismatch — the node scores
   with *its* task, so a wrong one makes every claimed score wrong and forfeits a deposit each time.

2. **Fund every mining computor with at least 1,000,000 QU.** A solution reaches the chain as a
   transaction the *computor* publishes, staking a refundable `SOLUTION_SECURITY_DEPOSIT` of
   1,000,000 QU. It comes back when the node's recompute matches the claimed score. An identity that
   cannot cover it publishes nothing, so its workers mine for free — the id manager flags this.

3. **Submit to a node that holds the computor's seed.** The pool only hands the solution to the
   computor (an off-chain broadcast); that computor's own node is what publishes the transaction.
   `SECRET_SEED`'s identity signs the broadcast and needs enough QU to clear the node's message
   dissemination threshold, but it never funds a deposit.

Before starting the pool, check a node answers the ant queries and scores the task you hold:

```
node ts-build/test/probe-node.js          # uses NODE_IPS
node ts-build/test/probe-node.js 1.2.3.4  # or a specific node
```

It prints the epoch threshold and freshness window, whether the node's canonical task hashes match
`data/bpp9000.task`, and whether an anchor can be resolved — the three things that have to hold
before a solution is worth mining.

##### Tree mining vs root mining

Ant colony rewards depth: an accepted solution can be extended, and the child inherits its parent's
evolved network, so each level starts from a better place than the last. The epoch ranks each
identity by its single best score, so a pool that only ever mines depth-1 children is re-rolling from
scratch while others descend.

`OPERATOR_SEED` must be the seed whose identity the node was built with as its `OPERATOR`
(`private_settings.h`). It is per node build, not per network: a node that does not have your key
answers the tree query with nothing at all, and the pool falls back to root mining. The node logs
`[ant-colony] query signature rejected` when that happens.

Extending requires reading your own identity tree, which is operator-signed - hence `OPERATOR_SEED`.
Everything about it is optional and falls back to root mining: no operator seed, a node that will not
answer, a solution that never appears on chain, or a stored network that disagrees with ours all end
with the pool mining depth-1 children instead of stopping.

Nodes keep only a bounded pool of stored networks, so the cross-check that compares our copy of an
accepted solution against the node's often has nothing to compare against - the node answers
`NOT_FOUND`. That is normal and costs only the confirmation: the networks are ones the pool computed
itself, so it keeps extending them, and `/status` reports how many are unverified. `GET /status` reports `antTree.enabled`
and, per computor, how many nodes are resolved and how deep they go.

Miners must speak Qatum protocol v2 or v3 (see `how-to-interact-with-qatum.md`). A v3 client can
inherit a parent network and mine deeper; a v2 client is still served but only ever gets root jobs,
because a worker that ignored the parent would produce a score the pool recomputes differently.
v1 clients are refused: the network drops the solutions they can build.

# Frontend

#### Change API

Change Qatum API by set enviroment variable `VITE_API_SERVER`

#### Build

Run `npm run build`, out dir is `./dist`

#### Admin Portal

Go to `https://host/login` and use admin credentials to login
