#pragma once

#include "score_common.hpp"
#include "task_file.hpp"
#include <cstring>

// bpp9000: rolling-shift-window "ant colony" scorer. Ported from qubic/core's own scalar reference
// implementation (test/score_bpp9000_reference.h), confirmed bit-exact against core's real golden
// vectors (test/data/gt_ant_production.csv, 256/256 depth=0 rows) -- see
// critical-qatum-addon-old-algorithm-version.md and qubic-project.md for the verification trail.
// The pool (512MB random2 pool) is NOT a member here, unlike upstream's Miner: it stays owned by the
// outer ScoreFunction (cpp/score.hpp) and threaded through as a parameter on every call that needs it,
// so NUMBER_OF_SOLUTION_PROCESSORS compute-buffer slots never duplicate that allocation.
namespace score_engine
{

static constexpr unsigned char BPP9000_MODE_START = 1;
static constexpr unsigned char BPP9000_MODE_WIRING = 2;
static constexpr unsigned char BPP9000_MODE_LUT = 3;

// Standalone (non-ant) nonce rule, kept only for ScoreFunction::operator()'s legacy standalone path --
// the live network no longer accepts standalone bpp9000 submits (ant-colony only, EP>=228), so this is
// dead code in current real usage, not exercised by the Qatum pool's verify flow.
static constexpr unsigned int MAX_LUT_ENTRIES_PER_STEP = 10;
static bool isCanonicalBpp9000Nonce(const unsigned char* nonce)
{
    return (getAlgoType(nonce) == AlgoType::Bpp9000)
        && (nonce[1] >= 1)
        && (nonce[1] <= MAX_LUT_ENTRIES_PER_STEP)
        && (nonce[2] == 0);
}

template <typename Params>
struct ScoreBpp9000
{
    static constexpr unsigned long long numberOfInputNeurons = Params::numberOfInputNeurons;
    static constexpr unsigned long long numberOfOutputNeurons = Params::numberOfOutputNeurons;
    static constexpr unsigned long long sequenceLength = Params::sequenceLength;
    static constexpr unsigned long long windowWidth = Params::windowWidth;
    static constexpr unsigned long long maxNumberOfTicks = Params::maxNumberOfTicks;
    static constexpr unsigned long long numberOfNeighbors = Params::numberOfNeighbors;
    static constexpr unsigned long long populationThreshold = Params::populationThreshold;
    static constexpr unsigned long long numberOfMutations = Params::numberOfMutations;
    static constexpr unsigned int solutionThreshold = Params::solutionThreshold;
    static constexpr unsigned long long shiftCap = Params::shiftCap;

    static constexpr unsigned long long maxNumberOfNeurons = populationThreshold;
    static constexpr unsigned long long numberOfWindows = sequenceLength - windowWidth;

    static constexpr unsigned char TRIT_UNKNOWN = 2;
    static constexpr unsigned int INFINITE_ERROR = 0xFFFFFFFFU;
    static constexpr unsigned long long lutSize = 27;
    static constexpr unsigned int MAX_CHANGES_PER_STEP = 10;
    static constexpr unsigned long long numberOfLinks = populationThreshold * numberOfNeighbors;
    static constexpr unsigned int advanceThreshold = BPP9000_ADVANCE_THRESHOLD;

    static_assert(numberOfNeighbors == 3, "the LUT index is hardcoded for 3 neighbors");
    static_assert(numberOfOutputNeurons == 1, "score() grades only output neuron 0");
    static_assert(numberOfWindows >= 1 && numberOfWindows < sequenceLength, "the emit count must be positive and within the target sequence");
    static_assert(maxNumberOfTicks > shiftCap + windowWidth, "maxNumberOfTicks must exceed the deepest emit count so all emits can fit");
    static_assert(shiftCap >= 1 && shiftCap <= numberOfWindows, "shiftCap must keep the last frame inside the data");
    static_assert(populationThreshold <= 65536, "the transfer index is 16-bit");

