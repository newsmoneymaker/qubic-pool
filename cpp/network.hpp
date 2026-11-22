#pragma once

#ifdef _MSC_VER
#include <intrin.h>
#include <winsock2.h>
#include <Ws2tcpip.h>

#pragma comment(lib, "ws2_32.lib")

#else
#include "immintrin.h"
#include <sys/socket.h>
#include <arpa/inet.h>
#include <unistd.h>
#endif

#include <iostream>
#include <string.h>
#include <cstdint>
#include <vector>
#include "helper.hpp"
#include <thread>
#include "logger.hpp"
#define ZERO _mm256_setzero_si256()
#define MESSAGE_TYPE_SOLUTION 0
// Ant colony: a pool miner hands its computor a solution inside a BroadcastMessage whose decrypted
// gammingKey[0] selects this message type.
#define MESSAGE_TYPE_ANT_SOLUTION 3
#define REQUEST_SYSTEM_INFO 46
#define RESPOND_SYSTEM_INFO 47
#define BROADCAST_TRANSACTION 24
#define BROADCAST_FUTURE_TICK_DATA 8
#define REQUEST_TICK_DATA 16
#define END_RESPONSE 35
#define REQUEST_ANT_IDENTITY_TREE 72
#define RESPOND_ANT_IDENTITY_TREE 73
#define REQUEST_ANT_PARENT_ANN 74
#define RESPOND_ANT_PARENT_ANN 75
#define REQUEST_ANT_EPOCH_CONTEXT 76
#define RESPOND_ANT_EPOCH_CONTEXT 77
#define SIGNATURE_SIZE 64
#define PORT 21841

using namespace std;

constexpr int QUTIL_CONTRACT_ID = 4;

enum qutilFunctionId
{
    GetSendToManyV1Fee = 1,
};

enum qutilProcedureId
{
    SendToManyV1 = 1,
    BurnQubic = 2,
};

struct SendToManyV1_input
{
    uint8_t addresses[25][32];
    int64_t amounts[25];
};

struct BurnQubic_input
{
    long long amount;
};
struct BurnQubic_output
{
    long long amount;
};

// ---------------------------------------------------------------------------------------------
// Ant colony wire structs. Byte-for-byte copies of core src/network_messages/ant_colony_message.h
// (equivalently upstream Qiner src/network.h); the static_asserts ARE the wire contract.
// ---------------------------------------------------------------------------------------------

// (0, 0xFFFFFFFF) names the per-identity virtual root: a depth-1 child.
static constexpr unsigned int ANT_ROOT_TICK = 0U;
static constexpr unsigned int ANT_ROOT_INDEX_IN_TICK = 0xFFFFFFFFU;

struct AntSolutionBroadcastPayload
{
    unsigned int parentTick; // ABSOLUTE
    unsigned int parentSolutionIndexInTick;
    unsigned int anchorTick; // ABSOLUTE
    unsigned int claimedScore;
    unsigned char nonce[32];
};
static_assert(sizeof(AntSolutionBroadcastPayload) == 48, "AntSolutionBroadcastPayload unexpected size");

#pragma pack(push, 1)
struct RespondAntEpochContext
{
    unsigned char spectrumDigest[32]; // epoch-start spectrum digest; seeds every root
    unsigned char topologyHash[32];   // canonical task topology-block hash
    unsigned char dataHash[32];       // canonical task data-block hash
    unsigned int threshold;           // per-epoch accept bound
    unsigned int freshnessWindow;     // publish within this many ticks of the anchor
    unsigned int solutionCount;
    unsigned int freeAnnSlotsCount;
    unsigned int maxChildrenPerParent; // 0 = unbounded
    unsigned short epoch;
    unsigned short padding;

    static constexpr unsigned char type()
    {
        return RESPOND_ANT_EPOCH_CONTEXT;
    }
};
#pragma pack(pop)
static_assert(sizeof(RespondAntEpochContext) == 120, "RespondAntEpochContext unexpected size");

#define REQUEST_BPP9000_TASK_DATA 80
#define RESPOND_BPP9000_TASK_DATA 81
static constexpr unsigned int BPP9000_TASK_DATA_MAX_TARGETS = 24 * 365 + 24 * 7;
static constexpr unsigned int RESPOND_BPP9000_TASK_DATA_HEADER_SIZE = 20;

#pragma pack(push, 1)
struct RespondBpp9000TaskData
{
    unsigned int tick;
    unsigned int anchorTick;
    unsigned short epoch;
    unsigned char valid;    // 1: the node holds the series and has processed every tick before anchorTick
    unsigned char reserved;
    unsigned int baseHour;
    unsigned int shiftLimit; // last frame a solution with this anchor tick may reach
    unsigned char targets[BPP9000_TASK_DATA_MAX_TARGETS]; // 0/1 per hour; only [0, BPP9000_WINDOW_WIDTH+shiftLimit) is real
};
#pragma pack(pop)
static_assert(sizeof(RespondBpp9000TaskData) == RESPOND_BPP9000_TASK_DATA_HEADER_SIZE + BPP9000_TASK_DATA_MAX_TARGETS,
    "RespondBpp9000TaskData unexpected size");

struct RequestedTickData
{
    unsigned int tick;
};
static_assert(sizeof(RequestedTickData) == 4, "RequestedTickData unexpected size");

