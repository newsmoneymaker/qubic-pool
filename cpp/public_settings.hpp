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

// bpp9000 is the active mining algorithm.
static constexpr unsigned char BPP9000_TOPOLOGY_HASH[32] =
    {0x13, 0xe9, 0x9d, 0x5b, 0x2f, 0xca, 0x56, 0xaa, 0x78, 0x9c, 0xb9, 0x59, 0x57, 0x5f, 0x48, 0x39,
     0x2f, 0x1a, 0x44, 0x90, 0x9a, 0x8e, 0xaf, 0x27, 0xf2, 0xde, 0x8f, 0x8d, 0x74, 0xb0, 0x7a, 0x6b};
static constexpr unsigned char BPP9000_DATA_HASH[32] =
    {0x97, 0x9c, 0xdc, 0x22, 0x47, 0xd2, 0xca, 0x4e, 0xd3, 0xd6, 0x14, 0xbf, 0x27, 0x89, 0x63, 0x84,
     0xcb, 0x1c, 0x9c, 0x3d, 0x80, 0x4a, 0xf6, 0xed, 0xe6, 0xb5, 0x9f, 0xc5, 0x2c, 0x0e, 0x3d, 0xfa};
static constexpr unsigned long long BPP9000_NUMBER_OF_INPUT_NEURONS = 18;
static constexpr unsigned long long BPP9000_NUMBER_OF_OUTPUT_NEURONS = 1;
static constexpr unsigned long long BPP9000_SEQUENCE_LENGTH = 24 * 365;
static constexpr unsigned long long BPP9000_WINDOW_WIDTH = 24 * 28;
static constexpr unsigned long long BPP9000_MAX_NUMBER_OF_TICKS = 100000;
static constexpr unsigned long long BPP9000_NUMBER_OF_NEIGHBORS = 3;
static constexpr unsigned long long BPP9000_POPULATION_THRESHOLD = 64;
static constexpr unsigned long long BPP9000_NUMBER_OF_MUTATIONS = 100;
static constexpr unsigned long long BPP9000_NUMBER_OF_WINDOWS = BPP9000_SEQUENCE_LENGTH - BPP9000_WINDOW_WIDTH;
static constexpr unsigned int BPP9000_SOLUTION_THRESHOLD_DEFAULT = 4000;

// Ant colony fallbacks. The live values come from RESPOND_ANT_EPOCH_CONTEXT; these only cover the
// window before the first successful epoch-context fetch.
static constexpr unsigned int ANT_PUBLISH_WINDOW_TICKS = 15000;
static constexpr unsigned int ANT_MAX_CHILDREN_PER_PARENT = 0;

static constexpr long long NEURON_VALUE_LIMIT = 1LL;
