#include <iostream>
#include <fstream>
#include <napi.h>
#include <immintrin.h>
#include <stdint.h>
#include <atomic>
#include <vector>
#include <map>
#include <deque>
#include <mutex>
#include <string>
#include "network.hpp"
#include "helper.hpp"
#include "keyUtils.hpp"
#include "logger.hpp"
#include "overload.hpp"
#include "public_settings.hpp"
#include "score.hpp"
#include "solution_struct.hpp"

using namespace std;
using namespace Napi;

Socket qsocket;
string globalIp;

typedef ScoreFunction<
    NUMBER_OF_SOLUTION_PROCESSORS>
    ScoreFunctionType;
Napi::ThreadSafeFunction tsfn;
std::atomic_bool stop_thread = false;
SolutionQueue *solutionQueue = nullptr;
std::atomic_int64_t threadStartCount = 0;
std::atomic_bool threadStillRunning = false;
vector<unsigned char> bpp9000Task;
const unsigned char *bpp9000Topology = nullptr;
const unsigned char *bpp9000Data = nullptr;
// Hashes of whatever task is actually loaded right now, reported live by getBpp9000TaskHashes() --
// NOT compile-time constants, because dataHash changes hourly with the BTC price feed (see
// critical-qatum-addon-old-algorithm-version.md). topologyHash is still checked against the compile-time
// BPP9000_TOPOLOGY_HASH below since that value is stable across epochs; dataHash freshness is the TS
// layer's job (it compares this against whatever the live node currently reports).
unsigned char loadedTopologyHash[32] = {0};
unsigned char loadedDataHash[32] = {0};

bool loadBpp9000Task(const string &path, string &error)
{
    bpp9000Task.clear();
    bpp9000Topology = nullptr;
    bpp9000Data = nullptr;

    const unsigned int N = (unsigned int)BPP9000_NUMBER_OF_INPUT_NEURONS;
    const unsigned int M = (unsigned int)BPP9000_NUMBER_OF_OUTPUT_NEURONS;
    const unsigned long long T = BPP9000_SEQUENCE_LENGTH;
    const unsigned long long headerBytes = sizeof(score_task_file::TaskFileHeader);

    ifstream task(path, ios::binary | ios::ate);
    const unsigned long long fileSize = (unsigned long long)task.tellg();
    if (!task || fileSize < headerBytes)
    {
        error = "bpp9000 task is missing or has the wrong size: " + path;
        return false;
    }

    bpp9000Task.resize(fileSize);
    task.seekg(0);
    if (!task.read((char *)bpp9000Task.data(), fileSize))
    {
        error = "failed to read bpp9000 task: " + path;
        bpp9000Task.clear();
        return false;
    }

    const score_task_file::TaskFileHeader *header =
        (const score_task_file::TaskFileHeader *)bpp9000Task.data();
    // The file's own population/numNeighbors fields are ONLY the topology block's byte-skip size now
    // (BPP9000_TASK_HAS_TOPOLOGY=0: wiring is pubkey-derived, not read from the file) -- they do NOT
    // have to equal the configured Cfg::populationThreshold (1024), so topoBytes must be computed from
    // the file's OWN header fields, never from the compile-time P/K. Using Cfg's P here would mis-locate
    // the data block and silently score against garbage.
    const unsigned long long topoBytes = score_task_file::topologyBytes(
        header->numInputTrits, header->numOutputTrits, header->population, header->numNeighbors);
    const unsigned long long dataBytes = score_task_file::dataBytes(N, M, T);
    const unsigned long long totalBytes = headerBytes + topoBytes + dataBytes;

    if (header->magic != score_task_file::MAGIC || header->version != score_task_file::VERSION ||
        header->numInputTrits != N || header->numOutputTrits != M || header->numPairs < T ||
        fileSize < totalBytes)
    {
        error = "bpp9000 task header does not match the configured parameters";
        bpp9000Task.clear();
        return false;
    }

    bpp9000Topology = bpp9000Task.data() + headerBytes;
    bpp9000Data = bpp9000Topology + topoBytes;
    KangarooTwelve(bpp9000Topology, (unsigned int)topoBytes, loadedTopologyHash, sizeof(loadedTopologyHash));
    // The live network's dataHash is NOT a hash of this packed file-format data block: it's K12 over
    // the raw, UNPACKED first-frame output targets only (one byte per hour, 0/1, BPP9000_WINDOW_WIDTH
    // of them) -- see critical-bpp9000-datahash-formula.md (qubic.cpp's gBpp9000TaskDataHash =
    // K12(gBpp9000FirstFrameTargets, BPP9000_WINDOW_WIDTH)). Reproduce that exactly so this matches
    // what RespondAntEpochContext reports, instead of hashing the whole packed block (wrong byte count
    // AND wrong encoding).
    {
        const unsigned long long inBytes = score_task_file::packedBytes(N);
        const unsigned long long outBytes = score_task_file::packedBytes(M);
        const unsigned long long rowBytes = inBytes + outBytes;
        unsigned char firstFrameTargets[BPP9000_WINDOW_WIDTH];
        for (unsigned long long t = 0; t < BPP9000_WINDOW_WIDTH; ++t)
        {
            unsigned char outTrit = 0;
            score_task_file::unpackTrits(bpp9000Data + t * rowBytes + inBytes, M, &outTrit);
            firstFrameTargets[t] = outTrit;
        }
        KangarooTwelve(firstFrameTargets, (unsigned int)BPP9000_WINDOW_WIDTH, loadedDataHash, sizeof(loadedDataHash));
    }
    if (memcmp(loadedTopologyHash, BPP9000_TOPOLOGY_HASH, sizeof(loadedTopologyHash)))
    {
        error = "bpp9000 task topology hash mismatch";
        bpp9000Task.clear();
        bpp9000Topology = nullptr;
        bpp9000Data = nullptr;
        return false;
    }

    typedef score_engine::ScoreBpp9000<score_engine::Bpp9000Params<
        BPP9000_NUMBER_OF_INPUT_NEURONS,
        BPP9000_NUMBER_OF_OUTPUT_NEURONS,
        BPP9000_SEQUENCE_LENGTH,
        BPP9000_WINDOW_WIDTH,
        BPP9000_MAX_NUMBER_OF_TICKS,
        BPP9000_NUMBER_OF_NEIGHBORS,
        BPP9000_POPULATION_THRESHOLD,
        BPP9000_NUMBER_OF_MUTATIONS,
        BPP9000_SOLUTION_THRESHOLD_DEFAULT,
        BPP9000_SHIFT_CAP>> Bpp9000ScoreType;
    Bpp9000ScoreType *validator = new Bpp9000ScoreType;
    bool validTopology = validator->loadTaskFromMemory(bpp9000Topology, bpp9000Data);
    delete validator;
    if (!validTopology)
    {
        error = "bpp9000 task failed topology validation";
        bpp9000Task.clear();
        bpp9000Topology = nullptr;
        bpp9000Data = nullptr;
        return false;
    }
    return true;
}

