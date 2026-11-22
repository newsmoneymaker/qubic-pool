#pragma once

namespace score_engine
{

// What a solution is judged by. Every accept/admission/comparison in score_bpp9000.hpp goes through
// these tests. Matches qubic/core's src/mining/rating.h exactly.
struct Rating
{
    static constexpr unsigned int INVALID_ERROR = 0xFFFFFFFFU;

    unsigned int error;   // wrongs inside the graded frame, lower is better
    unsigned int shift;   // rolling-frame position reached, higher is better

    bool isValid() const { return error != INVALID_ERROR; }

    bool isBetterThan(const Rating& other) const
    {
        if (shift != other.shift) { return shift > other.shift; }
        return error < other.error;
    }

    bool errorWorseOrEqual(const Rating& other) const { return error >= other.error; }

    bool isNotWorseThan(const Rating& other) const { return !other.isBetterThan(*this); }

    static Rating worst()
    {
        Rating r;
        r.error = INVALID_ERROR;
        r.shift = 0;
        return r;
    }
};

// nonce[0] is the algorithm id
// Any id at or above MaxAlgoCount is unknown and maps to the MaxAlgoCount
// Up to MaxAlgoCount-1 algorithms fit in the byte; the id space is rotated if we ever exceed 255.
enum AlgoType
{
    Neuraxon = 0,   // reserved for a future algorithm (not yet implemented)
    Bpp9000 = 1,    // the active mining algorithm
    MaxAlgoCount    // number of supported algos; also the "no valid algorithm" sentinel from getAlgoType
};

// =============================================================================
// Slot 0: Neuraxon - reserved placeholder until it is implemented.
// =============================================================================
template<
    unsigned long long inputNeurons,
    unsigned long long outputNeurons,
    unsigned long long ticks,
    unsigned long long neighbor,
    unsigned long long population,
    unsigned long long mutations,
    unsigned int threshold
>
struct NeuraxonParams
{
    static constexpr unsigned long long numberOfInputNeurons = inputNeurons;
    static constexpr unsigned long long numberOfOutputNeurons = outputNeurons;
    static constexpr unsigned long long numberOfTicks = ticks;
    static constexpr unsigned long long numberOfNeighbors = neighbor;
    static constexpr unsigned long long populationThreshold = population;
    static constexpr unsigned long long numberOfMutations = mutations;
    static constexpr unsigned int solutionThreshold = threshold;

    static constexpr AlgoType algoType = AlgoType::Neuraxon;
    static constexpr unsigned int paramsCount = 7;
};

// =============================================================================
// Slot 1: bpp9000 -- rolling-shift-window "ant colony" design (matches qubic/core's current
// production scorer; see critical-qatum-addon-old-algorithm-version.md for the OLD,
// self-clocking-signal-neuron design this replaced).
// =============================================================================
template<
    unsigned long long inputNeurons,
    unsigned long long outputNeurons,
    unsigned long long seqLength,
    unsigned long long winWidth,
    unsigned long long maxTicks,
    unsigned long long neighbor,
    unsigned long long population,
    unsigned long long mutations,
    unsigned int threshold,
    unsigned long long shiftCapParam
>
struct Bpp9000Params
{
    static constexpr unsigned long long numberOfInputNeurons = inputNeurons;
    static constexpr unsigned long long numberOfOutputNeurons = outputNeurons;
    static constexpr unsigned long long sequenceLength = seqLength;
    static constexpr unsigned long long windowWidth = winWidth;
    static constexpr unsigned long long maxNumberOfTicks = maxTicks;
    static constexpr unsigned long long numberOfNeighbors = neighbor;
    static constexpr unsigned long long populationThreshold = population;
    static constexpr unsigned long long numberOfMutations = mutations;
    static constexpr unsigned int solutionThreshold = threshold;
    static constexpr unsigned long long numberOfWindows = seqLength - winWidth;
    static constexpr unsigned long long shiftCap = shiftCapParam;

