cmake_minimum_required(VERSION 3.25)
cmake_policy(SET CMP0141 NEW)
set(CMAKE_MSVC_DEBUG_INFORMATION_FORMAT "$<$<CONFIG:Debug,RelWithDebInfo>:Embedded>")
# A build that embeds this package owns its cache, its try_compile settings and
# the SDK (the SDK's docs/package_contract.md, "Embedded build").
if(NOT LOGONOMIC_CLI_ADDON_EMBEDDED)
    set(CMAKE_FASTBUILD_CAPTURE_SYSTEM_ENV OFF CACHE BOOL "Do not capture the configure environment" FORCE)
    list(APPEND CMAKE_TRY_COMPILE_PLATFORM_VARIABLES CMAKE_FASTBUILD_CAPTURE_SYSTEM_ENV)
endif()
if(POLICY CMP0168)
    cmake_policy(SET CMP0168 NEW)
elseif(CMAKE_GENERATOR STREQUAL "FASTBuild")
    message(FATAL_ERROR "FASTBuild package builds require direct FetchContent population (CMP0168).")
endif()

project(logonomic_cli_opencode VERSION 1.0.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
if(LOGONOMIC_CLI_ADDON_EMBEDDED)
    if(NOT TARGET logonomic_cli_addon_sdk::sdk)
        message(FATAL_ERROR "The embedding build must add the Logonomic CLI add-on SDK before this package.")
    endif()
else()
    set(LOGONOMIC_CLI_ADDON_SDK_SOURCE "" CACHE PATH "Local Logonomic CLI add-on SDK source override")
    set(LOGONOMIC_CLI_ADDON_SDK_BUILD_TESTS OFF CACHE BOOL "" FORCE)
    if(LOGONOMIC_CLI_ADDON_SDK_SOURCE)
        add_subdirectory("${LOGONOMIC_CLI_ADDON_SDK_SOURCE}" "${CMAKE_CURRENT_BINARY_DIR}/sdk")
    else()
        include(FetchContent)
        FetchContent_Declare(logonomic_sdk_source
            GIT_REPOSITORY https://github.com/Varinomics/vnm_logonomic_cli_addon.git
            GIT_TAG master
            GIT_SHALLOW TRUE
            SOURCE_SUBDIR sdk/logonomic_cli_addon_sdk)
        FetchContent_MakeAvailable(logonomic_sdk_source)
    endif()
endif()

function(opencode_target target)
    target_link_libraries(${target} PRIVATE logonomic_cli_addon_sdk::sdk)
    logonomic_cli_addon_sdk_configure_target(${target})
endfunction()

add_library(opencode_provider STATIC
    src/opencode_chat.cpp
    src/opencode_acp.cpp
    src/opencode_authoring.cpp
    src/opencode_confinement.cpp
    src/opencode_conversation.cpp
    src/opencode_conversation_legacy.cpp
    src/opencode_conversation_source.cpp
    src/opencode_conversation_tui.cpp
    src/opencode_launcher.cpp
    src/opencode_launcher_approval.cpp
    src/opencode_lifecycle.cpp
    src/opencode_wake.cpp
    src/opencode_preparation.cpp)
opencode_target(opencode_provider)
target_include_directories(opencode_provider PUBLIC src)
target_link_libraries(opencode_provider PUBLIC logonomic_cli_addon_sdk::sdk)
if(WIN32)
    target_link_libraries(opencode_provider PRIVATE ws2_32)
    if(MINGW)
        string(TOLOWER "${CMAKE_CXX_COMPILER_ARCHITECTURE_ID}" opencode_sdk_arch)
        if(opencode_sdk_arch MATCHES "^(x64|x86_64|amd64)$")
            set(opencode_sdk_arch x64)
        elseif(opencode_sdk_arch MATCHES "^(x86|i[3-6]86)$")
            set(opencode_sdk_arch x86)
        elseif(opencode_sdk_arch MATCHES "^(arm64|aarch64)$")
            set(opencode_sdk_arch arm64)
        elseif(opencode_sdk_arch MATCHES "^(arm|armv7.*)$")
            set(opencode_sdk_arch arm)
        else()
            message(FATAL_ERROR
                "Cannot select the Windows SQLite import library for target "
                "architecture '${CMAKE_CXX_COMPILER_ARCHITECTURE_ID}'.")
        endif()

        set(opencode_sdk_roots "$ENV{WindowsSdkDir}")
        foreach(opencode_registry_view IN ITEMS 64 32)
            cmake_host_system_information(RESULT opencode_sdk_root
                QUERY WINDOWS_REGISTRY
                    "HKLM/SOFTWARE/Microsoft/Windows Kits/Installed Roots"
                VALUE KitsRoot10 VIEW ${opencode_registry_view})
            list(APPEND opencode_sdk_roots "${opencode_sdk_root}")
        endforeach()
        list(REMOVE_DUPLICATES opencode_sdk_roots)
        set(opencode_sqlite_header "")
        set(opencode_sqlite_library "")
        foreach(opencode_sdk_root IN LISTS opencode_sdk_roots)
            if(NOT opencode_sdk_root)
                continue()
            endif()
            cmake_path(CONVERT "${opencode_sdk_root}" TO_CMAKE_PATH_LIST opencode_sdk_root NORMALIZE)
            file(GLOB opencode_sdk_versions RELATIVE "${opencode_sdk_root}/Include"
                "${opencode_sdk_root}/Include/*")
            list(SORT opencode_sdk_versions COMPARE NATURAL ORDER DESCENDING)
            foreach(opencode_sdk_version IN LISTS opencode_sdk_versions)
                set(opencode_sdk_include "${opencode_sdk_root}/Include/${opencode_sdk_version}/um")
                set(opencode_sdk_library
                    "${opencode_sdk_root}/Lib/${opencode_sdk_version}/um/${opencode_sdk_arch}/winsqlite3.lib")
                if(EXISTS "${opencode_sdk_include}/winsqlite/winsqlite3.h" AND
                   EXISTS "${opencode_sdk_library}")
                    set(opencode_sqlite_header "${opencode_sdk_include}/winsqlite/winsqlite3.h")
                    set(opencode_sqlite_library "${opencode_sdk_library}")
                    break()
                endif()
            endforeach()
            if(opencode_sqlite_header)
                break()
            endif()
        endforeach()
        if(NOT opencode_sqlite_header)
            message(FATAL_ERROR
                "OpenCode conversation extraction requires a Windows SDK with "
                "winsqlite/winsqlite3.h and the ${opencode_sdk_arch} winsqlite3.lib.")
        endif()

        # Keep the SDK's C API header without replacing MinGW's system headers.
        set(opencode_sqlite_include "${CMAKE_CURRENT_BINARY_DIR}/windows_sqlite/include")
        file(MAKE_DIRECTORY "${opencode_sqlite_include}/winsqlite")
        configure_file("${opencode_sqlite_header}"
            "${opencode_sqlite_include}/winsqlite/winsqlite3.h" COPYONLY)
        target_include_directories(opencode_provider PRIVATE "${opencode_sqlite_include}")
        target_link_libraries(opencode_provider PRIVATE "${opencode_sqlite_library}")
    else()
        target_link_libraries(opencode_provider PRIVATE winsqlite3)
    endif()
else()
    find_package(SQLite3 REQUIRED)
    target_link_libraries(opencode_provider PRIVATE SQLite::SQLite3)
endif()

add_executable(opencode_adapter src/adapter.cpp)
target_compile_definitions(opencode_adapter PRIVATE LOGONOMIC_CLI_ADDON_ADAPTER_VERSION="${PROJECT_VERSION}")
target_link_libraries(opencode_adapter PRIVATE opencode_provider)
opencode_target(opencode_adapter)

add_executable(opencode_helper src/opencode_helper.cpp)
opencode_target(opencode_helper)
logonomic_cli_addon_add_launch_bridge(opencode_launch_bridge)
opencode_target(opencode_launch_bridge)

logonomic_cli_addon_package_platform(OPENCODE_PLATFORM)
set(OPENCODE_EXECUTABLE_SUFFIX "${CMAKE_EXECUTABLE_SUFFIX}")
configure_file(package/logonomic-cli-addon.json.in generated/logonomic-cli-addon.json @ONLY)
logonomic_cli_addon_add_package(opencode_package logonomic.cli.opencode OPENCODE_PACKAGE_DIRECTORY
    PROJECT_LICENSE LICENSE
    ADAPTER opencode_adapter
    HELPERS opencode_helper opencode_launch_bridge
    SESSION_CHAT_ASSET assets/session_chat_native_endpoint.mjs
    INDEX_ARGUMENTS
        --third-party "assets/opencode.svg" "notices/lobe_icons_mit.txt"
            "provenance/lobe_icons.json"
        --third-party "assets/opencode-white.svg" "notices/lobe_icons_mit.txt"
            "provenance/lobe_icons.json")

# The tests belong to the package's own build. A build that embeds the package
# stages it and runs tests of its own, so nothing below is added there.
if(LOGONOMIC_CLI_ADDON_EMBEDDED)
    return()
endif()
enable_testing()
add_executable(opencode_preparation_tests tests/opencode_preparation_tests.cpp)
target_link_libraries(opencode_preparation_tests PRIVATE opencode_provider)
opencode_target(opencode_preparation_tests)
add_dependencies(opencode_preparation_tests opencode_package)
add_test(NAME opencode_preparation_tests COMMAND opencode_preparation_tests "${OPENCODE_PACKAGE_DIRECTORY}")
add_executable(opencode_acp_tests tests/opencode_acp_tests.cpp)
target_link_libraries(opencode_acp_tests PRIVATE opencode_provider)
opencode_target(opencode_acp_tests)
add_test(NAME opencode_acp_tests COMMAND opencode_acp_tests)
add_executable(opencode_lifecycle_tests tests/opencode_lifecycle_tests.cpp)
target_link_libraries(opencode_lifecycle_tests PRIVATE opencode_provider)
opencode_target(opencode_lifecycle_tests)
add_dependencies(opencode_lifecycle_tests opencode_package)
add_test(NAME opencode_lifecycle_tests COMMAND opencode_lifecycle_tests "${OPENCODE_PACKAGE_DIRECTORY}")
add_executable(opencode_launcher_tests tests/opencode_launcher_tests.cpp)
target_link_libraries(opencode_launcher_tests PRIVATE opencode_provider)
opencode_target(opencode_launcher_tests)
add_test(NAME opencode_launcher_tests COMMAND opencode_launcher_tests)
add_executable(opencode_conversation_tests
    tests/opencode_conversation_tests.cpp
    tests/opencode_conversation_tui_tests.cpp)
target_link_libraries(opencode_conversation_tests PRIVATE opencode_provider)
opencode_target(opencode_conversation_tests)
if(MINGW)
    target_include_directories(opencode_conversation_tests PRIVATE "${opencode_sqlite_include}")
elseif(NOT WIN32)
    target_link_libraries(opencode_conversation_tests PRIVATE SQLite::SQLite3)
endif()
add_dependencies(opencode_conversation_tests opencode_package)
add_test(NAME opencode_conversation_tests COMMAND opencode_conversation_tests)
add_executable(opencode_resume_tests tests/opencode_resume_tests.cpp)
target_link_libraries(opencode_resume_tests PRIVATE opencode_provider)
opencode_target(opencode_resume_tests)
if(MINGW)
    target_include_directories(opencode_resume_tests PRIVATE "${opencode_sqlite_include}")
elseif(NOT WIN32)
    target_link_libraries(opencode_resume_tests PRIVATE SQLite::SQLite3)
endif()
add_dependencies(opencode_resume_tests opencode_package)
add_test(NAME opencode_resume_tests COMMAND opencode_resume_tests "${OPENCODE_PACKAGE_DIRECTORY}")
add_executable(opencode_conversation_source_tests tests/opencode_conversation_source_tests.cpp)
target_link_libraries(opencode_conversation_source_tests PRIVATE opencode_provider)
opencode_target(opencode_conversation_source_tests)
add_dependencies(opencode_conversation_source_tests opencode_package)
add_test(NAME opencode_conversation_source_tests COMMAND opencode_conversation_source_tests)
add_executable(opencode_fake_vnmctl tests/opencode_fake_vnmctl.cpp)
opencode_target(opencode_fake_vnmctl)
add_executable(opencode_reply_evidence_tests tests/opencode_reply_evidence_tests.cpp)
opencode_target(opencode_reply_evidence_tests)
add_dependencies(opencode_reply_evidence_tests opencode_package)
add_executable(opencode2_native_prepare tests/opencode2_native_prepare.cpp)
opencode_target(opencode2_native_prepare)
add_dependencies(opencode2_native_prepare opencode_package)
find_program(OPENCODE_NODE_EXECUTABLE node REQUIRED)
add_test(NAME opencode_chat_native_tests COMMAND "${OPENCODE_NODE_EXECUTABLE}"
    "${CMAKE_CURRENT_SOURCE_DIR}/tests/opencode_chat_native_tests.mjs"
    "${OPENCODE_PACKAGE_DIRECTORY}/assets/logonomic_opencode_bridge.mjs"
    "${OPENCODE_PACKAGE_DIRECTORY}/assets/logonomic_opencode_wake.mjs"
    "${OPENCODE_PACKAGE_DIRECTORY}/assets/logonomic_opencode_tui.mjs")
set_tests_properties(opencode_chat_native_tests PROPERTIES TIMEOUT 30)
add_executable(opencode_wake_adapter_tests tests/opencode_wake_adapter_tests.cpp)
opencode_target(opencode_wake_adapter_tests)
add_dependencies(opencode_wake_adapter_tests opencode_package)
add_test(NAME opencode_wake_plugin_tests COMMAND "${OPENCODE_NODE_EXECUTABLE}"
    "${CMAKE_CURRENT_SOURCE_DIR}/tests/opencode_wake_plugin_tests.mjs"
    "${OPENCODE_PACKAGE_DIRECTORY}/assets/logonomic_opencode_wake.mjs"
    "$<TARGET_FILE:opencode_wake_adapter_tests>" "${OPENCODE_PACKAGE_DIRECTORY}")
add_test(NAME opencode_tui_plugin_tests COMMAND "${OPENCODE_NODE_EXECUTABLE}"
    "${CMAKE_CURRENT_SOURCE_DIR}/tests/opencode_tui_plugin_tests.mjs"
    "${OPENCODE_PACKAGE_DIRECTORY}/assets/logonomic_opencode_tui.mjs"
    "$<TARGET_FILE:opencode_helper>" "$<TARGET_FILE:opencode_fake_vnmctl>"
    "$<TARGET_FILE:opencode_reply_evidence_tests>" "${OPENCODE_PACKAGE_DIRECTORY}")
add_test(NAME opencode_managed_plugin_import COMMAND "${OPENCODE_NODE_EXECUTABLE}"
    "${CMAKE_CURRENT_SOURCE_DIR}/tests/opencode_managed_plugin_import.mjs"
    "${OPENCODE_PACKAGE_DIRECTORY}")
add_test(NAME opencode_plugin_tests COMMAND "${OPENCODE_NODE_EXECUTABLE}"
    "${CMAKE_CURRENT_SOURCE_DIR}/tests/opencode_plugin_tests.mjs"
    "${OPENCODE_PACKAGE_DIRECTORY}/assets/logonomic_opencode_plugin.mjs"
    "$<TARGET_FILE:opencode_helper>" "$<TARGET_FILE:opencode_fake_vnmctl>"
    "$<TARGET_FILE:opencode_reply_evidence_tests>" "${OPENCODE_PACKAGE_DIRECTORY}")
add_test(NAME opencode_context_plugin_tests COMMAND "${OPENCODE_NODE_EXECUTABLE}"
    "${CMAKE_CURRENT_SOURCE_DIR}/tests/opencode_context_plugin_tests.mjs"
    "${OPENCODE_PACKAGE_DIRECTORY}/assets/logonomic_opencode_plugin.mjs"
    "$<TARGET_FILE:opencode_helper>" "$<TARGET_FILE:opencode_fake_vnmctl>")
add_test(NAME opencode_helper_tests COMMAND "${OPENCODE_NODE_EXECUTABLE}"
    "${CMAKE_CURRENT_SOURCE_DIR}/tests/opencode_helper_tests.mjs"
    "$<TARGET_FILE:opencode_helper>" "$<TARGET_FILE:opencode_fake_vnmctl>")
add_test(NAME opencode_helper_cancellation_tests COMMAND "${OPENCODE_NODE_EXECUTABLE}"
    "${CMAKE_CURRENT_SOURCE_DIR}/tests/opencode_helper_cancellation_tests.mjs"
    "$<TARGET_FILE:opencode_helper>" "$<TARGET_FILE:opencode_fake_vnmctl>")
add_test(NAME opencode_plugin_disposal_tests COMMAND "${OPENCODE_NODE_EXECUTABLE}"
    "${CMAKE_CURRENT_SOURCE_DIR}/tests/opencode_plugin_disposal_tests.mjs"
    "${OPENCODE_PACKAGE_DIRECTORY}/assets/logonomic_opencode_plugin.mjs"
    "$<TARGET_FILE:opencode_helper>" "$<TARGET_FILE:opencode_fake_vnmctl>")
set_tests_properties(opencode_plugin_disposal_tests PROPERTIES TIMEOUT 125)
add_test(NAME opencode_package_validation COMMAND logonomic_cli_addon_validate
    "${OPENCODE_PACKAGE_DIRECTORY}" --platform "${OPENCODE_PLATFORM}")
add_test(NAME opencode_package_conformance COMMAND logonomic_cli_addon_conformance
    "${OPENCODE_PACKAGE_DIRECTORY}")
set_tests_properties(
    opencode_preparation_tests opencode_acp_tests opencode_lifecycle_tests opencode_launcher_tests
    opencode_conversation_tests opencode_conversation_source_tests opencode_resume_tests
    opencode_plugin_tests opencode_context_plugin_tests opencode_helper_tests
    opencode_helper_cancellation_tests opencode_wake_plugin_tests opencode_tui_plugin_tests
    opencode_package_validation opencode_package_conformance
    PROPERTIES TIMEOUT 120)
if(WIN32)
    # The full lifecycle and actor-limit fixtures start hundreds of native
    # helper and wrapper processes, including a 130-child sequential run.
    set_tests_properties(opencode_plugin_tests opencode_context_plugin_tests opencode_tui_plugin_tests PROPERTIES TIMEOUT 900)
endif()

# Exercise this repository's actual producer, never a substitute packaging
# implementation. The isolated nested configure uses this same SDK source;
# it does not change the owned master dependency or edit an installed package.
option(LOGONOMIC_CLI_ADDON_RECIPE_TESTS
    "Register isolated package rebuild regressions (requires Python 3)" OFF)
if(LOGONOMIC_CLI_ADDON_RECIPE_TESTS)
    find_package(Python3 COMPONENTS Interpreter REQUIRED)
    get_target_property(_membership_sdk_source logonomic_cli_addon_sdk::sdk SOURCE_DIR)
    add_test(NAME opencode_package_membership
        COMMAND "${Python3_EXECUTABLE}" "${_membership_sdk_source}/cmake/package_membership_tests.py"
            "--source=${CMAKE_CURRENT_SOURCE_DIR}" "--sdk=${_membership_sdk_source}"
            "--cmake=${CMAKE_COMMAND}" "--target=opencode_package" "--package-id=logonomic.cli.opencode"
            "--generator=${CMAKE_GENERATOR}" "--config=$<CONFIG>" "--build-type=${CMAKE_BUILD_TYPE}"
            "--generator-platform=${CMAKE_GENERATOR_PLATFORM}" "--toolset=${CMAKE_GENERATOR_TOOLSET}"
            "--toolchain=${CMAKE_TOOLCHAIN_FILE}" "--compiler=${CMAKE_CXX_COMPILER}"
            "--make-program=${CMAKE_MAKE_PROGRAM}" "--prefix-path=${CMAKE_PREFIX_PATH}"
            "--validator=$<TARGET_FILE:logonomic_cli_addon_validate>" "--platform=${OPENCODE_PLATFORM}")
    set_tests_properties(opencode_package_membership PROPERTIES
        TIMEOUT 1800 RESOURCE_LOCK cli_addon_recipe_rebuild LABELS "cli-addon;delivery;recipe;owning-path")
endif()
# Contract and recipe tests must not be confused with real native qualification.
get_directory_property(_provider_tests TESTS)
set_property(TEST ${_provider_tests} APPEND PROPERTY LABELS "cli-addon;provider-contract")

add_executable(opencode_error_boundary_tests tests/opencode_error_boundary_tests.cpp)
target_compile_definitions(opencode_error_boundary_tests PRIVATE LOGONOMIC_CLI_ADDON_ADAPTER_VERSION="${PROJECT_VERSION}")
target_link_libraries(opencode_error_boundary_tests PRIVATE opencode_provider logonomic_cli_addon_sdk::test_support)
opencode_target(opencode_error_boundary_tests)
add_test(NAME opencode_error_boundary_tests COMMAND opencode_error_boundary_tests)