typedef score_engine::ScoreBpp9000T::ANN AntAnn;
// The ANN is the canonical wire form already: core stores LUT rows densely by updated-neuron
// position, which is exactly what the node serves and expects.
static constexpr unsigned int ANT_ANN_BYTES = sizeof(AntAnn);

// Networks the verify threads evolved, keyed by the solution's md5Hash. Only the ones the pool
// decides to submit are ever taken out; the rest are evicted, so this does not grow with share rate.
static std::mutex antAnnMutex;
static std::map<std::string, AntAnn> antPendingAnn;
static std::deque<std::string> antPendingOrder;
// A few thousand ANNs is a couple of MB. The cap only matters if TS stops taking them.
static const size_t ANT_PENDING_ANN_LIMIT = 4096;

// Parents currently available to score against, keyed by "tick:index". Set by the pool when it hands
// out a job. The root is not in here - it is derived per identity instead.
static std::map<std::string, AntAnn> antParentAnn;

static string antRefKey(unsigned int tick, unsigned int index)
{
    return to_string(tick) + ":" + to_string(index);
}

static void antStorePendingAnn(const string &md5Hash, const AntAnn &ann)
{
    std::lock_guard<std::mutex> guard(antAnnMutex);
    if (antPendingAnn.find(md5Hash) == antPendingAnn.end())
    {
        antPendingOrder.push_back(md5Hash);
    }
    antPendingAnn[md5Hash] = ann;

    while (antPendingOrder.size() > ANT_PENDING_ANN_LIMIT)
    {
        antPendingAnn.erase(antPendingOrder.front());
        antPendingOrder.pop_front();
    }
}

