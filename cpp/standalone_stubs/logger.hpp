#pragma once
// Stand-in for cpp/logger.hpp (which needs a real N-API env) for standalone (non-addon) command-line
// tools. Put this directory first on the include path so "#include "logger.hpp"" resolves here
// instead of the real one.
#include <string>
#include <iostream>

inline void log(const std::string &type, const std::string &msg)
{
    std::cerr << "[" << type << "] " << msg << std::endl;
}