// --- Operator-signed read queries. Wired for phase 2 (tree walking); the structs live here now so
// --- the addon and the node agree on sizes from day one.
struct RequestAntIdentityTree
{
    unsigned char pubkey[32];
    unsigned int fromIndex;
    unsigned int padding;
};
static_assert(sizeof(RequestAntIdentityTree) == 40, "RequestAntIdentityTree unexpected size");

struct RespondAntIdentityTreeHeader
{
    unsigned int count;
    unsigned int itemSize;
    unsigned int nextIndex;

    static constexpr unsigned char type()
    {
        return RESPOND_ANT_IDENTITY_TREE;
    }
};
static_assert(sizeof(RespondAntIdentityTreeHeader) == 12, "RespondAntIdentityTreeHeader unexpected size");

struct AntIdentityTreeNode
{
    unsigned int selfTick;
    unsigned int selfSolutionIndexInTick;
    unsigned int parentTick;
    unsigned int parentSolutionIndexInTick;
    unsigned int score;
    unsigned int childCount;
    unsigned int anchorTick;
    unsigned int depth;
};
static_assert(sizeof(AntIdentityTreeNode) == 32, "AntIdentityTreeNode unexpected size");

struct RequestAntParentAnn
{
    unsigned int parentRefTick;
    unsigned int parentRefSolutionIndexInTick;
};
static_assert(sizeof(RequestAntParentAnn) == 8, "RequestAntParentAnn unexpected size");

static constexpr unsigned char ANT_PARENT_ANN_STATUS_OK = 0;
static constexpr unsigned char ANT_PARENT_ANN_STATUS_NOT_FOUND = 1;
static constexpr unsigned char ANT_PARENT_ANN_STATUS_IS_ROOT = 2;

struct RespondAntParentAnnHeader
{
    unsigned int parentRefTick;
    unsigned int parentRefSolutionIndexInTick;
    unsigned int annSizeBytes;
    unsigned char status;
    unsigned char padding[3];

    static constexpr unsigned char type()
    {
        return RESPOND_ANT_PARENT_ANN;
    }
};
static_assert(sizeof(RespondAntParentAnnHeader) == 16, "RespondAntParentAnnHeader unexpected size");

struct RequestResponseHeader
{
private:
    unsigned char _size[3];
    unsigned char _type;
    unsigned int _dejavu;

public:
    // The maximum size that a message may have (encoded in 3 bytes)
    static constexpr unsigned int max_size = 0xFFFFFF;

    // Return the size of the message
    inline unsigned int size() const
    {
        return (*((unsigned int *)_size)) & 0xFFFFFF;
    }

    // Set message size with compile-time check
    template <unsigned int size>
    constexpr inline void setSize()
    {
        static_assert(size <= max_size);
        _size[0] = (unsigned char)size;
        _size[1] = (unsigned char)(size >> 8);
        _size[2] = (unsigned char)(size >> 16);
    }

    // Set message size with run-time check of size (returns false if message is too big)
    inline bool checkAndSetSize(unsigned int size)
    {
        if (size > max_size)
            return false;

        _size[0] = (unsigned char)size;
        _size[1] = (unsigned char)(size >> 8);
        _size[2] = (unsigned char)(size >> 16);
        return true;
    }

    inline bool isDejavuZero() const
    {
        return !_dejavu;
    }

    inline unsigned int dejavu() const
    {
        return _dejavu;
    }

    inline void setDejavu(unsigned int dejavu)
    {
        _dejavu = dejavu;
    }

    inline void randomizeDejavu()
    {
        _rdrand32_step(&_dejavu);
        if (!_dejavu)
        {
            _dejavu = 1;
        }
    }

    inline unsigned char type() const
    {
        return _type;
    }

    inline void setType(const unsigned char type)
    {
        _type = type;
    }

    // Return pointer to payload, which is stored behind the header.
    // The type() is not checked against the PayloadType!
    template <typename PayloadType>
    inline PayloadType *getPayload()
    {
        return reinterpret_cast<PayloadType *>(this + 1);
    }

    // Check if the payload size is as expected.
    inline bool checkPayloadSize(unsigned int expected_payload_size) const
    {
        return size() == expected_payload_size + sizeof(RequestResponseHeader);
    }

    // Check if the payload size is in the expected range.
    inline bool checkPayloadSizeMinMax(unsigned int min_payload_size, unsigned int max_payload_size) const
    {
        return min_payload_size + sizeof(RequestResponseHeader) <= size() && size() <= max_payload_size + sizeof(RequestResponseHeader);
    }

    // Get size of the payload (without checking validity of overall size).
    inline unsigned int getPayloadSize() const
    {
        return this->size() - sizeof(RequestResponseHeader);
    }
};

typedef struct
{
    unsigned char sourcePublicKey[32];
    unsigned char destinationPublicKey[32];
    long long amount;
    unsigned int tick;
    unsigned short inputType;
    unsigned short inputSize;
} Transaction;

struct BroadcastMessage
{
    unsigned char sourcePublicKey[32];
    unsigned char destinationPublicKey[32];
    unsigned char gammingNonce[32];

    enum
    {
        type = 1,
    };
};

typedef struct
{
    short version;
    unsigned short epoch;
    unsigned int tick;
    unsigned int initialTick;
    unsigned int latestCreatedTick;

    unsigned short initialMillisecond;
    unsigned char initialSecond;
    unsigned char initialMinute;
    unsigned char initialHour;
    unsigned char initialDay;
    unsigned char initialMonth;
    unsigned char initialYear;

    unsigned int numberOfEntities;
    unsigned int numberOfTransactions;

    uint8_t randomMiningSeed[32];
    int solutionThreshold;
} CurrentSystemInfo;

