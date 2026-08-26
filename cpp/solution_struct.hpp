#pragma once
#include <iostream>
#include <vector>
#include <mutex>
#include <cstring>
#include <string>

using namespace std;
struct Solution
{
    char miningSeed[64];
    char nonce[64];
    char computorId[60];
    // Ant colony: the tick whose digest seeds this child's mutation walk. Scoring is bound to it, so
    // it travels with the solution from the worker all the way to the verify thread.
    char anchorDigest[64];
    unsigned int anchorTick;
    // (ANT_ROOT_TICK, ANT_ROOT_INDEX_IN_TICK) means a depth-1 child of the identity's virtual root.
    unsigned int parentTick;
    unsigned int parentSolutionIndexInTick;
    string md5Hash;

    Solution(const char *miningSeed, const char *nonce, const char *computorId, string md5Hash,
             const char *anchorDigest, unsigned int anchorTick,
             unsigned int parentTick, unsigned int parentSolutionIndexInTick)
    {
        memcpy(this->miningSeed, miningSeed, 64);
        memcpy(this->nonce, nonce, 64);
        memcpy(this->computorId, computorId, 60);
        memcpy(this->anchorDigest, anchorDigest, 64);

        this->anchorTick = anchorTick;
        this->parentTick = parentTick;
        this->parentSolutionIndexInTick = parentSolutionIndexInTick;
        this->md5Hash = md5Hash;
    }
};

struct SolutionQueue
{
private:
    std::mutex mutex_;
    vector<Solution> solutions;

public:
    void addSolution(Solution solution)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        solutions.push_back(solution);
    }

    Solution getSolution()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        Solution solution = solutions.back();
        solutions.pop_back();
        return solution;
    }

    bool hasSolution()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        return !solutions.empty();
    }

    void clear()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        solutions.clear();
    }

    int size()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        return solutions.size();
    }

    void print()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        for (auto &solution : solutions)
        {
            cout << "Solution: " << solution.miningSeed << " " << solution.nonce << " " << solution.computorId << endl;
        }
    }
};