    // The inheritable per-identity state: wiring/LUT/initial values. Internal layout only -- this build
    // is root-only (protocol v2), so this is never put on the wire; a future depth>0/v3 upgrade would
    // need to convert to the node's own canonical ANN layout before transmitting it.
    struct ANN
    {
        unsigned char initialNeuronValues[maxNumberOfNeurons];
        unsigned int neighbor[numberOfLinks];
        unsigned char lut[maxNumberOfNeurons * lutSize];
    };

    struct RootMaterial
    {
        unsigned char lut[maxNumberOfNeurons * lutSize];
        unsigned char start[maxNumberOfNeurons];
        unsigned long long wire[numberOfLinks];
    };
    static_assert(sizeof(RootMaterial)
            == maxNumberOfNeurons * lutSize + maxNumberOfNeurons + numberOfLinks * sizeof(unsigned long long),
        "RootMaterial must be padding-free");
    static_assert(sizeof(RootMaterial) % 64 == 0, "root-material draw must be 64-byte aligned for random2");

    static constexpr unsigned long long mutationSeedCount = numberOfMutations * MAX_CHANGES_PER_STEP;
    static constexpr unsigned long long mutationSeedPaddedCount =
        ((mutationSeedCount * sizeof(unsigned long long) + 63) / 64) * 64 / sizeof(unsigned long long);

    // Global control (self-clock) and graded output neuron: from the digest, shared by every identity.
    unsigned int controlIndex;
    unsigned int outputIndex;
    unsigned char targetOutputs[sequenceLength];

    // Working state the walk mutates and scores.
    unsigned char curInitial[maxNumberOfNeurons];
    unsigned int neighborIndices[numberOfLinks];
    unsigned char curLut[maxNumberOfNeurons * lutSize];

    unsigned char prevInitial[maxNumberOfNeurons];
    unsigned int prevNeighborIndices[numberOfLinks];
    unsigned char prevLut[maxNumberOfNeurons * lutSize];
    unsigned char bestInitial[maxNumberOfNeurons];
    unsigned int bestNeighborIndices[numberOfLinks];
    unsigned char bestLut[maxNumberOfNeurons * lutSize];

    unsigned char neuronOut[maxNumberOfNeurons];
    unsigned char neuronPrev[maxNumberOfNeurons];

    unsigned long long shift = 0;
    unsigned long long shiftLimit = shiftCap;
    Rating parentRating = { Rating::INVALID_ERROR, 0 };

    RootMaterial rootMaterial;
    unsigned long long mutationSeed[mutationSeedPaddedCount];

    void initMemory()
    {
        // The outer ScoreEngine::initMemory() already zeroes this whole struct via setMem(); nothing
        // further to do (no owned heap allocations -- the pool stays outside, see the file header).
    }

    // The network is derived, so only the target output column of each data row is read here.
    bool loadTaskFromMemory(const unsigned char* topoBlock, const unsigned char* dataBlock)
    {
        (void)topoBlock;

        const unsigned long long inBytes = score_task_file::packedBytes(numberOfInputNeurons);
        const unsigned long long outBytes = score_task_file::packedBytes(numberOfOutputNeurons);
        const unsigned long long rowBytes = inBytes + outBytes;
        for (unsigned long long t = 0; t < sequenceLength; ++t)
        {
            unsigned char outTrit[numberOfOutputNeurons];
            if (!score_task_file::unpackTrits(dataBlock + t * rowBytes + inBytes, numberOfOutputNeurons, outTrit))
            {
                return false;
            }
            targetOutputs[t] = outTrit[0];
        }
        return true;
    }

    void deriveControlOutput(const unsigned char* digest, const unsigned char* pool)
    {
        unsigned char seedHash[32];
        KangarooTwelve(digest, 32, seedHash, 32);
        unsigned long long material[8];
        unsigned char seedCopy[32];
        copyMem(seedCopy, seedHash, 32);
        random2(seedCopy, pool, (unsigned char*)material, sizeof(material));
        controlIndex = (unsigned int)(material[0] % populationThreshold);
        unsigned int output = (unsigned int)(material[1] % populationThreshold);
        if (output == controlIndex)
        {
            output = (unsigned int)((output + 1) % populationThreshold);
        }
        outputIndex = output;
    }

