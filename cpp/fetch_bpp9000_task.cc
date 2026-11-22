// Standalone tool (no N-API dependency): fetch the REAL, live bpp9000 task targets from a synced
// node via REQUEST_BPP9000_TASK_DATA (80), verify K12(targets[0..WINDOW_WIDTH)) matches the reported
// dataHash, and write a full-size task file (topology reused verbatim from an existing file; data
// block built from the real targets -- input bits are irrelevant to scoring, only zeros, since
// loadTaskFromMemory never reads them; see critical-bpp9000-datahash-formula memory for why).
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <fstream>
#include <vector>
#include <string>
#include <sys/socket.h>
#include <arpa/inet.h>
#include <unistd.h>
#include <immintrin.h>

#include "keyUtils.hpp"
#include "mining/task_file.hpp"
#include "public_settings.hpp"

#pragma pack(push, 1)
struct RequestResponseHeader
{
    unsigned char _size[3];
    unsigned char _type;
    unsigned int _dejavu;

    unsigned int size() const { return (*((unsigned int *)_size)) & 0xFFFFFF; }
    bool checkAndSetSize(unsigned int s)
    {
        if (s > 0xFFFFFF) return false;
        _size[0] = (unsigned char)s; _size[1] = (unsigned char)(s >> 8); _size[2] = (unsigned char)(s >> 16);
        return true;
    }
    void randomizeDejavu() { _rdrand32_step(&_dejavu); if (!_dejavu) _dejavu = 1; }
    void setType(unsigned char t) { _type = t; }
    unsigned char type() const { return _type; }
};
#pragma pack(pop)

static constexpr int REQUEST_SYSTEM_INFO = 46;
static constexpr int RESPOND_SYSTEM_INFO = 47;
static constexpr int REQUEST_BPP9000_TASK_DATA = 80;
static constexpr int RESPOND_BPP9000_TASK_DATA = 81;
static constexpr unsigned int BPP9000_TASK_DATA_MAX_TARGETS = 24 * 365 + 24 * 7;
static constexpr unsigned int RESPOND_BPP9000_TASK_DATA_HEADER_SIZE = 20;

typedef struct
{
    short version;
    unsigned short epoch;
    unsigned int tick;
    unsigned int initialTick;
    unsigned int latestCreatedTick;
    unsigned short initialMillisecond;
    unsigned char initialSecond, initialMinute, initialHour, initialDay, initialMonth, initialYear;
    unsigned int numberOfEntities;
    unsigned int numberOfTransactions;
    uint8_t randomMiningSeed[32];
    int solutionThreshold;
} CurrentSystemInfo;

#pragma pack(push, 1)
struct RespondBpp9000TaskData
{
    unsigned int tick;
    unsigned int anchorTick;
    unsigned short epoch;
    unsigned char valid;
    unsigned char reserved;
    unsigned int baseHour;
    unsigned int shiftLimit;
    unsigned char targets[BPP9000_TASK_DATA_MAX_TARGETS];
};
#pragma pack(pop)

struct Socket
{
    int mSocket = -1;

    int connectTo(const char *ip, int port)
    {
        mSocket = socket(AF_INET, SOCK_STREAM, 0);
        timeval tv{5, 0};
        setsockopt(mSocket, SOL_SOCKET, SO_RCVTIMEO, (const char *)&tv, sizeof tv);
        setsockopt(mSocket, SOL_SOCKET, SO_SNDTIMEO, (const char *)&tv, sizeof tv);
        sockaddr_in addr{};
        addr.sin_family = AF_INET;
        addr.sin_port = htons(port);
        if (inet_pton(AF_INET, ip, &addr.sin_addr) <= 0) return -1;
        if (::connect(mSocket, (const sockaddr *)&addr, sizeof(addr)) < 0) return -1;
        return mSocket;
    }

    bool sendAll(const uint8_t *buffer, int sz)
    {
        while (sz > 0)
        {
            int n = send(mSocket, (const char *)buffer, sz, 0);
            if (n <= 0) return false;
            buffer += n; sz -= n;
        }
        return true;
    }