typedef struct
{
    unsigned char sourcePublicKey[32];
    unsigned char destinationPublicKey[32];
    unsigned char gammingNonce[32];
} Message;

struct RequestContractFunction // Invokes contract function
{
    unsigned int contractIndex;
    unsigned short inputType;
    unsigned short inputSize;
    // Variable-size input

    static constexpr unsigned char type()
    {
        return 42;
    }
};

struct RespondContractFunction // Returns result of contract function invocation
{
    // Variable-size output; the size must be 0 if the invocation has failed for whatever reason (e.g. no a function registered for [inputType], or the function has timed out)

    static constexpr unsigned char type()
    {
        return 43;
    }
};

struct GetSendToManyV1Fee_output
{
    long long fee; // Number of billionths
    static constexpr unsigned char type()
    {
        return 43;
    }
};

struct QutilResult
{
    unsigned int tick;
    string txHash;
};

struct Socket
{
    int mSocket = 1;
    bool isConnected = false;
#ifdef _MSC_VER
    int connect(const char *nodeIp, int nodePort)
    {
        isConnected = false;
        WSADATA wsaData;
        if (WSAStartup(MAKEWORD(2, 0), &wsaData) != 0)
        {
            return -1;
        }

        int serverSocket = socket(AF_INET, SOCK_STREAM, 0);
        size_t tv = 1000;
        setsockopt(serverSocket, SOL_SOCKET, SO_RCVTIMEO, (const char *)&tv, sizeof tv);
        setsockopt(serverSocket, SOL_SOCKET, SO_SNDTIMEO, (const char *)&tv, sizeof tv);

        sockaddr_in addr;
        memset((char *)&addr, 0, sizeof(addr));
        addr.sin_family = AF_INET;
        addr.sin_port = htons(nodePort);

        if (inet_pton(AF_INET, nodeIp, &addr.sin_addr) <= 0)
        {
            log("error", "error translating command line ip address to usable one.");
            return -1;
        }

        if (::connect(serverSocket, (const sockaddr *)&addr, sizeof(addr)) < 0)
        {
            log("error", "error connecting to node " + string(nodeIp) + " on port " + to_string(nodePort));
            close();
            return -1;
        }

        isConnected = true;
        mSocket = serverSocket;
        flush();
        return serverSocket;
    }
#else
    int connect(const char *nodeIp, int nodePort)
    {
        isConnected = false;
        int serverSocket = socket(AF_INET, SOCK_STREAM, 0);
        timeval tv;
        tv.tv_sec = 2;
        tv.tv_usec = 0;
        setsockopt(serverSocket, SOL_SOCKET, SO_RCVTIMEO, (const char *)&tv, sizeof tv);
        setsockopt(serverSocket, SOL_SOCKET, SO_SNDTIMEO, (const char *)&tv, sizeof tv);
        sockaddr_in addr;
        memset((char *)&addr, 0, sizeof(addr));
        addr.sin_family = AF_INET;
        addr.sin_port = htons(nodePort);

        if (inet_pton(AF_INET, nodeIp, &addr.sin_addr) <= 0)
        {
            return -1;
        }

        if (::connect(serverSocket, (const sockaddr *)&addr, sizeof(addr)) < 0)
        {
            return -1;
        }

        mSocket = serverSocket;
        isConnected = true;
        flush();
        return serverSocket;
    }
#endif

    void flush()
    {
        uint8_t tmp[1024];
        int recvByte = receiveData(tmp, 1024);
        while (recvByte > 0)
        {
            recvByte = receiveData(tmp, 1024);
        }
    }

    int
    receiveData(uint8_t *buffer, int sz)
    {
        return recv(mSocket, (char *)buffer, sz, 0);
    }

    bool sendData(uint8_t *buffer, int sz)
    {
        try
        {
            int size = sz;
            int numberOfBytes;
            while (size)
            {
                if ((numberOfBytes = send(mSocket, (char *)buffer, size, 0)) <= 0)
                {
                    return 0;
                }
                buffer += numberOfBytes;
                size -= numberOfBytes;
            }

            return size == 0;
        }
        catch (const std::exception &e)
        {
            return 0;
        }
    }

    bool receiveDataAll(std::vector<uint8_t> &receivedData)
    {
        receivedData.resize(0);
        uint8_t tmp[1024];
        int recvByte = receiveData(tmp, 1024);
        while (recvByte > 0)
        {
            receivedData.resize(recvByte + receivedData.size());
            memcpy(receivedData.data() + receivedData.size() - recvByte, tmp, recvByte);
            recvByte = receiveData(tmp, 1024);
        }
        if (receivedData.size() == 0)
        {
            return false;
        }

        return true;
    }

    void close()
    {
#ifdef _MSC_VER
        closesocket(mSocket);
        WSACleanup();
#else

        ::close(mSocket);
#endif
    }

    bool sendSolutionBytes(const unsigned char *packet)
    {
        int retry = 0;
        while (!sendData((uint8_t *)packet, ((RequestResponseHeader *)packet)->size()))
        {
            this_thread::sleep_for(std::chrono::milliseconds(500));
            if (retry++ >= 3)
            {
                return false;
            }
        }

        return true;
    }