    // Autonomous rollout from the start state; the control neuron gates a graded emit, timeout at maxNumberOfTicks.
    unsigned int score()
    {
        for (unsigned long long n = 0; n < populationThreshold; ++n)
        {
            neuronOut[n] = curInitial[n];
        }

        unsigned int failures = 0;
        unsigned long long counter = 0;
        unsigned long long ticks = 0;
        while (counter < shift + windowWidth)
        {
            if (++ticks >= maxNumberOfTicks)
            {
                return INFINITE_ERROR;
            }

            copyMem(neuronPrev, neuronOut, sizeof(neuronPrev));
            for (unsigned long long n = 0; n < populationThreshold; ++n)
            {
                const unsigned long long t0 = neuronPrev[neighborIndices[n * numberOfNeighbors + 0]];
                const unsigned long long t1 = neuronPrev[neighborIndices[n * numberOfNeighbors + 1]];
                const unsigned long long t2 = neuronPrev[neighborIndices[n * numberOfNeighbors + 2]];
                neuronOut[n] = curLut[n * lutSize + (t0 + 3 * t1 + 9 * t2)];
            }

            if (neuronOut[controlIndex] != TRIT_UNKNOWN)
            {
                if (counter >= shift && neuronOut[outputIndex] != targetOutputs[counter])
                {
                    failures++;
                }
                counter++;
            }
        }
        return failures;
    }

    void mutateStartState(unsigned long long seed)
    {
        const unsigned long long delta = seed & 1ULL;
        const unsigned long long n = (seed >> 1) % populationThreshold;
        curInitial[n] = (unsigned char)((curInitial[n] + 1 + delta) % 3);
    }

    void mutateWiring(unsigned long long seed)
    {
        const unsigned long long flatSlot = seed % numberOfLinks;
        unsigned int target = (unsigned int)((seed / numberOfLinks) % populationThreshold);
        const unsigned int previous = neighborIndices[flatSlot];
        while (target == previous)
        {
            target = (unsigned int)((target + 1) % populationThreshold);
        }
        neighborIndices[flatSlot] = target;
    }

    void mutateLut(unsigned long long seed)
    {
        const unsigned long long delta = seed & 1ULL;
        const unsigned long long flatIdx = (seed >> 1) % (maxNumberOfNeurons * lutSize);
        curLut[flatIdx] = (unsigned char)((curLut[flatIdx] + 1 + delta) % 3);
    }

    void mutate(unsigned char mode, unsigned long long seed)
    {
        if (mode == BPP9000_MODE_START)
        {
            mutateStartState(seed);
        }
        else if (mode == BPP9000_MODE_WIRING)
        {
            mutateWiring(seed);
        }
        else if (mode == BPP9000_MODE_LUT)
        {
            mutateLut(seed);
        }
    }

    void deriveRootMaterial(const unsigned char* seed, const unsigned char* pool)
    {
        unsigned char rootHash[32];
        KangarooTwelve(seed, 32, rootHash, 32);
        random2(rootHash, pool, (unsigned char*)&rootMaterial, sizeof(rootMaterial));
    }

    void deriveMutationSeeds(const unsigned char* publicKey, const unsigned char* nonce,
        const unsigned char* anchorTickDigest, const unsigned char* pool)
    {
        unsigned char searchHash[32];
        unsigned char combined[96];
        copyMem(combined, publicKey, 32);
        copyMem(combined + 32, nonce, 32);
        combined[32] = 0;
        combined[33] = 0;
        combined[34] = 0;
        unsigned int combinedSize = 64;
        if (anchorTickDigest != nullptr)
        {
            copyMem(combined + 64, anchorTickDigest, 32);
            combinedSize = 96;
        }
        KangarooTwelve(combined, combinedSize, searchHash, 32);
        random2(searchHash, pool, (unsigned char*)&mutationSeed, sizeof(mutationSeed));
    }