    static constexpr AlgoType algoType = AlgoType::Bpp9000;
    static constexpr unsigned int paramsCount = 10;
};

//=================================================================================================
// Defines and constants
static constexpr unsigned int DEFAUL_SOLUTION_THRESHOLD[AlgoType::MaxAlgoCount] = {
    NEURAXON_SOLUTION_THRESHOLD_DEFAULT,
    BPP9000_SOLUTION_THRESHOLD_DEFAULT};
static constexpr unsigned int INVALID_SCORE_VALUE = 0xFFFFFFFFU;
static constexpr long long NEURON_VALUE_LIMIT = 1LL;

constexpr unsigned long long POOL_VEC_SIZE = (((1ULL << 32) + 64)) >> 3; // 2^32+64 bits ~ 512MB
constexpr unsigned long long POOL_VEC_PADDING_SIZE = (POOL_VEC_SIZE + 200 - 1) / 200 * 200; // padding for multiple of 200
constexpr unsigned long long STATE_SIZE = 200;

//=================================================================================================
// Helper functions

static void generateRandom2Pool(const unsigned char* miningSeed, unsigned char* state, unsigned char* pool)
{
    // same pool to be used by all computors/candidates and pool content changing each phase
    copyMem(&state[0], miningSeed, 32);
    setMem(&state[32], STATE_SIZE - 32, 0);

    for (unsigned int i = 0; i < POOL_VEC_PADDING_SIZE; i += STATE_SIZE)
    {
        KeccakP1600_Permute_12rounds(state);
        copyMem(&pool[i], state, STATE_SIZE);
    }
}

static void random2(
    unsigned char* seed,                // 32 bytes
    const unsigned char* pool,
    unsigned char* output,
    unsigned long long outputSizeInByte // must be divided by 64
)
{
    ASSERT(outputSizeInByte % 64 == 0);

    unsigned long long segments = outputSizeInByte / 64;
    unsigned int x[8] = { 0 };
    for (int i = 0; i < 8; i++)
    {
        x[i] = ((unsigned int*)seed)[i];
    }

    for (int j = 0; j < segments; j++)
    {
        // Each segment will have 8 elements. Each element have 8 bytes
        for (int i = 0; i < 8; i++)
        {
            unsigned int base = (x[i] >> 3) >> 3;
            unsigned int m = x[i] & 63;

            unsigned long long u64_0 = ((unsigned long long*)pool)[base];
            unsigned long long u64_1 = ((unsigned long long*)pool)[base + 1];

            // Move 8 * 8 * j to the current segment. 8 * i to current 8 bytes element
            if (m == 0)
            {
                // some compiler doesn't work with bit shift 64
                *((unsigned long long*) & output[j * 8 * 8 + i * 8]) = u64_0;
            }
            else
            {
                *((unsigned long long*) & output[j * 8 * 8 + i * 8]) = (u64_0 >> m) | (u64_1 << (64 - m));
            }

            // Increase the positions in the pool for each element.
            x[i] = x[i] * 1664525 + 1013904223; // https://en.wikipedia.org/wiki/Linear_congruential_generator#Parameters_in_common_use
        }
    }
}

// Get the solution threshold depend on nonce
static AlgoType getAlgoType(const unsigned char* nonce)
{
    return (nonce[0] < AlgoType::MaxAlgoCount) ? (AlgoType)nonce[0] : AlgoType::MaxAlgoCount;
}

// Verify if the solution threshold is valid
static bool checkAlgoThreshold(int threshold, AlgoType algo)
{
    if (threshold <= 0)
    {
        return false;
    }

    switch (algo)
    {
    case AlgoType::Bpp9000:
        if (threshold > (int)BPP9000_NUMBER_OF_WINDOWS)
        {
            return false;
        }
        break;
    case AlgoType::Neuraxon:
    default:
        // Neuraxon slot is reserved and not yet minable.
        return false;
    }
    return true;
}

}
