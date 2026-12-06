cmake_minimum_required(VERSION 3.24)
# Qualification-only target libraries; no install, target execution or tests.
if(CMAKE_CROSSCOMPILING_EMULATOR)
  message(FATAL_ERROR "Do not execute WASI configure probes")
endif()
if(CMAKE_TRY_COMPILE_TARGET_TYPE STREQUAL "STATIC_LIBRARY")
  message(FATAL_ERROR "Dependency feature checks must link, not archive-only")
endif()
project(codant_wasi_git_dependencies LANGUAGES C)
if(NOT CMAKE_CROSSCOMPILING OR NOT CMAKE_SYSTEM_NAME STREQUAL "WASI"
   OR NOT CMAKE_C_COMPILER_ID STREQUAL "Clang"
   OR NOT CMAKE_C_COMPILER_TARGET STREQUAL "wasm32-wasip1")
  message(FATAL_ERROR "Use wasi-sdk 34 share/cmake/wasi-sdk-p1.cmake")
endif()
if(CMAKE_CROSSCOMPILING_EMULATOR OR CMAKE_TRY_COMPILE_TARGET_TYPE STREQUAL "STATIC_LIBRARY")
  message(FATAL_ERROR "Target execution and archive-only feature checks are forbidden")
endif()
get_filename_component(FIXTURE_ROOT "${CMAKE_CURRENT_LIST_DIR}/../.." REALPATH)
set(ZLIB_SOURCE "${FIXTURE_ROOT}/zlib-1.3.2")
set(ICONV_SOURCE "${FIXTURE_ROOT}/libiconv-1.19")
set(PREFIX "${CMAKE_BINARY_DIR}/prefix")
file(MAKE_DIRECTORY "${PREFIX}/include" "${PREFIX}/lib" "${CMAKE_BINARY_DIR}/iconv-config")
foreach(_source "${ZLIB_SOURCE}/zlib.h" "${ICONV_SOURCE}/lib/iconv.c")
  if(NOT EXISTS "${_source}")
    message(FATAL_ERROR "Missing verified source: ${_source}")
  endif()
endforeach()

# Compile/link ONLY. These references ensure the selected SDK actually supplies
# libc locale/wchar functions; a missing function is a real qualification error.
include(CheckCSourceCompiles)
check_c_source_compiles([=[
#include <errno.h>
#include <langinfo.h>
#include <locale.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>
#if !defined(__wasi__) || !defined(__wasm32__)
#error Expected wasm32 WASI
#endif
#if __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error The fixed target must be little endian
#endif
#ifndef EILSEQ
#error SDK must define EILSEQ
#endif
_Static_assert(sizeof(void *) == 4, "wasm32 pointers");
_Static_assert(sizeof(wchar_t) == 4, "WASI wchar_t");
int main(int argc, char **argv) {
  mbstate_t state = {0}; wchar_t wide = 0; char bytes[32] = {0};
  size_t count = mbrtowc(&wide, argv[0], (size_t)argc, &state);
  count += wcrtomb(bytes, wide, &state);
  count += (size_t)mbsinit(&state);
  count += strlen(nl_langinfo(CODESET));
  count += (setlocale(LC_CTYPE, 0) != 0);
  return (int)count + (EILSEQ == 0);
}
]=] CODANT_WASI_LIBC_ICONV_PREREQUISITES)
if(NOT CODANT_WASI_LIBC_ICONV_PREREQUISITES)
  message(FATAL_ERROR "WASI libc prerequisites did not compile/link; no substitute is permitted")
endif()

# Reuse unmodified zlib's complete source list and compile/link-only checks.
set(ZLIB_BUILD_TESTING OFF CACHE BOOL "No tests or example executables" FORCE)
set(ZLIB_BUILD_SHARED OFF CACHE BOOL "Static guest library" FORCE)
set(ZLIB_BUILD_STATIC ON CACHE BOOL "Static guest library" FORCE)
set(ZLIB_INSTALL OFF CACHE BOOL "No install scripts" FORCE)
set(ZLIB_PREFIX OFF CACHE BOOL "Original public zlib API" FORCE)
add_subdirectory("${ZLIB_SOURCE}" "${CMAKE_BINARY_DIR}/zlib")
set_target_properties(zlibstatic PROPERTIES
  ARCHIVE_OUTPUT_DIRECTORY "${PREFIX}/lib" OUTPUT_NAME z)