void VerifySolutionThread(SolutionQueue *solutionQueue, ScoreFunctionType *score, unsigned long long threadId)
{
    // The evolved child network of the solution being scored. Retained per solution so an accepted
    // one can be extended later without fetching its ANN back from the node.
    AntAnn antChildAnnScratch;

    score->initMemory();
    if (!score->loadTask(bpp9000Topology, bpp9000Data))
    {
        log("error", "bpp9000 task failed topology validation");
        delete score;
        return;
    }
    while (true)
    {
        if (stop_thread)
            break;

        while (solutionQueue->hasSolution())
        {
            if (stop_thread)
                break;

            Solution solution = solutionQueue->getSolution();

            m256i computorPublicKey;
            m256i nonce256;
            m256i seed256;
            m256i anchorDigest256;
            string md5Hash = solution.md5Hash;
            hexToByte(solution.nonce, nonce256.m256i_u8, 32);
            hexToByte(solution.miningSeed, seed256.m256i_u8, 32);
            hexToByte(solution.anchorDigest, anchorDigest256.m256i_u8, 32);
            getPublicKeyFromIdentity((const unsigned char *)solution.computorId, (unsigned char *)&computorPublicKey);
            score_engine::AlgoType selectedAlgo = score_engine::getAlgoType(nonce256.m256i_u8);
            unsigned int resultScore = score_engine::INVALID_SCORE_VALUE;
            // Ant colony: the canonical rule frees nonce[2] (K) to [0, 100], unlike the standalone
            // rule which pins it to 0. Reject here rather than let the scorer return INVALID.
            if (score_engine::ScoreEngineT::isCanonicalAntNonce(nonce256.m256i_u8))
            {
                // The random2 pool is still seeded from the epoch spectrum digest - unchanged.
                score->initMiningData(seed256);

                // nullptr means "derive this identity's virtual root": a depth-1 child. Any other
                // parent must have had its ANN registered by the pool first - scoring against the
                // wrong parent produces a claim the node cannot reproduce, which costs a deposit.
                const AntAnn *parentAnn = nullptr;
                AntAnn parentCopy;
                bool parentKnown = true;

                if (solution.parentTick != ANT_ROOT_TICK ||
                    solution.parentSolutionIndexInTick != ANT_ROOT_INDEX_IN_TICK)
                {
                    std::lock_guard<std::mutex> guard(antAnnMutex);
                    auto it = antParentAnn.find(
                        antRefKey(solution.parentTick, solution.parentSolutionIndexInTick));
                    if (it == antParentAnn.end())
                    {
                        parentKnown = false;
                    }
                    else
                    {
                        parentCopy = it->second;
                        parentAnn = &parentCopy;
                    }
                }

                if (!parentKnown)
                {
                    log("error", "ant solution names a parent whose ANN is not registered");
                }
                else
                {
                    resultScore = score->computeAntChildScore(
                        0, parentAnn, computorPublicKey, nonce256, anchorDigest256, antChildAnnScratch);

                    // The evolved network is what a child of THIS solution would inherit. Kept only
                    // until the pool either takes it (to extend it) or it ages out.
                    if (resultScore != score_engine::INVALID_SCORE_VALUE)
                    {
                        antStorePendingAnn(md5Hash, antChildAnnScratch);
                    }
                }
            }
            tsfn.BlockingCall([resultScore, md5Hash, selectedAlgo](Napi::Env env, Napi::Function jsCallback)
                              {
                                  HandleScope scope(env);
                                  Object obj = Object::New(env);
                                  obj.Set("md5Hash", md5Hash);
                                  obj.Set("resultScore", resultScore);
                                  obj.Set("algo", static_cast<int>(selectedAlgo));
                                  jsCallback.Call({obj}); });
        }

        this_thread::sleep_for(chrono::milliseconds(100));
    }

    score->freeMemory();
    delete score;
}

/////////// Workers ///////////
class ConnectWorker : public AsyncWorker
{
public:
    ConnectWorker(Function &callback, string ip)
        : AsyncWorker(callback), ip(ip) {}

    ~ConnectWorker() {}

    void Execute() override
    {
        if (qsocket.isConnected)
        {
            qsocket.close();
            qsocket.connect(ip.c_str(), PORT);
        }
        else
        {
            qsocket.connect(ip.c_str(), PORT);
        }
    }

    void OnOK() override
    {
        HandleScope scope(Env());
        Callback().Call({Boolean::New(Env(), qsocket.isConnected)});
    }

private:
    string ip;
};

class PaymentWorker : public AsyncWorker
{
public:
    PaymentWorker(Function &callback, std::string paymentCsvString, std::string secretSeed, std::string ip)
        : AsyncWorker(callback), paymentCsvString(paymentCsvString), secretSeed(secretSeed), ip(ip)
    {
    }

    ~PaymentWorker() {}

    void Execute() override
    {
        memset(&result, 0, sizeof(QutilResult));
        qsocket.connect(ip.c_str(), PORT) != -1;
        currentTick = qsocket.getTickNumberFromNode();
        if (qsocket.isConnected && currentTick != 0)
        {

            result = qsocket.qutilSendToManyV1(paymentCsvString, secretSeed.c_str(), currentTick);
        }
    }

    void OnOK() override
    {
        HandleScope scope(Env());
        Callback().Call({Number::New(Env(), result.tick), String::New(Env(), result.txHash)});
    }

private:
    Socket qsocket;
    QutilResult result;
    std::string paymentCsvString;
    std::string secretSeed;
    uint32_t currentTick;
    std::string ip;
};

class GetSeedWorker : public AsyncWorker
{
public:
    GetSeedWorker(Function &callback, std::string ip)
        : AsyncWorker(callback), ip(ip) {}

    ~GetSeedWorker() {}

    void Execute() override
    {
        Socket qsocket;
        bool connectOk = qsocket.connect(ip.c_str(), PORT) != -1;

        if (connectOk)
        {
            CurrentSystemInfo infoz = qsocket.getSystemInfo();
            bool isOk = true;
            char *infozPtr = (char *)&infoz;
            int sum = 0;
            for (int i = 0; i < sizeof(CurrentSystemInfo); i++)
            {
                sum += (int)infozPtr[i];
            }
            if (sum == 0)
            {
                isOk = false;
            }
            char hex[65];
            hex[64] = '\0';
            unsigned char seed[32];
            memcpy(seed, infoz.randomMiningSeed, 32);
            byteToHex(seed, hex, 32);
            seedHex = isOk ? string((const char *)hex, 64) : "-1";
            tick = isOk ? infoz.tick : 0;
        }
        else
        {
            seedHex = "-1";
            tick = 0;
        }
    }