    long long getSendToManyV1Fee()
    {
        struct
        {
            RequestResponseHeader header;
            RequestContractFunction rcf;
        } packet;
        packet.header.checkAndSetSize(sizeof(packet));
        packet.header.randomizeDejavu();
        packet.header.setType(RequestContractFunction::type());
        packet.rcf.inputSize = 0;
        packet.rcf.inputType = qutilFunctionId::GetSendToManyV1Fee;
        packet.rcf.contractIndex = QUTIL_CONTRACT_ID;
        sendData((uint8_t *)&packet, packet.header.size());

        GetSendToManyV1Fee_output fee;
        memset(&fee, 0, sizeof(GetSendToManyV1Fee_output));
        try
        {
            fee = receivePacketWithHeaderAs<GetSendToManyV1Fee_output>();
            return fee.fee;
        }
        catch (std::logic_error &e)
        {
            cout << e.what() << endl;
            return -1;
        }
    }

    int receiveDataBig(uint8_t *buffer, int sz)
    {
        int count = 0;
        while (sz)
        {
            int chunk = (std::min)(sz, 1024);
            int recvByte = receiveData(buffer + count, chunk);
            count += recvByte;
            sz -= recvByte;
        }
        return count;
    }

    template <typename T>
    T receivePacketWithHeaderAs()
    {
        // first receive the
        uint8_t *mBuffer = new uint8_t[sizeof(T)];
        RequestResponseHeader header;
        int recvByte = receiveData((uint8_t *)&header, sizeof(RequestResponseHeader));
        if (recvByte != sizeof(RequestResponseHeader))
        {
            throw std::logic_error("No connection.");
        }
        if (header.type() != T::type())
        {
            throw std::logic_error("Unexpected header type: " + std::to_string(header.type()) + " (expected: " + std::to_string(T::type()) + ").");
        }

        int packetSize = header.size();
        int remainingSize = packetSize - sizeof(RequestResponseHeader);
        T result;
        memset(&result, 0, sizeof(T));
        if (remainingSize)
        {
            memset(mBuffer, 0, sizeof(T));
            // receive the rest, allow 5 tries because sometimes not all requested bytes are received
            int recvByteTotal = 0;
            for (int i = 0; i < 5; ++i)
            {
                if (remainingSize > 4096)
                    recvByte = receiveDataBig(mBuffer + recvByteTotal, remainingSize);
                else
                    recvByte = receiveData(mBuffer + recvByteTotal, remainingSize);
                recvByteTotal += recvByte;
                remainingSize -= recvByte;
                if (!remainingSize)
                    break;
            }
            if (remainingSize)
            {
                throw std::logic_error("Unexpected data size: missing " + std::to_string(remainingSize) + " bytes, expected a total of " + std::to_string(packetSize) + " bytes (incl. header).");
            }
            result = *((T *)mBuffer);
        }
        return result;
    }

    // paymentCsvString format
    //  ID,Amount\n (25)
    QutilResult qutilSendToManyV1(string paymentCsvString, const char *secretSeed, uint32_t pCurrentTick)
    {
        QutilResult result;
        memset(&result, 0, sizeof(QutilResult));

        long long fee = getSendToManyV1Fee();
        if (fee == -1)
            return result;

        std::vector<std::string> addresses;
        std::vector<int64_t> amounts;

        while (paymentCsvString.find("\n") != string::npos)
        {
            string line = paymentCsvString.substr(0, paymentCsvString.find("\n"));
            paymentCsvString = paymentCsvString.substr(paymentCsvString.find("\n") + 1);
            string address = line.substr(0, line.find(","));
            string amount = line.substr(line.find(",") + 1);

            if (address.size() == 60 && stoll(amount) > 0)
            {
                addresses.push_back(address);
                amounts.push_back(stoll(amount));
            }

            if (addresses.size() >= 25)
            {
                break;
            }
        }

        uint8_t sourcePublicKey[32] = {0};
        uint8_t privateKey[32] = {0};
        uint8_t subseed[32] = {0};
        uint8_t destPublicKey[32] = {0};
        uint8_t digest[32] = {0};
        uint8_t signature[64] = {0};
        char publicIdentity[128] = {0};
        char txHash[128] = {0};

        getSubseedFromSeed((uint8_t *)secretSeed, subseed);
        getPrivateKeyFromSubSeed(subseed, privateKey);
        getPublicKeyFromSeed(secretSeed, sourcePublicKey);
        const bool isLowerCase = false;
        getIdentityFromPublicKey(sourcePublicKey, publicIdentity, isLowerCase);

        ((uint64_t *)destPublicKey)[0] = QUTIL_CONTRACT_ID;
        ((uint64_t *)destPublicKey)[1] = 0;
        ((uint64_t *)destPublicKey)[2] = 0;
        ((uint64_t *)destPublicKey)[3] = 0;

        struct
        {
            RequestResponseHeader header;
            Transaction transaction;
            SendToManyV1_input stm;
            unsigned char signature[64];
        } packet;

        memset(&packet.stm, 0, sizeof(SendToManyV1_input));
        packet.transaction.amount = 0;

        for (int i = 0; i < std::min(25, int(addresses.size())); i++)
        {

            getPublicKeyFromIdentity((const unsigned char *)addresses[i].data(), packet.stm.addresses[i]);
            packet.stm.amounts[i] = amounts[i];
            packet.transaction.amount += amounts[i];
        }

        packet.transaction.amount += fee;
        memcpy(packet.transaction.sourcePublicKey, sourcePublicKey, 32);
        memcpy(packet.transaction.destinationPublicKey, destPublicKey, 32);
        uint32_t currentTick = pCurrentTick;
        packet.transaction.tick = currentTick + 10;
        packet.transaction.inputType = qutilProcedureId::SendToManyV1;
        packet.transaction.inputSize = sizeof(SendToManyV1_input);

        KangarooTwelve((unsigned char *)&packet.transaction,
                       sizeof(packet.transaction) + sizeof(SendToManyV1_input),
                       digest,
                       32);

        signData(secretSeed, (unsigned char *)&packet.transaction, sizeof(packet.transaction) + sizeof(SendToManyV1_input), signature);
        memcpy(packet.signature, signature, 64);
        packet.header.checkAndSetSize(sizeof(packet));
        packet.header.setDejavu(0);
        packet.header.setType(BROADCAST_TRANSACTION);
        bool sentOk = sendData((uint8_t *)&packet, packet.header.size());

        if (!sentOk)
        {
            return result;
        }

        KangarooTwelve((unsigned char *)&packet.transaction,
                       sizeof(packet.transaction) + sizeof(SendToManyV1_input) + SIGNATURE_SIZE,
                       digest,
                       32);
        getTxHashFromDigest(digest, txHash);

        result.tick = currentTick + 10;
        result.txHash = txHash;

        return result;
    }

