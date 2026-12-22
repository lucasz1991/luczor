# whisper-rs-sys forwards CMAKE_* variables to the pinned whisper.cpp build.
# Keep the normal ggml archive and its portable entry points. Build the two
# arithmetic translation units a second time for capable x86-64 machines.
include_guard(GLOBAL)
if(NOT PROJECT_NAME STREQUAL "whisper.cpp" OR CMAKE_VERSION VERSION_LESS 3.19 OR
   NOT CMAKE_SYSTEM_PROCESSOR MATCHES "^(AMD64|amd64|x86_64|X86_64)$" OR APPLE)
  return()
endif()

function(luczor_voice_dispatch)
  if(NOT TARGET ggml-cpu OR GGML_NATIVE OR GGML_AVX2 OR GGML_BACKEND_DL)
    return()
  endif()
  get_target_property(src ggml-cpu SOURCE_DIR)
  set(cpu "${src}/ggml-cpu")
  set(dir "${CMAKE_CURRENT_BINARY_DIR}/luczor-voice")
  file(MAKE_DIRECTORY "${dir}")

  # Only the selected dot products get runtime dispatch. Rename all exports
  # of the additional objects so there is no replacement of baseline symbols.
  set(redirect)
  foreach(name ggml_vec_dot_f16 ggml_vec_dot_f32 ggml_vec_dot_q5_1_q8_1 ggml_vec_dot_q5_0_q8_0
               ggml_vec_dot_q4_0_q8_0 ggml_vec_dot_q4_1_q8_1 quantize_row_q8_0 quantize_row_q8_1)
    list(APPEND redirect "${name}=luczor_${name}")
  endforeach()
  set_property(SOURCE "${cpu}/ggml-cpu.c" "${cpu}/ops.cpp" TARGET_DIRECTORY ggml-cpu
               APPEND PROPERTY COMPILE_DEFINITIONS ${redirect})

  foreach(unit arch/x86/quants.c vec.cpp)
    get_filename_component(base "${unit}" NAME)
    set(file "${dir}/avx2-${base}")
    set(defines "")
    file(STRINGS "${cpu}/${unit}" exports REGEX "^(void|ggml_float|ggml_fp16_t) [a-zA-Z0-9_]+[(\\[]")
    foreach(line IN LISTS exports)
      string(REGEX MATCH "^[^ ]+ ([a-zA-Z0-9_]+)" match "${line}")
      string(APPEND defines "#define ${CMAKE_MATCH_1} avx2_${CMAKE_MATCH_1}\n")
    endforeach()
    file(WRITE "${file}" "${defines}#include \"${cpu}/${unit}\"\n")
    if(MSVC)
      set(flags /arch:AVX2)
    else()
      set(flags -mavx2 -mfma -mf16c)
    endif()
    set_source_files_properties("${file}" TARGET_DIRECTORY ggml-cpu PROPERTIES
      COMPILE_OPTIONS "${flags}" COMPILE_DEFINITIONS "GGML_AVX2;GGML_FMA;GGML_F16C")
    target_sources(ggml-cpu PRIVATE "${file}")
  endforeach()
  target_sources(ggml-cpu PRIVATE "${CMAKE_CURRENT_FUNCTION_LIST_DIR}/dispatch.cpp")
  message(STATUS "Luczor Whisper: portable + runtime-selected AVX2 kernels")
endfunction()
cmake_language(DEFER CALL luczor_voice_dispatch)