    void OnOK() override
    {
        HandleScope scope(Env());
        Callback().Call({String::New(Env(), seedHex), Number::New(Env(), tick)});
    }

private:
    std::string seedHex;
    unsigned int tick;
    std::string ip;
};

// Reads the per-epoch ant parameters. Public query, so any node answers it.
class AntEpochContextWorker : public AsyncWorker
{
public:
    AntEpochContextWorker(Function &callback, string ip)
        : AsyncWorker(callback), ip(ip) {}

    ~AntEpochContextWorker() {}

    void Execute() override
    {
        memset(&context, 0, sizeof(context));
        Socket sock;
        if (sock.connect(ip.c_str(), PORT) == -1)
        {
            return;
        }
        isOk = sock.getAntEpochContext(context);
        sock.close();
    }

    void OnOK() override
    {
        HandleScope scope(Env());
        if (!isOk)
        {
            Callback().Call({Env().Null()});
            return;
        }

        char spectrumHex[65], topologyHex[65], dataHex[65];
        spectrumHex[64] = topologyHex[64] = dataHex[64] = '\0';
        byteToHex(context.spectrumDigest, spectrumHex, 32);
        byteToHex(context.topologyHash, topologyHex, 32);
        byteToHex(context.dataHash, dataHex, 32);

        Object obj = Object::New(Env());
        obj.Set("spectrumDigest", String::New(Env(), spectrumHex));
        obj.Set("topologyHash", String::New(Env(), topologyHex));
        obj.Set("dataHash", String::New(Env(), dataHex));
        obj.Set("threshold", Number::New(Env(), context.threshold));
        obj.Set("freshnessWindow", Number::New(Env(), context.freshnessWindow));
        obj.Set("solutionCount", Number::New(Env(), context.solutionCount));
        obj.Set("freeAnnSlotsCount", Number::New(Env(), context.freeAnnSlotsCount));
        obj.Set("maxChildrenPerParent", Number::New(Env(), context.maxChildrenPerParent));
        obj.Set("epoch", Number::New(Env(), context.epoch));
        Callback().Call({obj});
    }

private:
    string ip;
    RespondAntEpochContext context;
    bool isOk = false;
};

// Pages one identity's tree. Operator-signed, so it only works against a node the pool operates; a
// failure here is expected rather than exceptional and simply leaves the pool mining from the root.
class AntIdentityTreeWorker : public AsyncWorker
{
public:
    AntIdentityTreeWorker(Function &callback, string ip, string computorId, string operatorSeed)
        : AsyncWorker(callback), ip(ip), computorId(computorId), operatorSeed(operatorSeed) {}

    ~AntIdentityTreeWorker() {}

    void Execute() override
    {
        unsigned char pubkey[32];
        if (!getPublicKeyFromIdentity((const unsigned char *)computorId.c_str(), pubkey))
        {
            return;
        }

        Socket sock;
        if (sock.connect(ip.c_str(), PORT) == -1)
        {
            return;
        }

        // Paged over one connection: a tree of any size is many round trips, and reconnecting per
        // page would multiply the cost by the receive timeout each time.
        unsigned int fromIndex = 0;
        unsigned int pages = 0;
        do
        {
            unsigned int nextIndex = 0;
            if (!sock.getAntIdentityTree(pubkey, fromIndex, operatorSeed.c_str(), nodes, nextIndex))
            {
                sock.close();
                return;
            }
            fromIndex = nextIndex;
        } while (fromIndex != 0 && ++pages < MAX_TREE_PAGES);

        sock.close();
        isOk = true;
    }

    void OnOK() override
    {
        HandleScope scope(Env());
        if (!isOk)
        {
            Callback().Call({Env().Null()});
            return;
        }

        Array arr = Array::New(Env(), nodes.size());
        for (size_t i = 0; i < nodes.size(); i++)
        {
            Object obj = Object::New(Env());
            obj.Set("selfTick", Number::New(Env(), nodes[i].selfTick));
            obj.Set("selfSolutionIndexInTick", Number::New(Env(), nodes[i].selfSolutionIndexInTick));
            obj.Set("parentTick", Number::New(Env(), nodes[i].parentTick));
            obj.Set("parentSolutionIndexInTick", Number::New(Env(), nodes[i].parentSolutionIndexInTick));
            obj.Set("score", Number::New(Env(), nodes[i].score));
            obj.Set("childCount", Number::New(Env(), nodes[i].childCount));
            obj.Set("anchorTick", Number::New(Env(), nodes[i].anchorTick));
            obj.Set("depth", Number::New(Env(), nodes[i].depth));
            arr.Set((uint32_t)i, obj);
        }
        Callback().Call({arr});
    }

private:
    // A tree far larger than this means something is wrong; stop rather than page forever.
    static const unsigned int MAX_TREE_PAGES = 512;
    string ip;
    string computorId;
    string operatorSeed;
    std::vector<AntIdentityTreeNode> nodes;
    bool isOk = false;
};