    uint32_t getTickNumberFromNode()
    {
        CurrentSystemInfo csi = getSystemInfo();
        return csi.tick;
    }

    CurrentSystemInfo
    getSystemInfo()
    {
        CurrentSystemInfo result;
        memset(&result, 0, sizeof(CurrentSystemInfo));

        struct
        {
            RequestResponseHeader header;
        } packet;
        packet.header.checkAndSetSize(sizeof(packet));
        packet.header.randomizeDejavu();
        packet.header.setType(REQUEST_SYSTEM_INFO);

        bool isOk = sendData((uint8_t *)&packet, packet.header.size());
        if (!isOk)
        {
            return result;
        }

        std::vector<uint8_t> buffer;
        if (!receiveDataAll(buffer))
        {
            return result;
        }
        uint8_t *data = buffer.data();
        int recvByte = buffer.size();
        int ptr = 0;
        while (ptr < recvByte)
        {
            auto header = (RequestResponseHeader *)(data + ptr);
            if (header->type() == RESPOND_SYSTEM_INFO)
            {
                auto curSystemInfo = (CurrentSystemInfo *)(data + ptr + sizeof(RequestResponseHeader));
                result = *curSystemInfo;
            }
            ptr += header->size();
        }
        return result;
    }

    // ---------------------------------------------------------------------------------------
    // Ant colony reads
    // ---------------------------------------------------------------------------------------

    // REQUEST_ANT_EPOCH_CONTEXT (76) -> RESPOND_ANT_EPOCH_CONTEXT (77). Public, unsigned.
    // Returns false and leaves `out` zeroed when the node does not answer.
    bool getAntEpochContext(RespondAntEpochContext &out)
    {
        memset(&out, 0, sizeof(out));

        struct
        {
            RequestResponseHeader header;
        } packet;
        packet.header.checkAndSetSize(sizeof(packet));
        packet.header.randomizeDejavu();
        packet.header.setType(REQUEST_ANT_EPOCH_CONTEXT);

        if (!sendData((uint8_t *)&packet, packet.header.size()))
        {
            return false;
        }

        std::vector<uint8_t> buffer;
        if (!receiveDataAll(buffer))
        {
            return false;
        }

        uint8_t *data = buffer.data();
        int recvByte = (int)buffer.size();
        int ptr = 0;
        while (ptr + (int)sizeof(RequestResponseHeader) <= recvByte)
        {
            auto header = (RequestResponseHeader *)(data + ptr);
            if (header->size() < sizeof(RequestResponseHeader) || ptr + (int)header->size() > recvByte)
            {
                break;
            }
            if (header->type() == RESPOND_ANT_EPOCH_CONTEXT &&
                header->size() == sizeof(RequestResponseHeader) + sizeof(RespondAntEpochContext))
            {
                memcpy(&out, data + ptr + sizeof(RequestResponseHeader), sizeof(RespondAntEpochContext));
                return true;
            }
            ptr += header->size();
        }
        return false;
    }

