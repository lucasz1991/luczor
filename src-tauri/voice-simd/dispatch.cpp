// Compiled without an AVX target. Call the original ggml routines on older
// CPUs and whenever the OS has not enabled the extended register state.
#include "ggml-cpu/vec.h"
#include "ggml-cpu/quants.h"
#include <cstdlib>
#ifdef _MSC_VER
#include <intrin.h>
#else
#include <cpuid.h>
#endif

static bool supports_avx2() {
    // Opt-out for diagnostics, never an override of feature detection.
    if (std::getenv("LUCZOR_WHISPER_PORTABLE")) return false;
    constexpr unsigned required = (1u<<12) | (1u<<27) | (1u<<28) | (1u<<29); // FMA, OSXSAVE, AVX, F16C
#ifdef _MSC_VER
    int regs[4]{};
    __cpuid(regs, 0);
    if (regs[0] < 7) return false;
    __cpuidex(regs, 1, 0);
    if ((static_cast<unsigned>(regs[2]) & required) != required || (_xgetbv(0) & 6) != 6) return false;
    __cpuidex(regs, 7, 0);
    // MSVC /arch:AVX2 may also emit BMI1/BMI2 instructions.
    constexpr unsigned extensions = (1u<<3) | (1u<<5) | (1u<<8);
    return (static_cast<unsigned>(regs[1]) & extensions) == extensions;
#else
    unsigned a,b,c,d;
    if (!__get_cpuid(1, &a, &b, &c, &d) || (c & required) != required) return false;
    __asm__ volatile ("xgetbv" : "=a"(a), "=d"(d) : "c"(0));
    if ((a & 6) != 6) return false;
    return __get_cpuid_count(7, 0, &a, &b, &c, &d) && (b & (1u<<5));
#endif
}

static bool accelerated() {
    static const bool enabled = supports_avx2();
    return enabled;
}

#define DOT(fn, type) \
    extern "C" decltype(fn) avx2_##fn; \
    extern "C" void luczor_##fn(int n, float *s, size_t bs, type *x, size_t bx, type *y, size_t by, int nrc) { \
        (accelerated() ? avx2_##fn : fn)(n,s,bs,x,bx,y,by,nrc); \
    }

DOT(ggml_vec_dot_f16, ggml_fp16_t)
DOT(ggml_vec_dot_f32, const float)
DOT(ggml_vec_dot_q4_0_q8_0, const void)
DOT(ggml_vec_dot_q4_1_q8_1, const void)
DOT(ggml_vec_dot_q5_0_q8_0, const void)
DOT(ggml_vec_dot_q5_1_q8_1, const void)

#define QUANT(fn) \
    extern "C" decltype(fn) avx2_##fn; \
    extern "C" void luczor_##fn(const float *x, void *y, int64_t k) { \
        (accelerated() ? avx2_##fn : fn)(x,y,k); \
    }

QUANT(quantize_row_q8_0)
QUANT(quantize_row_q8_1)
