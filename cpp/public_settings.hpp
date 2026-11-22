#pragma once

////////// Public Settings \\\\\\\\\\\\\\\\\\

/// Overriding for qatum settings

#define MAX_NUMBER_OF_PROCESSORS 1
#define NUMBER_OF_SOLUTION_PROCESSORS 1
#define USE_SCORE_CACHE 0

#define NUMBER_OF_TRANSACTIONS_PER_TICK 1024 // Must be 2^N

// Neuraxon is reserved and not currently minable.
static constexpr unsigned long long NEURAXON_NUMBER_OF_INPUT_NEURONS = 1;
static constexpr unsigned long long NEURAXON_NUMBER_OF_OUTPUT_NEURONS = 1;
static constexpr unsigned long long NEURAXON_NUMBER_OF_TICKS = 1;
static constexpr unsigned long long NEURAXON_NUMBER_OF_NEIGHBORS = 1;
static constexpr unsigned long long NEURAXON_POPULATION_THRESHOLD = 4;
static constexpr unsigned long long NEURAXON_NUMBER_OF_MUTATIONS = 1;
static constexpr unsigned int NEURAXON_SOLUTION_THRESHOLD_DEFAULT = 1;

// bpp9000 is the active mining algorithm. Constants below match qubic/core's current (post-EP240)
// public_settings.h BPP9000_* macros -- see [[critical-qatum-addon-old-algorithm-version]] memory for
// why these replaced the OLD self-clocking-architecture values (population=64, windowWidth=672, no
// shiftCap) this file used to carry. BPP9000_TOPOLOGY_HASH is the real, stable live-network value
// (confirmed unchanging across epochs); BPP9000_DATA_HASH is NOT checked at compile time any more --
// it changes hourly with the BTC price feed, so loadBpp9000Task() no longer hardcodes it (see q.cc);
// the TS layer's own live comparison against the node's reported hash is the real freshness gate.
static constexpr unsigned char BPP9000_TOPOLOGY_HASH[32] =
    {0x1d, 0xcc, 0x19, 0x94, 0x1b, 0xb5, 0x25, 0xe8, 0xa8, 0x1f, 0xbd, 0xac, 0x61, 0x2d, 0x3d, 0xa9,
     0x2a, 0xba, 0x06, 0xe8, 0x75, 0x3a, 0xfb, 0x29, 0x74, 0xbc, 0xbe, 0xa6, 0xa6, 0x86, 0xd5, 0xda};
static constexpr unsigned long long BPP9000_NUMBER_OF_INPUT_NEURONS = 18;
static constexpr unsigned long long BPP9000_NUMBER_OF_OUTPUT_NEURONS = 1;
static constexpr unsigned long long BPP9000_SEQUENCE_LENGTH = 24 * 365 + 24 * 7;
static constexpr unsigned long long BPP9000_WINDOW_WIDTH = 24 * 365;
static constexpr unsigned long long BPP9000_MAX_NUMBER_OF_TICKS = 100000;
static constexpr unsigned long long BPP9000_NUMBER_OF_NEIGHBORS = 3;
static constexpr unsigned long long BPP9000_POPULATION_THRESHOLD = 1024;
static constexpr unsigned long long BPP9000_NUMBER_OF_MUTATIONS = 1000;
static constexpr unsigned long long BPP9000_NUMBER_OF_WINDOWS = BPP9000_SEQUENCE_LENGTH - BPP9000_WINDOW_WIDTH;
static constexpr unsigned long long BPP9000_SHIFT_CAP = 24 * 7;
static constexpr unsigned int BPP9000_ADVANCE_THRESHOLD = 3504;
static constexpr unsigned int BPP9000_SOLUTION_THRESHOLD_DEFAULT = 4350;

// Ant colony fallbacks. The live values come from RESPOND_ANT_EPOCH_CONTEXT; these only cover the
// window before the first successful epoch-context fetch.
static constexpr unsigned int ANT_PUBLISH_WINDOW_TICKS = 15000;
static constexpr unsigned int ANT_MAX_CHILDREN_PER_PARENT = 0;

static constexpr long long NEURON_VALUE_LIMIT = 1LL;