    // REQUEST_BPP9000_TASK_DATA (80) -> RESPOND_BPP9000_TASK_DATA (81). Public, unsigned. Returns the
    // real, raw per-hour targets (0/1 bytes) a solution anchored at anchorTick is graded on -- the
    // ONLY legitimate way to get live task data; the dataHash a node reports
    // (RespondAntEpochContext::dataHash) is K12 over just targets[0..BPP9000_WINDOW_WIDTH), the fixed
    // first frame, NOT a packed-trits file-format data block (see critical-bpp9000-datahash-formula.md).
    // targetCount is set to how many of `out.targets` are real (BPP9000_WINDOW_WIDTH + out.shiftLimit).
    // Returns false and leaves `out` zeroed when the node does not answer.
    bool getBpp9000TaskData(unsigned int anchorTick, RespondBpp9000TaskData &out, unsigned int &targetCount)
    {
        memset(&out, 0, sizeof(out));
        targetCount = 0;

        struct
        {
            RequestResponseHeader header;
            unsigned int anchorTick;
        } packet;
        packet.header.checkAndSetSize(sizeof(packet));
        packet.header.randomizeDejavu();
        packet.header.setType(REQUEST_BPP9000_TASK_DATA);
        packet.anchorTick = anchorTick;

        if (!sendData((uint8_t *)&packet, packet.header.size()))
        {
            return false;
        }

        std::vector<uint8_t> buffer;
        if (!receiveDataAll(buffer))
        {
            return false;
        }

        uint8_t *data = buffer.data();
        int recvByte = (int)buffer.size();
        int ptr = 0;
        while (ptr + (int)sizeof(RequestResponseHeader) <= recvByte)
        {
            auto header = (RequestResponseHeader *)(data + ptr);
            if (header->size() < sizeof(RequestResponseHeader) || ptr + (int)header->size() > recvByte)
            {
                break;
            }
            if (header->type() == RESPOND_BPP9000_TASK_DATA)
            {
                const int payloadSize = (int)header->size() - (int)sizeof(RequestResponseHeader);
                if (payloadSize >= (int)RESPOND_BPP9000_TASK_DATA_HEADER_SIZE &&
                    payloadSize <= (int)sizeof(RespondBpp9000TaskData))
                {
                    memcpy(&out, data + ptr + sizeof(RequestResponseHeader), payloadSize);
                    targetCount = (unsigned int)(payloadSize - RESPOND_BPP9000_TASK_DATA_HEADER_SIZE);
                    return true;
                }
            }
            ptr += header->size();
        }
        return false;
    }

    // The anchor a child's mutation walk is bound to:
    //     anchorDigest = K12(uint32 tick || K12(TickData))
    // matching core's computeAntAnchorDigest(). K12 runs over the raw response payload rather than a
    // re-declared TickData: the wire payload IS the struct bytes, so the digest is identical without
    // dragging MAX_NUMBER_OF_CONTRACTS / NUMBER_OF_TRANSACTIONS_PER_TICK into this file.
    //
    // An empty tick stores no TickData and therefore carries NO anchor - the node answers
    // END_RESPONSE. Anchoring on one is rejected as RejectStale with the deposit forfeited, so
    // `isEmpty` true must be treated as "pick another tick", never as a soft failure.
    // Returns false only when the node did not answer at all.
    bool getAnchorForTick(unsigned int tick, unsigned char anchorDigest[32], bool &isEmpty)
    {
        memset(anchorDigest, 0, 32);
        isEmpty = true;

        struct
        {
            RequestResponseHeader header;
            RequestedTickData payload;
        } packet;
        packet.header.checkAndSetSize(sizeof(packet));
        packet.header.randomizeDejavu();
        packet.header.setType(REQUEST_TICK_DATA);
        packet.payload.tick = tick;

        if (!sendData((uint8_t *)&packet, packet.header.size()))
        {
            return false;
        }

        std::vector<uint8_t> buffer;
        if (!receiveDataAll(buffer))
        {
            return false;
        }

        uint8_t *data = buffer.data();
        int recvByte = (int)buffer.size();
        int ptr = 0;
        while (ptr + (int)sizeof(RequestResponseHeader) <= recvByte)
        {
            auto header = (RequestResponseHeader *)(data + ptr);
            if (header->size() < sizeof(RequestResponseHeader) || ptr + (int)header->size() > recvByte)
            {
                break;
            }
            if (header->type() == BROADCAST_FUTURE_TICK_DATA)
            {
                const unsigned int payloadSize = header->size() - (unsigned int)sizeof(RequestResponseHeader);
                if (payloadSize == 0)
                {
                    break;
                }
                unsigned char anchorTxDigest[32];
                KangarooTwelve(data + ptr + sizeof(RequestResponseHeader), payloadSize, anchorTxDigest, 32);

                unsigned char preimage[sizeof(unsigned int) + 32];
                memcpy(preimage, &tick, sizeof(tick));
                memcpy(preimage + sizeof(tick), anchorTxDigest, 32);
                KangarooTwelve(preimage, sizeof(preimage), anchorDigest, 32);

                isEmpty = false;
                return true;
            }
            ptr += header->size();
        }

        // END_RESPONSE with no tick data: the tick is empty. The query itself succeeded.
        return true;
    }

    // Operator-signed read queries (REQUEST_ANT_IDENTITY_TREE / REQUEST_ANT_PARENT_ANN) append a
    // 64-byte signature over K12(payload), checked against the node's configured operator key. There
    // is no monotonic nonce: replaying a read only costs a duplicate answer, and consuming a nonce
    // would put a polling pool in contention with every other operator command.
    //
    // Unused while the pool mines depth-1 children; it is the piece the tree walk needs, kept here so
    // the signing scheme lives next to the structs it signs.
    static void signRequestPayload(const void *payload, unsigned int payloadSize,
                                   const char *operatorSeed, unsigned char signature[SIGNATURE_SIZE])
    {
        // signData already is "K12 the bytes, sign the digest with the seed's key".
        signData(operatorSeed, (const uint8_t *)payload, payloadSize, signature);
    }