// Fetches one node's stored ANN back from the node. Used to confirm the network we hold for a
// solution is the one the node recorded - a child mined from a wrong local copy scores differently
// on chain, wasting the work and the deposit.
class AntParentAnnWorker : public AsyncWorker
{
public:
    AntParentAnnWorker(Function &callback, string ip, unsigned int tick, unsigned int index,
                       string operatorSeed)
        : AsyncWorker(callback), ip(ip), tick(tick), index(index), operatorSeed(operatorSeed) {}

    ~AntParentAnnWorker() {}

    void Execute() override
    {
        Socket sock;
        if (sock.connect(ip.c_str(), PORT) == -1)
        {
            return;
        }
        result = sock.getAntParentAnn(tick, index, operatorSeed.c_str(), ann, ANT_ANN_BYTES);
        sock.close();
    }

    void OnOK() override
    {
        HandleScope scope(Env());

        // "the node has no ANN for this ref" and "the node did not answer" call for different
        // handling: the first is final, the second is worth retrying. A bare null conflates them and
        // makes the caller retry forever.
        Object obj = Object::New(Env());
        obj.Set("answered", Boolean::New(Env(), result >= 0));
        if (result == 1)
        {
            std::vector<char> hex(ANT_ANN_BYTES * 2 + 1);
            hex[ANT_ANN_BYTES * 2] = '\0';
            byteToHex(ann, hex.data(), ANT_ANN_BYTES);
            obj.Set("annHex", String::New(Env(), hex.data()));
        }
        else
        {
            obj.Set("annHex", Env().Null());
        }
        Callback().Call({obj});
    }

private:
    string ip;
    unsigned int tick;
    unsigned int index;
    string operatorSeed;
    unsigned char ann[ANT_ANN_BYTES];
    int result = -1;
};

// Finds the newest tick at or below `fromTick` that carries an anchor. Empty ticks carry none at
// all, and a solution anchored on one is rejected as stale WITH the computor's deposit forfeited, so
// the walk-back is mandatory rather than an optimisation. It runs on a single socket because every
// empty tick costs a receive timeout.
class AntAnchorWorker : public AsyncWorker
{
public:
    AntAnchorWorker(Function &callback, string ip, unsigned int fromTick, unsigned int maxWalkBack)
        : AsyncWorker(callback), ip(ip), fromTick(fromTick), maxWalkBack(maxWalkBack) {}

    ~AntAnchorWorker() {}

    void Execute() override
    {
        memset(digest, 0, sizeof(digest));
        Socket sock;
        if (sock.connect(ip.c_str(), PORT) == -1)
        {
            return;
        }
        result = sock.resolveAnchor(fromTick, maxWalkBack, resolvedTick, digest);
        sock.close();
    }

    void OnOK() override
    {
        HandleScope scope(Env());
        if (result != 1)
        {
            // -1 the node stopped answering, 0 nothing anchored in the window. Both mean "no anchor
            // yet"; the caller retries on its next sync rather than mining without one.
            Callback().Call({Env().Null()});
            return;
        }

        char digestHex[65];
        digestHex[64] = '\0';
        byteToHex(digest, digestHex, 32);

        Object obj = Object::New(Env());
        obj.Set("tick", Number::New(Env(), resolvedTick));
        obj.Set("digest", String::New(Env(), digestHex));
        Callback().Call({obj});
    }

private:
    string ip;
    unsigned int fromTick;
    unsigned int maxWalkBack;
    unsigned int resolvedTick = 0;
    unsigned char digest[32];
    int result = -1;
};

class VerifySolutionWorker : public AsyncWorker
{
public:
    VerifySolutionWorker(Number &threads, Function &callback)
        : AsyncWorker(callback)
    {

        tsfn = Napi::ThreadSafeFunction::New(
            Env(),
            callback,
            "VerifyCb",
            0,
            1,
            [](Napi::Env) {});

        this->numberOfthreads = threads.Int64Value();
    }

    ~VerifySolutionWorker() {}

    void Execute() override
    {
        threadStillRunning = true;
        log("node", "verify thread started");
        vector<thread> threadsPool;

        if (threadStartCount == 0)
            solutionQueue = new SolutionQueue();

        for (unsigned long long i = 0; i < numberOfthreads; i++)
        {
            thread thread_1 = thread(VerifySolutionThread, solutionQueue, new ScoreFunctionType, i);
            threadsPool.push_back(move(thread_1));
        }
        for (auto &thread_1 : threadsPool)
        {
            thread_1.join();
        }

        tsfn.Release();
        log("node", "verify thread stopped");
        threadStillRunning = false;
        threadStartCount++;
        stop_thread = false;
    }

    void OnOK() override
    {
        HandleScope scope(Env());
        Callback().Call({});
    }

public:
    unsigned long long numberOfthreads;
};

