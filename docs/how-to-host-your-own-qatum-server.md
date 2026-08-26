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

# BPP9000 scores are errors, so lower is better and score <= threshold passes.
# Scores are error counts, so a HIGHER number is an easier target.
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

# BPP9000 scores are errors, so lower is better and score <= threshold passes.
# Scores are error counts, so a HIGHER number is an easier target.
# POOL equal to NET --> Solo Mode
# POOL greater than NET --> Share Mode
# NET is no longer yours to set: the pool reads the epoch threshold from the node and follows it.
# This value only covers the window before the first successful epoch-context read.
INITIAL_POOL_DIFFICULTY = 4200
INITIAL_NET_DIFFICULTY = 4000

# only set when MODE = "verify"
CLUSTER_MAIN_SERVER = "host:port" # qatum main server which this verification server will help
```

# Frontend

#### Change API

Change Qatum API by set enviroment variable `VITE_API_SERVER`

#### Build

Run `npm run build`, out dir is `./dist`

#### Admin Portal

Go to `https://host/login` and use admin credentials to login