    // Pages one identity's tree. Operator-signed. Appends to `nodes`; `nextIndex` is the cursor for
    // the following call and 0 when the listing is exhausted.
    //
    // Returns false when the node does not answer or refuses the signature - which is a normal
    // outcome, not an error: a pool without an operator key on this node simply cannot walk the tree
    // and falls back to mining from the root.
    bool getAntIdentityTree(const unsigned char *pubkey, unsigned int fromIndex,
                            const char *operatorSeed,
                            std::vector<AntIdentityTreeNode> &nodes, unsigned int &nextIndex)
    {
        nextIndex = 0;

        struct
        {
            RequestResponseHeader header;
            RequestAntIdentityTree request;
            unsigned char signature[SIGNATURE_SIZE];
        } packet;
        packet.header.checkAndSetSize(sizeof(packet));
        packet.header.randomizeDejavu();
        packet.header.setType(REQUEST_ANT_IDENTITY_TREE);

        memcpy(packet.request.pubkey, pubkey, 32);
        packet.request.fromIndex = fromIndex;
        packet.request.padding = 0;
        signRequestPayload(&packet.request, sizeof(RequestAntIdentityTree), operatorSeed, packet.signature);

        if (!sendData((uint8_t *)&packet, packet.header.size()))
        {
            return false;
        }

        std::vector<uint8_t> buffer;
        if (!receiveDataAll(buffer))
        {
            return false;
        }

        uint8_t *data = buffer.data();
        int recvByte = (int)buffer.size();
        int ptr = 0;
        while (ptr + (int)sizeof(RequestResponseHeader) <= recvByte)
        {
            auto header = (RequestResponseHeader *)(data + ptr);
            if (header->size() < sizeof(RequestResponseHeader) || ptr + (int)header->size() > recvByte)
            {
                break;
            }
            if (header->type() == RESPOND_ANT_IDENTITY_TREE)
            {
                const unsigned int payloadSize = header->size() - (unsigned int)sizeof(RequestResponseHeader);
                if (payloadSize < sizeof(RespondAntIdentityTreeHeader))
                {
                    return false;
                }
                auto respHeader = (RespondAntIdentityTreeHeader *)(data + ptr + sizeof(RequestResponseHeader));
                // itemSize is sent so the reader can reject a layout it does not understand rather
                // than misparse it into plausible-looking refs.
                if (respHeader->itemSize != sizeof(AntIdentityTreeNode))
                {
                    return false;
                }
                const unsigned long long needed =
                    sizeof(RespondAntIdentityTreeHeader) +
                    (unsigned long long)respHeader->count * sizeof(AntIdentityTreeNode);
                if (payloadSize < needed)
                {
                    return false;
                }

                auto items = (AntIdentityTreeNode *)((unsigned char *)respHeader + sizeof(RespondAntIdentityTreeHeader));
                for (unsigned int i = 0; i < respHeader->count; i++)
                {
                    nodes.push_back(items[i]);
                }
                nextIndex = respHeader->nextIndex;
                return true;
            }
            ptr += header->size();
        }
        return false;
    }

    // Fetches one stored node's canonical ANN. Operator-signed.
    // Returns 1 with `outAnn` filled, 0 when the node answered without a usable ANN (not found, or
    // the ref is the virtual root, which is never stored), -1 on a network/signature failure.
    int getAntParentAnn(unsigned int refTick, unsigned int refSolutionIndexInTick,
                        const char *operatorSeed, unsigned char *outAnn, unsigned int annCapacity)
    {
        struct
        {
            RequestResponseHeader header;
            RequestAntParentAnn request;
            unsigned char signature[SIGNATURE_SIZE];
        } packet;
        packet.header.checkAndSetSize(sizeof(packet));
        packet.header.randomizeDejavu();
        packet.header.setType(REQUEST_ANT_PARENT_ANN);

        packet.request.parentRefTick = refTick;
        packet.request.parentRefSolutionIndexInTick = refSolutionIndexInTick;
        signRequestPayload(&packet.request, sizeof(RequestAntParentAnn), operatorSeed, packet.signature);

        if (!sendData((uint8_t *)&packet, packet.header.size()))
        {
            return -1;
        }

        std::vector<uint8_t> buffer;
        if (!receiveDataAll(buffer))
        {
            return -1;
        }

        uint8_t *data = buffer.data();
        int recvByte = (int)buffer.size();
        int ptr = 0;
        while (ptr + (int)sizeof(RequestResponseHeader) <= recvByte)
        {
            auto header = (RequestResponseHeader *)(data + ptr);
            if (header->size() < sizeof(RequestResponseHeader) || ptr + (int)header->size() > recvByte)
            {
                break;
            }
            if (header->type() == RESPOND_ANT_PARENT_ANN)
            {
                const unsigned int payloadSize = header->size() - (unsigned int)sizeof(RequestResponseHeader);
                if (payloadSize < sizeof(RespondAntParentAnnHeader))
                {
                    return -1;
                }
                auto respHeader = (RespondAntParentAnnHeader *)(data + ptr + sizeof(RequestResponseHeader));
                if (respHeader->status != ANT_PARENT_ANN_STATUS_OK ||
                    respHeader->annSizeBytes != annCapacity ||
                    payloadSize < sizeof(RespondAntParentAnnHeader) + respHeader->annSizeBytes)
                {
                    // Worth naming: "no ANN" and "an ANN we refused to read" are different problems,
                    // and a bare null makes them look the same.
                    log("node", "ant parent ANN unusable: status " + std::to_string((int)respHeader->status) +
                                    ", annSizeBytes " + std::to_string(respHeader->annSizeBytes) +
                                    ", expected " + std::to_string(annCapacity) +
                                    ", payload " + std::to_string(payloadSize));
                    return 0;
                }
                memcpy(outAnn, (unsigned char *)respHeader + sizeof(RespondAntParentAnnHeader),
                       respHeader->annSizeBytes);
                return 1;
            }
            ptr += header->size();
        }
        return -1;
    }