    bool receiveAll(std::vector<uint8_t> &out)
    {
        out.clear();
        uint8_t tmp[4096];
        int n = recv(mSocket, (char *)tmp, sizeof(tmp), 0);
        while (n > 0)
        {
            out.insert(out.end(), tmp, tmp + n);
            n = recv(mSocket, (char *)tmp, sizeof(tmp), 0);
        }
        return !out.empty();
    }
};

static void toHex(const unsigned char *b, int n, char *out)
{
    static const char *h = "0123456789abcdef";
    for (int i = 0; i < n; ++i) { out[2 * i] = h[b[i] >> 4]; out[2 * i + 1] = h[b[i] & 0xF]; }
    out[2 * n] = 0;
}

int main(int argc, char **argv)
{
    if (argc < 5)
    {
        printf("usage: %s <nodeIp> <existingTaskFileForTopology> <outTaskFile> <expectedDataHashHex>\n", argv[0]);
        return 1;
    }
    const char *nodeIp = argv[1];
    const char *topoSrcPath = argv[2];
    const char *outPath = argv[3];
    const std::string expectedHash = argv[4];

    Socket sock;
    if (sock.connectTo(nodeIp, 21841) == -1)
    {
        printf("connect to %s failed\n", nodeIp);
        return 1;
    }

    // 1. Get current tick (system info).
    unsigned int tick = 0;
    {
        struct { RequestResponseHeader header; } packet;
        packet.header.checkAndSetSize(sizeof(packet));
        packet.header.randomizeDejavu();
        packet.header.setType(REQUEST_SYSTEM_INFO);
        if (!sock.sendAll((uint8_t *)&packet, packet.header.size())) { printf("send sysinfo failed\n"); return 1; }
        std::vector<uint8_t> buf;
        if (!sock.receiveAll(buf)) { printf("recv sysinfo failed\n"); return 1; }
        int ptr = 0;
        while (ptr + (int)sizeof(RequestResponseHeader) <= (int)buf.size())
        {
            auto h = (RequestResponseHeader *)(buf.data() + ptr);
            if (h->size() < sizeof(RequestResponseHeader) || ptr + (int)h->size() > (int)buf.size()) break;
            if (h->type() == RESPOND_SYSTEM_INFO)
            {
                auto info = (CurrentSystemInfo *)(buf.data() + ptr + sizeof(RequestResponseHeader));
                tick = info->tick;
            }
            ptr += h->size();
        }
    }
    printf("node tick: %u\n", tick);
    if (tick == 0) { printf("could not read tick\n"); return 1; }

    // 2. Get bpp9000 task data at this anchor tick.
    RespondBpp9000TaskData resp;
    memset(&resp, 0, sizeof(resp));
    unsigned int targetCount = 0;
    {
        struct { RequestResponseHeader header; unsigned int anchorTick; } packet;
        packet.header.checkAndSetSize(sizeof(packet));
        packet.header.randomizeDejavu();
        packet.header.setType(REQUEST_BPP9000_TASK_DATA);
        packet.anchorTick = tick;
        if (!sock.sendAll((uint8_t *)&packet, packet.header.size())) { printf("send taskdata failed\n"); return 1; }
        std::vector<uint8_t> buf;
        if (!sock.receiveAll(buf)) { printf("recv taskdata failed\n"); return 1; }
        int ptr = 0;
        bool found = false;
        while (ptr + (int)sizeof(RequestResponseHeader) <= (int)buf.size())
        {
            auto h = (RequestResponseHeader *)(buf.data() + ptr);
            if (h->size() < sizeof(RequestResponseHeader) || ptr + (int)h->size() > (int)buf.size()) break;
            if (h->type() == RESPOND_BPP9000_TASK_DATA)
            {
                int payloadSize = (int)h->size() - (int)sizeof(RequestResponseHeader);
                if (payloadSize >= (int)RESPOND_BPP9000_TASK_DATA_HEADER_SIZE && payloadSize <= (int)sizeof(resp))
                {
                    memcpy(&resp, buf.data() + ptr + sizeof(RequestResponseHeader), payloadSize);
                    targetCount = (unsigned int)(payloadSize - RESPOND_BPP9000_TASK_DATA_HEADER_SIZE);
                    found = true;
                }
            }
            ptr += h->size();
        }
        if (!found) { printf("no RESPOND_BPP9000_TASK_DATA in reply\n"); return 1; }
    }
    printf("valid=%u baseHour=%u shiftLimit=%u targetCount=%u\n", resp.valid, resp.baseHour, resp.shiftLimit, targetCount);
    if (!resp.valid || targetCount < BPP9000_WINDOW_WIDTH)
    {
        printf("node did not return a full first frame\n");
        return 1;
    }

    unsigned char dataHash[32];
    KangarooTwelve(resp.targets, (unsigned int)BPP9000_WINDOW_WIDTH, dataHash, sizeof(dataHash));
    char hashHex[65];
    toHex(dataHash, 32, hashHex);
    printf("computed first-frame dataHash: %s\n", hashHex);
    printf("expected:                      %s\n", expectedHash.c_str());
    if (expectedHash != hashHex)
    {
        printf("MISMATCH -- not writing a task file.\n");
        return 1;
    }
    printf("MATCH!\n");

    std::ifstream topoSrc(topoSrcPath, std::ios::binary);
    if (!topoSrc) { printf("cannot open %s\n", topoSrcPath); return 1; }
    unsigned char header96[96];
    topoSrc.read((char *)header96, 96);
    const score_task_file::TaskFileHeader *srcHeader = (const score_task_file::TaskFileHeader *)header96;
    const unsigned long long topoBytes = score_task_file::topologyBytes(
        srcHeader->numInputTrits, srcHeader->numOutputTrits, srcHeader->population, srcHeader->numNeighbors);
    std::vector<unsigned char> topoBlock(topoBytes);
    topoSrc.read((char *)topoBlock.data(), topoBytes);

    const unsigned long long T = BPP9000_SEQUENCE_LENGTH;
    std::vector<unsigned char> dataBlock(score_task_file::dataBytes(
        (unsigned int)BPP9000_NUMBER_OF_INPUT_NEURONS, (unsigned int)BPP9000_NUMBER_OF_OUTPUT_NEURONS, T));
    const unsigned long long rowBytes = score_task_file::packedBytes(BPP9000_NUMBER_OF_INPUT_NEURONS)
        + score_task_file::packedBytes(BPP9000_NUMBER_OF_OUTPUT_NEURONS);
    for (unsigned long long t = 0; t < T; ++t)
    {
        unsigned char outTrit = (t < targetCount) ? resp.targets[t] : 0;
        score_task_file::packTrits(&outTrit, 1, dataBlock.data() + t * rowBytes + (rowBytes - 1));
    }

    score_task_file::TaskFileHeader outHeader;
    memset(&outHeader, 0, sizeof(outHeader));
    outHeader.magic = score_task_file::MAGIC;
    outHeader.version = score_task_file::VERSION;
    outHeader.numInputTrits = (unsigned int)BPP9000_NUMBER_OF_INPUT_NEURONS;
    outHeader.numOutputTrits = (unsigned int)BPP9000_NUMBER_OF_OUTPUT_NEURONS;
    outHeader.numPairs = T;
    outHeader.population = srcHeader->population;
    outHeader.numNeighbors = srcHeader->numNeighbors;
    KangarooTwelve(topoBlock.data(), (unsigned int)topoBlock.size(), outHeader.topologyHash, 32);
    KangarooTwelve(dataBlock.data(), (unsigned int)dataBlock.size(), outHeader.dataHash, 32);

    std::ofstream out(outPath, std::ios::binary);
    out.write((const char *)&outHeader, sizeof(outHeader));
    out.write((const char *)topoBlock.data(), topoBlock.size());
    out.write((const char *)dataBlock.data(), dataBlock.size());
    printf("wrote %s (%llu bytes)\n", outPath,
        (unsigned long long)(sizeof(outHeader) + topoBlock.size() + dataBlock.size()));
    return 0;
}