    void applyRootMaterial()
    {
        for (unsigned long long i = 0; i < maxNumberOfNeurons * lutSize; ++i)
        {
            curLut[i] = (unsigned char)(rootMaterial.lut[i] % 3);
        }
        for (unsigned long long n = 0; n < populationThreshold; ++n)
        {
            curInitial[n] = (unsigned char)(rootMaterial.start[n] % 3);
        }
        for (unsigned long long i = 0; i < numberOfLinks; ++i)
        {
            neighborIndices[i] = (unsigned int)(rootMaterial.wire[i] % populationThreshold);
        }
    }

    void loadAnn(const ANN& ann)
    {
        copyMem(curInitial, ann.initialNeuronValues, sizeof(curInitial));
        copyMem(neighborIndices, ann.neighbor, sizeof(neighborIndices));
        copyMem(curLut, ann.lut, sizeof(curLut));
    }

    void snapshotPrev()
    {
        copyMem(prevInitial, curInitial, sizeof(prevInitial));
        copyMem(prevNeighborIndices, neighborIndices, sizeof(prevNeighborIndices));
        copyMem(prevLut, curLut, sizeof(prevLut));
    }

    void rollbackPrev()
    {
        copyMem(curInitial, prevInitial, sizeof(curInitial));
        copyMem(neighborIndices, prevNeighborIndices, sizeof(neighborIndices));
        copyMem(curLut, prevLut, sizeof(curLut));
    }

    void snapshotBest()
    {
        copyMem(bestInitial, curInitial, sizeof(bestInitial));
        copyMem(bestNeighborIndices, neighborIndices, sizeof(bestNeighborIndices));
        copyMem(bestLut, curLut, sizeof(bestLut));
    }

    static unsigned int changesPerStep(const unsigned char* nonce)
    {
        return nonce[1] & 0x0F;
    }

    static unsigned char modeOf(const unsigned char* nonce)
    {
        return (unsigned char)((nonce[1] >> 4) & 0x03);
    }

    // The canonical ant-colony nonce rule (matches qubic/core's isCanonicalNonceCommon +
    // isCanonicalAntNonce exactly): algo id, L in [1, MAX_CHANGES_PER_STEP], mode == WIRING, the top
    // two bits of nonce[1] clear, and K <= numberOfMutations.
    static bool isCanonicalAntNonce(const unsigned char* nonce)
    {
        if (getAlgoType(nonce) != AlgoType::Bpp9000)
        {
            return false;
        }
        const unsigned int L = nonce[1] & 0x0F;
        const unsigned char mode = (unsigned char)((nonce[1] >> 4) & 0x03);
        if (L < 1 || L > MAX_CHANGES_PER_STEP || mode != BPP9000_MODE_WIRING || (nonce[1] & 0xC0) != 0)
        {
            return false;
        }
        return (unsigned long long)nonce[2] <= numberOfMutations;
    }

    score_engine::Rating advanceShift()
    {
        for (;;)
        {
            const unsigned int frameError = score();
            if (frameError > advanceThreshold)
            {
                return score_engine::Rating{ frameError, (unsigned int)shift };
            }
            if (shift >= shiftLimit)
            {
                return score_engine::Rating{ frameError, (unsigned int)shift };
            }
            shift++;
        }
    }

    score_engine::Rating computeScoreFromCurrent(unsigned int L, unsigned long long K, unsigned char mode)
    {
        score_engine::Rating cur = advanceShift();
        score_engine::Rating best = cur;
        parentRating = cur;
        snapshotBest();

        for (unsigned long long s = 0; s < numberOfMutations; ++s)
        {
            snapshotPrev();
            const unsigned long long prevShift = shift;

            for (unsigned int i = 0; i < L; ++i)
            {
                mutate(mode, mutationSeed[s * MAX_CHANGES_PER_STEP + i]);
            }

            const score_engine::Rating r = advanceShift();

            if (s < K)
            {
                if (r.isValid() && r.errorWorseOrEqual(cur))
                {
                    cur = r;
                }
                else
                {
                    rollbackPrev();
                    shift = prevShift;
                }
            }
            else
            {
                if (r.isValid() && r.isNotWorseThan(cur))
                {
                    cur = r;
                }
                else
                {
                    rollbackPrev();
                    shift = prevShift;
                }

                if (cur.isValid() && cur.isNotWorseThan(best))
                {
                    best = cur;
                    snapshotBest();
                }
            }
        }

        shift = best.shift;
        return best;
    }