class SubmitSolutionWorkerV2 : public AsyncWorker
{
public:
    SubmitSolutionWorkerV2(Function &callback, string ip, unsigned char *solutionRaw)
        : AsyncWorker(callback)
    {
        this->ip = ip;
        unsigned int size = ((RequestResponseHeader *)solutionRaw)->size();
        this->solutionRaw.assign(solutionRaw, solutionRaw + size);
    }

    ~SubmitSolutionWorkerV2() {}

    void Execute() override
    {
        Socket sendSocket;
        isOk = sendSocket.connect(ip.c_str(), PORT) != -1;
        if (!isOk)
        {
            sendSocket.close();
            log("error", "Failed to connect to node " + ip);
            return;
        }
        isOk = sendSocket.sendSolutionBytes(solutionRaw.data()) && isOk;
        sendSocket.close();
    }

    void OnOK() override
    {
        HandleScope scope(Env());
        Callback().Call({Boolean::New(Env(), isOk)});
    }

private:
    bool isOk;
    string ip;
    vector<unsigned char> solutionRaw;
};

/////////// Native Funtions ///////////
Napi::Value initVerifyThread(const Napi::CallbackInfo &info)
{
    Number num = info[0].As<Number>();
    string taskPath = info[1].As<String>().Utf8Value();
    Function cb = info[2].As<Function>();

    while (threadStillRunning)
    {
        this_thread::sleep_for(chrono::milliseconds(500));
    }

    string error;
    if (!loadBpp9000Task(taskPath, error))
    {
        Napi::Error::New(info.Env(), error).ThrowAsJavaScriptException();
        return info.Env().Undefined();
    }

    VerifySolutionWorker *wk = new VerifySolutionWorker(num, cb);
    wk->Queue();

    return info.Env().Undefined();
}

Napi::Value stopVerifyThread(const Napi::CallbackInfo &info)
{
    stop_thread = true;
    return info.Env().Undefined();
}

Napi::Value initSocket(const Napi::CallbackInfo &info)
{

    Napi::Env env = info.Env();
    string ip = info[0].As<Napi::String>();
    globalIp = ip;
    Function cb = info[1].As<Function>();
    ConnectWorker *wk = new ConnectWorker(cb, ip);
    wk->Queue();
    return info.Env().Undefined();
}

Napi::Value getMiningCurrentMiningSeed(const Napi::CallbackInfo &info)
{
    string ip = info[0].As<Napi::String>();
    Function cb = info[1].As<Function>();
    GetSeedWorker *wk = new GetSeedWorker(cb, ip);
    wk->Queue();
    return info.Env().Undefined();
}

Napi::Value sendSolutionV2(const Napi::CallbackInfo &info)
{
    Function cb = info[2].As<Function>();
    Napi::Buffer<unsigned char> solutionBuffer = info[1].As<Napi::Buffer<unsigned char>>();
    unsigned char *solutionRaw = solutionBuffer.Data();
    SubmitSolutionWorkerV2 *wk = new SubmitSolutionWorkerV2(cb, info[0].As<Napi::String>(), solutionRaw);
    wk->Queue();
    return info.Env().Undefined();
}

Napi::Value pushSolutionToVerifyQueue(const Napi::CallbackInfo &info)
{
    string seed = info[0].As<Napi::String>().Utf8Value();
    string nonce = info[1].As<Napi::String>().Utf8Value();
    string computorId = info[2].As<Napi::String>().Utf8Value();
    string md5Hash = info[3].As<Napi::String>().Utf8Value();
    string anchorDigest = info[4].As<Napi::String>().Utf8Value();
    unsigned int anchorTick = info[5].As<Napi::Number>().Uint32Value();
    unsigned int parentTick = info[6].As<Napi::Number>().Uint32Value();
    unsigned int parentSolutionIndexInTick = info[7].As<Napi::Number>().Uint32Value();

    if (seed.length() != 64 || nonce.length() != 64 || computorId.length() != 60 || anchorDigest.length() != 64)
    {
        Napi::Error::New(info.Env(), "Invalid solution data length").ThrowAsJavaScriptException();
        return info.Env().Undefined();
    }

    solutionQueue->addSolution(Solution(seed.c_str(), nonce.c_str(), computorId.c_str(), md5Hash,
                                        anchorDigest.c_str(), anchorTick, parentTick,
                                        parentSolutionIndexInTick));

    return info.Env().Undefined();
}

Napi::Value checkScore(const Napi::CallbackInfo &info)
{
    unsigned int score = info[0].As<Napi::Number>().Uint32Value();
    int threshold = info[1].As<Napi::Number>().Int32Value();
    score_engine::AlgoType algo =
        static_cast<score_engine::AlgoType>(info[2].As<Napi::Number>().Int32Value());

    return Napi::Boolean::New(info.Env(), ScoreFunctionType::isValidScore(score, algo) && ScoreFunctionType::isGoodScore(score, threshold, algo));
}

