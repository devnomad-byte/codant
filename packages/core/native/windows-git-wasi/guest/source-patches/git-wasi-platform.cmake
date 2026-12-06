# Qualification only: fixed Git 2.55.0 with wasi-sdk 34 / wasm32-wasip1.
# The host supplies already-built target dependencies. This file never downloads,
# executes a guest, registers a test, or supplies missing POSIX implementations.
if(NOT CMAKE_CROSSCOMPILING OR NOT CMAKE_SYSTEM_NAME STREQUAL "WASI"
	OR NOT CMAKE_C_COMPILER_ID STREQUAL "Clang"
	OR NOT CMAKE_C_COMPILER_TARGET STREQUAL "wasm32-wasip1")
	message(FATAL_ERROR "Qualification requires wasi-sdk 34 wasi-sdk-p1.cmake")
endif()
if(CMAKE_CROSSCOMPILING_EMULATOR)
	message(FATAL_ERROR "Executing WASI configure probes is not permitted")
endif()
if(NOT git_version STREQUAL "2.55.0")
	message(FATAL_ERROR "Qualification is pinned to the Git 2.55.0 archive")
endif()
if(CMAKE_TRY_COMPILE_TARGET_TYPE STREQUAL "STATIC_LIBRARY")
	message(FATAL_ERROR "Feature checks must link; archive-only probes hide missing symbols")
endif()

set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_PACKAGE ONLY)
set(CMAKE_FIND_USE_PACKAGE_REGISTRY OFF)
set(CMAKE_FIND_USE_SYSTEM_PACKAGE_REGISTRY OFF)
set(CMAKE_FIND_USE_CMAKE_ENVIRONMENT_PATH OFF)
set(CMAKE_FIND_USE_SYSTEM_ENVIRONMENT_PATH OFF)
set(BUILD_SHARED_LIBS OFF CACHE BOOL "Static WASI qualification" FORCE)
set(BUILD_TESTING OFF CACHE BOOL "No guest or upstream tests" FORCE)
set(NO_GETTEXT ON)
set(NO_PTHREADS ON)
set(NO_UNIX_SOCKETS ON)
foreach(_disabled CURL EXPAT Intl PCRE2 PkgConfig)
	set(${_disabled}_FOUND FALSE)
endforeach()

# Prevent FindZLIB/FindIconv from silently choosing the Windows host libraries.
# libiconv is required explicitly: the libc implementation is not accepted as
# proof of the GNU libiconv encoding repertoire used by Git for Windows.
if(NOT IS_ABSOLUTE "${CODANT_WASI_DEPENDENCY_ROOT}"
	OR NOT IS_DIRECTORY "${CODANT_WASI_DEPENDENCY_ROOT}")
	message(FATAL_ERROR "Set CODANT_WASI_DEPENDENCY_ROOT to the private WASI dependency prefix")
endif()
get_filename_component(_dependency_root "${CODANT_WASI_DEPENDENCY_ROOT}" REALPATH)
foreach(_entry ZLIB_INCLUDE_DIR ZLIB_LIBRARY Iconv_INCLUDE_DIR Iconv_LIBRARY)
	if(NOT IS_ABSOLUTE "${${_entry}}" OR NOT EXISTS "${${_entry}}")
		message(FATAL_ERROR "Set ${_entry} explicitly to the actual WASI dependency")
	endif()
	get_filename_component(_actual "${${_entry}}" REALPATH)
	string(FIND "${_actual}/" "${_dependency_root}/" _inside)
	if(NOT _inside EQUAL 0)
		message(FATAL_ERROR "${_entry} is outside the private WASI dependency prefix")
	endif()
endforeach()
foreach(_library ZLIB_LIBRARY Iconv_LIBRARY)
	if(NOT "${${_library}}" MATCHES "\\.a$")
		message(FATAL_ERROR "${_library} must be a target static archive")
	endif()
endforeach()
set(Iconv_IS_BUILT_IN FALSE CACHE BOOL "Use the explicit target libiconv" FORCE)
set(ZLIB_USE_STATIC_LIBS ON)
set(ZLIB_LIBRARY_RELEASE "${ZLIB_LIBRARY}" CACHE FILEPATH "Target zlib" FORCE)
set(ZLIB_LIBRARY_DEBUG "${ZLIB_LIBRARY}" CACHE FILEPATH "Target zlib" FORCE)
list(APPEND CMAKE_FIND_ROOT_PATH "${_dependency_root}")

# These are Git's existing compatibility implementations, not successful probe
# claims. They handle snprintf return conventions and directory fopen explicitly.
set(SNPRINTF_OK FALSE)
set(FREAD_READS_DIRECTORIES_NO FALSE)
# BOM behavior must be selected from the fixed libiconv source, not a try_run.
if(NOT DEFINED CODANT_WASI_ICONV_OMITS_BOM
	OR NOT "${CODANT_WASI_ICONV_OMITS_BOM}" MATCHES "^(ON|OFF)$")
	message(FATAL_ERROR "Set CODANT_WASI_ICONV_OMITS_BOM=ON/OFF from the selected libiconv source")
endif()
if(CODANT_WASI_ICONV_OMITS_BOM)
	set(ICONV_DOESNOT_OMIT_BOM FALSE)
else()
	set(ICONV_DOESNOT_OMIT_BOM TRUE)
endif()

# The guest may only create child instances through its fixed status imports.
# NO_POSIX_GOODIES uses upstream's refusal of host daemonization.
add_compile_definitions(NO_PTHREADS NO_UNIX_SOCKETS NO_MMAP NO_GETTEXT
	NATIVE_CRLF NO_POSIX_GOODIES CODANT_WASI _WASI_EMULATED_SIGNAL)
list(APPEND CMAKE_REQUIRED_DEFINITIONS -D_WASI_EMULATED_SIGNAL)
add_compile_options(-ffunction-sections -fdata-sections)
list(APPEND compat_SOURCES compat/mmap.c compat/wasi/git-child.c
	compat/wasi/git-identity.c compat/wasi/procinfo.c
	compat/wasi/path-map.c compat/wasi/path.c compat/win32/path-utils.c)

# Match the retained original commands[] entries in git.c. status shares the
# original commit source, and show shares log; their algorithms are unmodified.
# version uses the original help.c already included in libgit's LIB_OBJS.
set(CODANT_WASI_BUILTIN_SOURCES
	builtin/blame.c
	builtin/cat-file.c
	builtin/check-attr.c
	builtin/check-ignore.c
	builtin/check-ref-format.c
	builtin/commit.c
	builtin/config.c
	builtin/diff.c
	builtin/diff-files.c
	builtin/diff-index.c
	builtin/for-each-ref.c
	builtin/log.c
	builtin/ls-files.c
	builtin/ls-tree.c
	builtin/remote.c
	builtin/rev-list.c
	builtin/rev-parse.c
	builtin/symbolic-ref.c)