    score_engine::Rating computeScoreFromParentShift(unsigned long long parentShift, unsigned long long limit,
        unsigned int L, unsigned long long K, unsigned char mode)
    {
        parentRating = score_engine::Rating::worst();
        if (limit > shiftCap || parentShift > limit)
        {
            return score_engine::Rating::worst();
        }
        shiftLimit = limit;
        shift = parentShift;
        return computeScoreFromCurrent(L, K, mode);
    }

    // Derive this identity's virtual-root network directly into `out` (deriveRootMaterial +
    // applyRootMaterial, then copied out) -- equivalent to upstream's deriveRootANN.
    void deriveRootANN(const unsigned char* publicKey, const unsigned char* pool, ANN& out)
    {
        deriveRootMaterial(publicKey, pool);
        applyRootMaterial();
        copyMem(out.initialNeuronValues, curInitial, sizeof(curInitial));
        copyMem(out.neighbor, neighborIndices, sizeof(neighborIndices));
        copyMem(out.lut, curLut, sizeof(curLut));
    }

    void getBestANN(ANN& out)
    {
        copyMem(out.initialNeuronValues, bestInitial, sizeof(bestInitial));
        copyMem(out.neighbor, bestNeighborIndices, sizeof(bestNeighborIndices));
        copyMem(out.lut, bestLut, sizeof(bestLut));
    }

    // Ant colony entry point used by cpp/score.hpp's computeAntChildScore. parentShift is always 0
    // here: this build is root-only (protocol v2) and the root's shift is 0 by definition. A future
    // depth>0/v3 upgrade would need to carry the parent's own shift alongside its ANN to pass a real
    // parentShift through -- deferred, matching the existing root-only architecture decision.
    unsigned int computeScoreFromParent(const ANN& parentAnn, const unsigned char* publicKey,
        const unsigned char* nonce, const unsigned char* anchorTickDigest, const unsigned char* pool)
    {
        if (!isCanonicalAntNonce(nonce))
        {
            return INVALID_SCORE_VALUE;
        }
        loadAnn(parentAnn);
        deriveMutationSeeds(publicKey, nonce, anchorTickDigest, pool);

        const unsigned int L = changesPerStep(nonce);
        const unsigned long long K = nonce[2];
        const unsigned char mode = modeOf(nonce);

        const score_engine::Rating r = computeScoreFromParentShift(0, shiftCap, L, K, mode);
        return r.isValid() ? r.error : INVALID_SCORE_VALUE;
    }

    // Standalone path (no ant-colony parent): root from the pubkey, same walk. Kept for API parity
    // with the engine wrapper's computeScore() call; the live network no longer accepts standalone
    // bpp9000 submits (ant-colony only, EP>=228), so this path is not exercised by the pool.
    unsigned int computeScore(const unsigned char* publicKey, const unsigned char* nonce, const unsigned char* pool)
    {
        const unsigned int L = changesPerStep(nonce);
        const unsigned char mode = modeOf(nonce);

        deriveRootMaterial(publicKey, pool);
        deriveMutationSeeds(publicKey, nonce, nullptr, pool);
        applyRootMaterial();

        shift = 0;
        const score_engine::Rating r = computeScoreFromCurrent(L, 0, mode);
        return r.isValid() ? r.error : INFINITE_ERROR;
    }

    void getLastOutput(unsigned char* out, unsigned int outSize) const
    {
        // Best-effort: the "last output" is the graded output neuron's value from the best network's
        // final tick. Not consumed by the ant-colony submit-verification path; kept only so callers
        // that read it (dashboards) get a defined, non-garbage value instead of needing special-casing.
        setMem(out, outSize, 0);
        if (outSize > 0)
        {
            out[0] = bestInitial[outputIndex % maxNumberOfNeurons];
        }
    }
};

}