// The hashes of whatever bpp9000 task is actually loaded right now (dataHash changes hourly with the
// BTC price feed, so this reports the live value, not a compile-time constant). The TS side compares
// these against the node's own reported hashes to decide freshness/canMineAnt.
Napi::Object getBpp9000TaskHashes(const Napi::CallbackInfo &info)
{
    char topologyHex[65], dataHex[65];
    topologyHex[64] = dataHex[64] = '\0';
    byteToHex(loadedTopologyHash, topologyHex, 32);
    byteToHex(loadedDataHash, dataHex, 32);

    Object obj = Object::New(info.Env());
    obj.Set("topologyHash", String::New(info.Env(), topologyHex));
    obj.Set("dataHash", String::New(info.Env(), dataHex));
    return obj;
}

Napi::Value getAntEpochContext(const Napi::CallbackInfo &info)
{
    string ip = info[0].As<Napi::String>().Utf8Value();
    Function cb = info[1].As<Function>();
    AntEpochContextWorker *wk = new AntEpochContextWorker(cb, ip);
    wk->Queue();
    return info.Env().Undefined();
}

// Hands the pool the network a verified solution evolved, so it can be registered as a parent if the
// solution is accepted. Removes it from the pending store: the pool owns it from here.
Napi::Value takeAntAnn(const Napi::CallbackInfo &info)
{
    string md5Hash = info[0].As<Napi::String>().Utf8Value();

    std::lock_guard<std::mutex> guard(antAnnMutex);
    auto it = antPendingAnn.find(md5Hash);
    if (it == antPendingAnn.end())
    {
        return info.Env().Null();
    }

    std::vector<char> hex(ANT_ANN_BYTES * 2 + 1);
    hex[ANT_ANN_BYTES * 2] = '\0';
    byteToHex((const unsigned char *)&it->second, hex.data(), ANT_ANN_BYTES);

    antPendingAnn.erase(it);
    for (auto orderIt = antPendingOrder.begin(); orderIt != antPendingOrder.end(); ++orderIt)
    {
        if (*orderIt == md5Hash)
        {
            antPendingOrder.erase(orderIt);
            break;
        }
    }
    return Napi::String::New(info.Env(), hex.data());
}

// Registers a network as an extendable parent under its on-chain ref. Verification refuses to score
// a child whose parent is not registered, so this is what makes depth > 1 possible at all.
Napi::Value registerAntParentAnn(const Napi::CallbackInfo &info)
{
    unsigned int tick = info[0].As<Napi::Number>().Uint32Value();
    unsigned int index = info[1].As<Napi::Number>().Uint32Value();
    string annHex = info[2].As<Napi::String>().Utf8Value();

    if (annHex.length() != ANT_ANN_BYTES * 2)
    {
        Napi::Error::New(info.Env(), "Invalid ANN length").ThrowAsJavaScriptException();
        return Napi::Boolean::New(info.Env(), false);
    }

    AntAnn ann;
    hexToByte(annHex.c_str(), (unsigned char *)&ann, ANT_ANN_BYTES);

    std::lock_guard<std::mutex> guard(antAnnMutex);
    antParentAnn[antRefKey(tick, index)] = ann;
    return Napi::Boolean::New(info.Env(), true);
}

// Drops registered parents. Called on an epoch change, when every tree resets.
Napi::Value clearAntParentAnn(const Napi::CallbackInfo &info)
{
    std::lock_guard<std::mutex> guard(antAnnMutex);
    antParentAnn.clear();
    antPendingAnn.clear();
    antPendingOrder.clear();
    return info.Env().Undefined();
}

Napi::Value getAntIdentityTree(const Napi::CallbackInfo &info)
{
    string ip = info[0].As<Napi::String>().Utf8Value();
    string computorId = info[1].As<Napi::String>().Utf8Value();
    string operatorSeed = info[2].As<Napi::String>().Utf8Value();
    Function cb = info[3].As<Function>();
    AntIdentityTreeWorker *wk = new AntIdentityTreeWorker(cb, ip, computorId, operatorSeed);
    wk->Queue();
    return info.Env().Undefined();
}

Napi::Value getAntParentAnn(const Napi::CallbackInfo &info)
{
    string ip = info[0].As<Napi::String>().Utf8Value();
    unsigned int tick = info[1].As<Napi::Number>().Uint32Value();
    unsigned int index = info[2].As<Napi::Number>().Uint32Value();
    string operatorSeed = info[3].As<Napi::String>().Utf8Value();
    Function cb = info[4].As<Function>();
    AntParentAnnWorker *wk = new AntParentAnnWorker(cb, ip, tick, index, operatorSeed);
    wk->Queue();
    return info.Env().Undefined();
}

Napi::Value resolveAntAnchor(const Napi::CallbackInfo &info)
{
    string ip = info[0].As<Napi::String>().Utf8Value();
    unsigned int fromTick = info[1].As<Napi::Number>().Uint32Value();
    unsigned int maxWalkBack = info[2].As<Napi::Number>().Uint32Value();
    Function cb = info[3].As<Function>();
    AntAnchorWorker *wk = new AntAnchorWorker(cb, ip, fromTick, maxWalkBack);
    wk->Queue();
    return info.Env().Undefined();
}

