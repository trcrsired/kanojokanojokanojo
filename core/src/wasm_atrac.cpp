// C ABI wrapper around UMDPlay's native ATRAC3+ decoder for the wasm module.
#include "atrac3p_decoder.h"

#include <cstdint>
#include <cstdlib>
#include <vector>

using umdplay::Atrac3PlusDecoder;

namespace {
Atrac3PlusDecoder* g_decoder = nullptr;
std::vector<int16_t> g_pcm;
}

extern "C" {

int knj_atrac_init(int channels) {
    if (!g_decoder) g_decoder = new Atrac3PlusDecoder();
    return g_decoder->init(channels) ? 1 : 0;
}

void knj_atrac_reset() {
    if (g_decoder) g_decoder->reset();
}

// Decode one ATRAC3+ access unit (sync header already stripped). Returns
// samples per channel written to `out`, or 0 / negative on failure.
int knj_atrac_decode(const uint8_t* data, int size, int16_t* out, int max_samples) {
    if (!g_decoder || !out || max_samples <= 0) return -1;
    g_pcm.clear();
    const int rc = g_decoder->decode(data, static_cast<size_t>(size), g_pcm);
    if (rc <= 0) return rc;
    int n = static_cast<int>(g_pcm.size());
    if (n > max_samples) n = max_samples;
    for (int i = 0; i < n; ++i) out[i] = g_pcm[static_cast<size_t>(i)];
    return n / 2;
}

}
