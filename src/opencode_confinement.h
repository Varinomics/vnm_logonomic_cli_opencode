#pragma once

#include "opencode_launcher.h"

#include "logonomic_cli_addon/launch_preparation.h"

#include <filesystem>
#include <optional>
#include <string>
#include <vector>

namespace opencode {

// What a confined program gets of the person's own setup: the sign-ins, and
// what decides about the model and its provider.
struct Persons_choice
{
    std::filesystem::path    sign_ins;            // the file with them; empty when there is none
    addon::Json_value        configuration = addon::Json_value::object();
    addon::Json_value        agent         = addon::Json_value::object(); // the default agent's model and variant
    addon::Json_value        recent_models = addon::Json_value::array();  // what OpenCode's terminal remembers
    addon::Json_value        variants      = addon::Json_value::object();
    std::vector<std::string> environment_names;   // variables that can hold a provider's key
};

// Reads it, and changes nothing. Throws std::runtime_error for a configuration
// that OpenCode cannot read either.
Persons_choice persons_choice(const addon::Prepare_request& request);

// Why this launch cannot be confined to the host's tools; nullopt when it can.
std::optional<std::string> confinement_refusal(
    const addon::Prepare_request&         request,
    const std::optional<Verified_launch>& launch,
    const Persons_choice&                 person);

// Points the program at the host's directories and closes every other source of
// configuration.
void confine_environment(addon::Launch_patch& patch, const addon::Prepare_request& request);

// Creates the directories that must exist before the program runs at all.
// Throws std::filesystem::filesystem_error.
void prepare_directories(const addon::Prepare_request& request);

// The configuration names the file, since it travels in an environment variable
// itself, which Windows bounds. Throws std::runtime_error.
void write_instruction(const addon::Prepare_request& request);

// Makes OpenCode take the package for its plug-ins for installed.
// Throws std::filesystem::filesystem_error or std::runtime_error.
void forgo_plugin_package(const addon::Prepare_request& request, const std::string& version);

// Puts the person's sign-ins where the confined program looks for them. False
// when this is not possible. Throws std::filesystem::filesystem_error.
bool take_over_sign_in(const addon::Prepare_request& request, const Persons_choice& person);

// How OpenCode names a tool of the host's server.
std::string confined_tool_name(const addon::Confined_tool_server& server, const std::string& tool);

// The whole configuration of a confined program: its only agent, its only
// tools, and the person's model providers.
addon::Json_value confined_config(const addon::Prepare_request& request, const Persons_choice& person);

// The one conversation of a confined program, which the managed plugin creates,
// or goes on with. OpenCode itself creates a session only with a message typed
// into its terminal, which also chooses the model for it.
addon::Json_value confined_conversation(const addon::Prepare_request& request, const Persons_choice& person);

} // namespace opencode