// Builds the stage-1 BroadcastMessage that hands an ant solution to the computor that owns the tree.
// The returned buffer still needs the 64-byte signature appended (signRawSolutionData), exactly like
// prepareSolutionData.
Napi::Buffer<unsigned char> prepareAntSolutionData(const Napi::CallbackInfo &info)
{
    string nonceHex = info[0].As<Napi::String>().Utf8Value();
    string computorId = info[1].As<Napi::String>().Utf8Value();
    string secretSeed = info[2].As<Napi::String>().Utf8Value();
    string myIndentity = info[3].As<Napi::String>().Utf8Value();
    unsigned int parentTick = info[4].As<Napi::Number>().Uint32Value();
    unsigned int parentSolutionIndexInTick = info[5].As<Napi::Number>().Uint32Value();
    unsigned int anchorTick = info[6].As<Napi::Number>().Uint32Value();
    unsigned int claimedScore = info[7].As<Napi::Number>().Uint32Value();

    if (nonceHex.length() != 64 || computorId.length() != 60 || secretSeed.length() != 55 || myIndentity.length() != 60)
    {
        Napi::Error::New(info.Env(), "Invalid input data length").ThrowAsJavaScriptException();
        return Napi::Buffer<unsigned char>::New(info.Env(), 0);
    }

    __m256i computorPublicKey;
    unsigned char nonce[32];
    hexToByte(nonceHex.c_str(), nonce, 32);
    getPublicKeyFromIdentity((const unsigned char *)computorId.c_str(), (unsigned char *)&computorPublicKey);

    unsigned char solutionRaw[sizeof(RawAntSolution)];
    prepareAntSolutionDataNative(computorPublicKey, nonce, parentTick, parentSolutionIndexInTick,
                                 anchorTick, claimedScore, secretSeed.c_str(), myIndentity.c_str(),
                                 solutionRaw);

    return Napi::Buffer<unsigned char>::Copy(info.Env(), solutionRaw, sizeof(RawAntSolution));
}

Napi::Value pay(const Napi::CallbackInfo &info)
{
    std::string ip = info[0].As<Napi::String>().Utf8Value();
    std::string paymentCsvString = info[1].As<Napi::String>().Utf8Value();
    std::string secretSeed = info[2].As<Napi::String>().Utf8Value();

    Function cb = info[3].As<Function>();
    PaymentWorker *wk = new PaymentWorker(cb, paymentCsvString, secretSeed, ip);
    wk->Queue();
    return info.Env().Undefined();
}

Napi::Object Init(Napi::Env env, Napi::Object exports)
{
    exports.Set(Napi::String::New(env, "initSocket"),
                Napi::Function::New(env, initSocket));

    exports.Set(Napi::String::New(env, "getMiningCurrentMiningSeed"),
                Napi::Function::New(env, getMiningCurrentMiningSeed));

    exports.Set(Napi::String::New(env, "sendSolutionV2"),
                Napi::Function::New(env, sendSolutionV2));

    exports.Set(Napi::String::New(env, "initLogger"),
                Napi::Function::New(env, initLogger));

    exports.Set(Napi::String::New(env, "initVerifyThread"),
                Napi::Function::New(env, initVerifyThread));

    exports.Set(Napi::String::New(env, "stopVerifyThread"),
                Napi::Function::New(env, stopVerifyThread));

    exports.Set(Napi::String::New(env, "pushSolutionToVerifyQueue"),
                Napi::Function::New(env, pushSolutionToVerifyQueue));

    exports.Set(Napi::String::New(env, "checkScore"),
                Napi::Function::New(env, checkScore));

    exports.Set(Napi::String::New(env, "getBpp9000TaskHashes"),
                Napi::Function::New(env, getBpp9000TaskHashes));

    exports.Set(Napi::String::New(env, "getAntEpochContext"),
                Napi::Function::New(env, getAntEpochContext));

    exports.Set(Napi::String::New(env, "takeAntAnn"),
                Napi::Function::New(env, takeAntAnn));

    exports.Set(Napi::String::New(env, "registerAntParentAnn"),
                Napi::Function::New(env, registerAntParentAnn));

    exports.Set(Napi::String::New(env, "clearAntParentAnn"),
                Napi::Function::New(env, clearAntParentAnn));

    exports.Set(Napi::String::New(env, "getAntIdentityTree"),
                Napi::Function::New(env, getAntIdentityTree));

    exports.Set(Napi::String::New(env, "getAntParentAnn"),
                Napi::Function::New(env, getAntParentAnn));

    exports.Set(Napi::String::New(env, "resolveAntAnchor"),
                Napi::Function::New(env, resolveAntAnchor));

    exports.Set(Napi::String::New(env, "prepareAntSolutionData"),
                Napi::Function::New(env, prepareAntSolutionData));

    exports.Set(Napi::String::New(env, "pay"),
                Napi::Function::New(env, pay));

    return exports;
}

NODE_API_MODULE(q, Init)