configure_file("${ZLIB_SOURCE}/zlib.h" "${PREFIX}/include/zlib.h" COPYONLY)
configure_file("${CMAKE_BINARY_DIR}/zlib/zconf.h" "${PREFIX}/include/zconf.h" COPYONLY)

# Preserve the release templates, changing only target configuration values.
# ENABLE_EXTRA retains ALL platform-specific and extra encoding tables.
file(READ "${ICONV_SOURCE}/lib/config.h.in" _config)
foreach(_macro ENABLE_EXTRA HAVE_LANGINFO_CODESET HAVE_MBRTOWC HAVE_WCRTOMB
               HAVE_SETLOCALE HAVE_STDDEF_H HAVE_STDLIB_H HAVE_STRING_H WORDS_LITTLEENDIAN)
  if(NOT _config MATCHES "#undef ${_macro}([\r\n]|$)")
    message(FATAL_ERROR "libiconv 1.19 config template drift: ${_macro}")
  endif()
  string(REPLACE "#undef ${_macro}" "#define ${_macro} 1" _config "${_config}")
endforeach()
string(APPEND _config "\n/* configure.ac AC_CHECK_FUNCS and loop_wchar.h require this. */\n#define HAVE_MBSINIT 1\n")
file(WRITE "${CMAKE_BINARY_DIR}/iconv-config/config.h" "${_config}")

set(DLL_VARIABLE "")
set(ICONV_CONST "")
set(USE_MBSTATE_T 1)
set(BROKEN_WCHAR_H 0)
file(READ "${ICONV_SOURCE}/include/iconv.h.in" _iconv_header)
# EILSEQ is required from the verified target errno.h, not invented by this port.
string(REPLACE "#define EILSEQ @EILSEQ@"
  "#error WASI SDK errno.h must define EILSEQ" _iconv_header "${_iconv_header}")
string(CONFIGURE "${_iconv_header}" _iconv_header @ONLY)
if(_iconv_header MATCHES "@[A-Za-z_]+@")
  message(FATAL_ERROR "Unconfigured libiconv public header")
endif()
file(WRITE "${PREFIX}/include/iconv.h" "${_iconv_header}")
configure_file("${ICONV_SOURCE}/libcharset/include/localcharset.h.in"
  "${PREFIX}/include/localcharset.h" COPYONLY)

# Exact upstream lib/Makefile.in SOURCES; compat.c is upstream ABI compatibility.
# Release tarball contains aliases/flags/transliteration generated tables, so
# no target generator or shell configure/build script is run.
add_library(iconv STATIC
  "${ICONV_SOURCE}/lib/iconv.c"
  "${ICONV_SOURCE}/libcharset/lib/localcharset.c"
  "${ICONV_SOURCE}/lib/compat.c")
target_include_directories(iconv PUBLIC "${PREFIX}/include"
  PRIVATE "${CMAKE_BINARY_DIR}/iconv-config" "${ICONV_SOURCE}/lib")
target_compile_definitions(iconv PRIVATE BUILDING_LIBICONV BUILDING_LIBCHARSET)
set_target_properties(iconv PROPERTIES C_STANDARD 11 C_STANDARD_REQUIRED YES
  ARCHIVE_OUTPUT_DIRECTORY "${PREFIX}/lib" OUTPUT_NAME iconv)
foreach(_target iconv zlibstatic)
  target_compile_options(${_target} PRIVATE -ffunction-sections -fdata-sections)
endforeach()
file(WRITE "${CMAKE_BINARY_DIR}/git-dependencies.cmake"
  "set(CODANT_WASI_DEPENDENCY_ROOT \"${PREFIX}\" CACHE PATH \"\")\n"
  "set(ZLIB_INCLUDE_DIR \"${PREFIX}/include\" CACHE PATH \"\")\n"
  "set(ZLIB_LIBRARY \"${PREFIX}/lib/libz.a\" CACHE FILEPATH \"\")\n"
  "set(Iconv_INCLUDE_DIR \"${PREFIX}/include\" CACHE PATH \"\")\n"
  "set(Iconv_LIBRARY \"${PREFIX}/lib/libiconv.a\" CACHE FILEPATH \"\")\n"
  "set(Iconv_IS_BUILT_IN FALSE CACHE BOOL \"\")\n"
  "set(CODANT_WASI_ICONV_OMITS_BOM OFF CACHE BOOL \"libiconv 1.19 utf16.h\")\n")
message(STATUS "Guest-only dependencies will be in ${PREFIX}; do not run generated WASM checks")
