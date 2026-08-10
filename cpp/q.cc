#include <iostream>
#include <fstream>
#include <napi.h>
#include <immintrin.h>
#include <stdint.h>
#include <atomic>
#include <vector>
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

bool loadBpp9000Task(const string &path, string &error)
{
    bpp9000Task.clear();
    bpp9000Topology = nullptr;
    bpp9000Data = nullptr;

    const unsigned int N = (unsigned int)BPP9000_NUMBER_OF_INPUT_NEURONS;
    const unsigned int M = (unsigned int)BPP9000_NUMBER_OF_OUTPUT_NEURONS;
    const unsigned int P = (unsigned int)BPP9000_POPULATION_THRESHOLD;
    const unsigned int K = (unsigned int)BPP9000_NUMBER_OF_NEIGHBORS;
    const unsigned long long T = BPP9000_SEQUENCE_LENGTH;
    const unsigned long long topoBytes = score_task_file::topologyBytes(N, M, P, K);
    const unsigned long long dataBytes = score_task_file::dataBytes(N, M, T);
    const unsigned long long headerBytes = sizeof(score_task_file::TaskFileHeader);
    const unsigned long long totalBytes = headerBytes + topoBytes + dataBytes;

    ifstream task(path, ios::binary | ios::ate);
    if (!task || (unsigned long long)task.tellg() != totalBytes)
    {
        error = "bpp9000 task is missing or has the wrong size: " + path;
        return false;
    }

    bpp9000Task.resize(totalBytes);
    task.seekg(0);
    if (!task.read((char *)bpp9000Task.data(), totalBytes))
    {
        error = "failed to read bpp9000 task: " + path;
        bpp9000Task.clear();
        return false;
    }

    const score_task_file::TaskFileHeader *header =
        (const score_task_file::TaskFileHeader *)bpp9000Task.data();
    if (header->magic != score_task_file::MAGIC || header->version != score_task_file::VERSION ||
        header->numInputTrits != N || header->numOutputTrits != M || header->population != P ||
        header->numNeighbors != K || header->numPairs < T)
    {
        error = "bpp9000 task header does not match the configured parameters";
        bpp9000Task.clear();
        return false;
    }

    bpp9000Topology = bpp9000Task.data() + headerBytes;
    bpp9000Data = bpp9000Topology + topoBytes;
    unsigned char topologyHash[32];
    unsigned char dataHash[32];
    KangarooTwelve(bpp9000Topology, (unsigned int)topoBytes, topologyHash, sizeof(topologyHash));
    KangarooTwelve(bpp9000Data, (unsigned int)dataBytes, dataHash, sizeof(dataHash));
    if (memcmp(header->topologyHash, BPP9000_TOPOLOGY_HASH, sizeof(topologyHash)) ||
        memcmp(header->dataHash, BPP9000_DATA_HASH, sizeof(dataHash)) ||
        memcmp(topologyHash, BPP9000_TOPOLOGY_HASH, sizeof(topologyHash)) ||
        memcmp(dataHash, BPP9000_DATA_HASH, sizeof(dataHash)))
    {
        error = "bpp9000 task hash mismatch";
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
        BPP9000_SOLUTION_THRESHOLD_DEFAULT>> Bpp9000ScoreType;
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

void VerifySolutionThread(SolutionQueue *solutionQueue, ScoreFunctionType *score, unsigned long long threadId)
{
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
            string md5Hash = solution.md5Hash;
            hexToByte(solution.nonce, nonce256.m256i_u8, 32);
            hexToByte(solution.miningSeed, seed256.m256i_u8, 32);
            getPublicKeyFromIdentity((const unsigned char *)solution.computorId, (unsigned char *)&computorPublicKey);
            score_engine::AlgoType selectedAlgo = score_engine::getAlgoType(nonce256.m256i_u8);
            unsigned int resultScore = score_engine::INVALID_SCORE_VALUE;
            if (score_engine::isCanonicalBpp9000Nonce(nonce256.m256i_u8))
            {
                score->initMiningData(seed256);
                resultScore = (*score)(0, computorPublicKey, seed256, nonce256);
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

Napi::Buffer<unsigned char> prepareSolutionData(const Napi::CallbackInfo &info)
{
    string nonceHex = info[0].As<Napi::String>().Utf8Value();
    string seedHex = info[1].As<Napi::String>().Utf8Value();
    string computorId = info[2].As<Napi::String>().Utf8Value();
    string secretSeed = info[3].As<Napi::String>().Utf8Value();
    string myIndentity = info[4].As<Napi::String>().Utf8Value();
    unsigned int score = info[5].As<Napi::Number>().Uint32Value();

    if (nonceHex.length() != 64 || seedHex.length() != 64 || computorId.length() != 60 || secretSeed.length() != 55 || myIndentity.length() != 60)
    {
        Napi::Error::New(info.Env(), "Invalid input data length").ThrowAsJavaScriptException();
        return Napi::Buffer<unsigned char>::New(info.Env(), 0);
    }

    __m256i computorPublicKey;
    unsigned char nonce[32];
    unsigned char seed[32];
    hexToByte(nonceHex.c_str(), nonce, 32);
    hexToByte(seedHex.c_str(), seed, 32);
    getPublicKeyFromIdentity((const unsigned char *)computorId.c_str(), (unsigned char *)&computorPublicKey);

    unsigned char solutionRaw[sizeof(RawSolution)];
    prepareSolutionDataNative(computorPublicKey, nonce, seed, score, secretSeed.c_str(), myIndentity.c_str(), solutionRaw);

    return Napi::Buffer<unsigned char>::Copy(info.Env(), solutionRaw, sizeof(RawSolution));
}

Napi::Value pushSolutionToVerifyQueue(const Napi::CallbackInfo &info)
{
    // string seed = info[0].As<Napi::String>().Utf8Value();
    // cout << seed.c_str() << endl;
    string seed = info[0].As<Napi::String>().Utf8Value();
    string nonce = info[1].As<Napi::String>().Utf8Value();
    string computorId = info[2].As<Napi::String>().Utf8Value();
    string md5Hash = info[3].As<Napi::String>().Utf8Value();

    solutionQueue->addSolution(Solution(seed.c_str(), nonce.c_str(), computorId.c_str(), md5Hash));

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

    exports.Set(Napi::String::New(env, "prepareSolutionData"),
                Napi::Function::New(env, prepareSolutionData));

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

    exports.Set(Napi::String::New(env, "pay"),
                Napi::Function::New(env, pay));

    return exports;
}

NODE_API_MODULE(q, Init)