    // Walks back from `fromTick` until a tick that actually carries an anchor. Runs on ONE socket:
    // every probe of an empty tick ends in an END_RESPONSE that costs a full receive timeout, so
    // reconnecting per tick would turn a run of empty ticks into a minutes-long stall.
    // Returns 1 on success, 0 if nothing anchored within maxWalkBack, -1 if the node stopped answering.
    int resolveAnchor(unsigned int fromTick, unsigned int maxWalkBack,
                      unsigned int &resolvedTick, unsigned char anchorDigest[32])
    {
        resolvedTick = 0;
        for (unsigned int i = 0; i < maxWalkBack; i++)
        {
            if (fromTick <= i)
            {
                break;
            }
            const unsigned int tick = fromTick - i;

            bool isEmpty = true;
            if (!getAnchorForTick(tick, anchorDigest, isEmpty))
            {
                return -1;
            }
            if (!isEmpty)
            {
                resolvedTick = tick;
                return 1;
            }
        }
        return 0;
    }
};

// 220 bytes: header + BroadcastMessage envelope + the 48-byte ant payload. The 64-byte signature is
// appended by the caller (signRawSolutionData).
struct RawAntSolution
{
    RequestResponseHeader header;
    BroadcastMessage message;
    AntSolutionBroadcastPayload payload;
};
static_assert(sizeof(RawAntSolution) == sizeof(RequestResponseHeader) + sizeof(BroadcastMessage) + 48,
              "RawAntSolution must have no padding");

// Stage 1 of an ant submission: hand the solution to the computor that owns the tree. The computor's
// node validates it, then publishes the on-chain transaction and funds the 1,000,000 QU deposit
// itself - this side never builds or signs that transaction.
//
// The gamming nonce is rerolled until gammingKey[0] == MESSAGE_TYPE_ANT_SOLUTION, because that byte
// is what the node switches on to decide what the message is; the payload is then the 48-byte
// AntSolutionBroadcastPayload, gamma-XORed as one block.
//
// `indentity` is the pool's own signing identity and must hold at least
// MESSAGE_DISSEMINATION_THRESHOLD QU, or a non-computor node drops the broadcast unread.
bool prepareAntSolutionDataNative(
    __m256i &computorPublicKey,
    const unsigned char *nonce,
    unsigned int parentTick,
    unsigned int parentSolutionIndexInTick,
    unsigned int anchorTick,
    unsigned int claimedScore,
    const char *secretSeed,
    const char *indentity,
    unsigned char *solution)
{
    RawAntSolution packet;

    packet.header.checkAndSetSize(sizeof(packet) + SIGNATURE_SIZE);
    packet.header.setDejavu(0);
    packet.header.setType(BroadcastMessage::type);

    uint8_t signingPublicKey[32] = {0};
    uint8_t privateKey[32] = {0};
    uint8_t subseed[32] = {0};

    getSubseedFromSeed((uint8_t *)secretSeed, subseed);
    getPrivateKeyFromSubSeed(subseed, privateKey);
    getPublicKeyFromIdentity((const unsigned char *)indentity, signingPublicKey);

    memcpy(packet.message.sourcePublicKey, signingPublicKey, sizeof(packet.message.sourcePublicKey));
    memcpy(packet.message.destinationPublicKey, &computorPublicKey, sizeof(packet.message.destinationPublicKey));

    unsigned char sharedKeyAndGammingNonce[64];
    memset(sharedKeyAndGammingNonce, 0, 32);

    // Signing with the computor's own seed makes the node treat the message as encrypted.
    if (memcmp(&computorPublicKey, signingPublicKey, 32) == 0)
    {
        getSharedKey(privateKey, (const unsigned char *)&computorPublicKey, sharedKeyAndGammingNonce);
    }

    unsigned char gammingKey[32];
    do
    {
        _rdrand64_step((unsigned long long *)&packet.message.gammingNonce[0]);
        _rdrand64_step((unsigned long long *)&packet.message.gammingNonce[8]);
        _rdrand64_step((unsigned long long *)&packet.message.gammingNonce[16]);
        _rdrand64_step((unsigned long long *)&packet.message.gammingNonce[24]);
        memcpy(&sharedKeyAndGammingNonce[32], packet.message.gammingNonce, 32);
        KangarooTwelve64To32(sharedKeyAndGammingNonce, gammingKey);
    } while (gammingKey[0] != MESSAGE_TYPE_ANT_SOLUTION);

    AntSolutionBroadcastPayload plain;
    plain.parentTick = parentTick;
    plain.parentSolutionIndexInTick = parentSolutionIndexInTick;
    plain.anchorTick = anchorTick;
    plain.claimedScore = claimedScore;
    memcpy(plain.nonce, nonce, 32);

    unsigned char gamma[sizeof(AntSolutionBroadcastPayload)];
    KangarooTwelve(gammingKey, sizeof(gammingKey), gamma, sizeof(gamma));
    for (unsigned int i = 0; i < sizeof(gamma); i++)
    {
        ((unsigned char *)&packet.payload)[i] = ((const unsigned char *)&plain)[i] ^ gamma[i];
    }

    memcpy(solution, &packet, sizeof(packet));

    return true;
}
