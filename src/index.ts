import "dotenv/config";

import HttpServer from "./http/http-server";
import { ComputorIdManager } from "./managers/computor-id-manger";
import NodeManager from "./managers/node-manager";
import fs from "fs";
import { DATA_PATH } from "./consts/path";
import Platform from "./platform/platform";
import { SolutionManager } from "./managers/solution-manager";
import QatumServer from "./qatum/qatum-server";
import VerificationClusterServer from "./verification-cluster/cluster-server";
import os from "os";
import LOG from "./utils/logger";
import WorkerManager from "./managers/worker-manager";
import QatumDb from "./database/db";
import PaymentManager from "./managers/payment-manager";
import commandLineArgs from "command-line-args";
import Explorer from "./utils/explorer";

const optionDefinitions = [{ name: "mode", alias: "m", type: String }];
const options = commandLineArgs(optionDefinitions);

function createDataPath() {
    if (!fs.existsSync(DATA_PATH)) {
        fs.mkdirSync(DATA_PATH);
    }
}

async function main() {
    createDataPath();
    let mode = options.mode || process.env.MODE;
    if (mode === "main") {
        if (process.env.MONGODB) {
            await QatumDb.connectDB();
        } else {
            LOG(
                "warning",
                "MONGODB is not defined, skipping database connection (the pool still working)"
            );
        }
        await Explorer.init();
        await Platform.loadData();
        await ComputorIdManager.init();
        WorkerManager.init();
        SolutionManager.init();
        PaymentManager.init();
        await NodeManager.init(
            process.env.NODE_IPS as string,
            process.env.SECRET_SEED as string
        );
        await QatumServer.createServer(
            Number(process.env.QATUM_PORT),
            process.env.QATUM_TLS_PORT ? Number(process.env.QATUM_TLS_PORT) : undefined
        );
        await HttpServer.createServer(Number(process.env.HTTP_PORT));
        await VerificationClusterServer.createServer(
            Number(process.env.CLUSTER_PORT)
        );
    } else if (mode === "verify") {
        if (!process.env.CLUSTER_MAIN_SERVER) {
            LOG("error", "CLUSTER_MAIN_SERVER is not defined");
            await Platform.exit(1);
        }
        NodeManager.initLogger();
        VerificationClusterServer.connectToServer(
            process.env.CLUSTER_MAIN_SERVER as string
        );
        SolutionManager.init();
        NodeManager.initVerifyThread(
            Number(process.env.MAX_VERIFICATION_THREADS) || os.cpus().length
        );
    } else {
        LOG("error", "mode is not defined");
        await Platform.exit(1);
    }
}

main();

process.on("SIGINT", async () => {
    await Platform.exit(0);
});

// `systemctl restart`/`stop` send SIGTERM, not SIGINT -- without this handler Node's default
// SIGTERM behavior is an immediate kill, so Platform.exit()'s saveData() never runs, and the next
// boot reloads whatever stale on-disk snapshot is left (seen 2026-11-26: a dead worker frozen
// isActive=true/hashrate=0 forever, surviving every later restart since no live socket exists to
// ever fire its "close" event and clear it).
process.on("SIGTERM", async () => {
    await Platform.exit(0);
});

process.on("uncaughtException", async (err) => {
    LOG("error", err.message);
    await Platform.exit(1);
});
