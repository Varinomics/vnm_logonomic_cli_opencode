#include "opencode_confinement.h"

#include "opencode_preparation.h"

#include "logonomic_cli_addon/ids.h"
#include "logonomic_cli_addon/launcher_utilities.h"
#include "logonomic_cli_addon/package_source.h"

#include <algorithm>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <initializer_list>
#include <iterator>
#include <limits>
#include <regex>
#include <stdexcept>
#include <system_error>
#include <utility>

namespace opencode {
namespace {

namespace fs = std::filesystem;

constexpr char k_confined_agent[]       = "assistant";
constexpr char k_configuration_folder[] = "config";
constexpr char k_data_folder[]          = "data";
constexpr char k_temporary_folder[]     = "temporary";
constexpr char k_sign_ins_file[]        = "auth.json";
constexpr char k_instruction_file[]     = "instruction.md";

// OpenCode's list of all providers and models has several megabytes.
constexpr addon::Json_parse_limits k_catalog_limits{64 * 1024 * 1024, 32, 100000, 1024 * 1024};

addon::Json_value object(std::initializer_list<std::pair<const char*, addon::Json_value>> members)
{
    auto result = addon::Json_value::object();
    for (const auto& [name, value] : members) result.set(name, value);
    return result;
}

fs::path below(const std::string& directory, const char* name)
{
    return (fs::path(std::u8string(directory.begin(), directory.end())) / name).make_preferred();
}

std::string path_text(const fs::path& path)
{
    const auto text = path.u8string();
    return {reinterpret_cast<const char*>(text.data()), text.size()};
}

std::optional<std::string> read_text(const fs::path& file)
{
    std::ifstream stream(file, std::ios::binary);
    if (!stream) return std::nullopt;
    return std::string{std::istreambuf_iterator<char>(stream), {}};
}

void write(const fs::path& file, const std::string& text)
{
    std::ofstream stream(file, std::ios::binary);
    stream << text;
    stream.close();
    if (!stream) throw std::runtime_error("private_directory_unwritable");
}

std::optional<addon::Json_value> read_json(const fs::path& file, const addon::Json_parse_limits& limits = {})
{
    const auto text = read_text(file);
    return text ? addon::parse_json(*text, limits, nullptr) : std::nullopt;
}

// The file with the providers and models that this person's OpenCode knows.
fs::path model_catalog(const addon::Prepare_request& request)
{
    return opencode_directory(addon::environment_pairs(request.launch_environment->effective_environment),
        "XDG_CACHE_HOME", ".cache") / "models.json";
}

// OpenCode puts the text of the file in its place.
std::string file_reference(const fs::path& file)
{
    const auto path = file.generic_u8string();
    return "{file:" + std::string(path.begin(), path.end()) + '}';
}

// A configuration can name files for its values, relative to itself or to the
// home directory. Neither is the same for the confined program.
std::string with_absolute_files(const std::string& text, const fs::path& directory, const fs::path& home)
{
    static const std::regex reference(R"(\{file:([^}]+)\})");
    std::string result;
    auto        rest = text.begin();
    for (std::sregex_iterator match(text.begin(), text.end(), reference), end; match != end; ++match) {
        const auto name = (*match)[1].str();
        const auto file = name.starts_with("~/") ? home / addon::path_from_utf8(name.substr(2))
            : directory / addon::path_from_utf8(name);
        result.append(rest, (*match)[0].first);
        result += file_reference(file);
        rest = (*match)[0].second;
    }
    return result.append(rest, text.end());
}

void merge(addon::Json_value& target, const addon::Json_value& source)
{
    for (const auto& [name, value] : source.as_object()) {
        auto* const current = target.find(name);
        if (current && current->is_object() && value.is_object()) {
            merge(*current, value);
        }
        else {
            target.set(name, value);
        }
    }
}

bool is_text(const addon::Json_value* value) { return value && value->is_string(); }

// The variables in which OpenCode looks for the keys of these providers, those
// that the person's own configuration names first.
std::vector<std::string> key_variables(const Persons_choice& person, const fs::path& catalog)
{
    std::vector<std::string> result;
    const auto add = [&result](const std::string& name) {
        if (addon::is_valid_environment_name(name) && !addon::is_reserved_environment_name(name) &&
            std::ranges::find(result, name) == result.end() &&
            result.size() < addon::k_max_confined_environment_names)
        {
            result.push_back(name);
        }
    };
    static const std::regex reference(R"(\{env:([^}]+)\})");
    const auto text = addon::serialize_json(person.configuration) + addon::serialize_json(person.agent);
    for (std::sregex_iterator match(text.begin(), text.end(), reference), end; match != end; ++match) {
        add((*match)[1].str());
    }

    const auto*              configured = person.configuration.find("provider");
    std::vector<std::string> providers;
    for (const auto* model : {person.agent.find("model"), person.configuration.find("model"),
             person.configuration.find("small_model")})
    {
        if (is_text(model)) providers.push_back(model->as_string().substr(0, model->as_string().find('/')));
    }
    for (const auto& model : person.recent_models.as_array()) {
        providers.push_back(model.find("providerID")->as_string());
    }
    if (configured && configured->is_object()) {
        for (const auto& provider : configured->as_object()) providers.push_back(provider.name);
    }
    const auto known = read_json(catalog, k_catalog_limits);
    for (const auto& provider : providers) {
        for (const auto* source : {configured, known ? &*known : nullptr}) {
            const auto* description = source ? source->find(provider) : nullptr;
            const auto* names       = description ? description->find("env") : nullptr;
            if (!names || !names->is_array()) continue;
            for (const auto& name : names->as_array()) {
                if (name.is_string()) add(name.as_string());
            }
        }
    }
    return result;
}

} // namespace

Persons_choice persons_choice(const addon::Prepare_request& request)
{
    Persons_choice result;
    const auto     environment = addon::environment_pairs(request.launch_environment->effective_environment);

    std::error_code absent;
    const auto      sign_ins = opencode_directory(environment, "XDG_DATA_HOME", ".local/share") / k_sign_ins_file;
    if (fs::is_regular_file(sign_ins, absent)) {
        result.sign_ins = fs::canonical(sign_ins);
    }

    const auto directory = opencode_directory(environment, "XDG_CONFIG_HOME", ".config");
    auto       whole     = addon::Json_value::object();
    // In this order OpenCode lets the later one override the earlier.
    for (const auto* name : {"config.json", "opencode.json", "opencode.jsonc"}) {
        const auto text = read_text(directory / name);
        if (!text) {
            continue;
        }
        const auto part = parse_jsonc(with_absolute_files(*text, directory, home_directory(environment)));
        if (!part || !part->is_object()) {
            throw std::runtime_error("OpenCode configuration must be a JSON object.");
        }
        merge(whole, *part);
    }
    for (const auto* name : {"provider", "model", "small_model", "enabled_providers", "disabled_providers"}) {
        if (const auto* value = whole.find(name)) result.configuration.set(name, *value);
    }
    const auto* const name   = whole.find("default_agent");
    const auto* const agents = whole.find("agent");
    const auto* const agent  = agents ? agents->find(is_text(name) ? name->as_string() : "build") : nullptr;
    for (const auto* member : {"model", "variant"}) {
        const auto* const value = agent ? agent->find(member) : nullptr;
        if (value) result.agent.set(member, *value);
    }

    const auto state = opencode_directory(environment, "XDG_STATE_HOME", ".local/state");
    if (const auto used = read_json(state / "model.json")) {
        const auto* const recent   = used->find("recent");
        const auto* const variants = used->find("variant");
        if (recent && recent->is_array()) {
            for (const auto& model : recent->as_array()) {
                if (is_text(model.find("providerID")) && is_text(model.find("modelID"))) {
                    result.recent_models.push_back(model);
                }
            }
        }
        if (variants && variants->is_object()) result.variants = *variants;
    }
    result.environment_names = key_variables(result, model_catalog(request));
    return result;
}

std::optional<std::string> confinement_refusal(
    const addon::Prepare_request&         request,
    const std::optional<Verified_launch>& launch,
    const Persons_choice&                 person)
{
    // OpenCode 2 keeps the sign-ins and the conversations in one database.
    if (!launch || uses_tui_plugin(launch->version)) {
        return addon::reason::k_tool_confinement_unavailable;
    }
    // An option could name another agent, model or directory.
    if (addon::literal_argv(request.launcher.script_body).size() != 1 || !launch->environment.empty()) {
        return addon::reason::k_tool_confinement_launcher_refused;
    }
    // With such a sign-in OpenCode takes over a configuration from its server.
    const auto sign_ins = read_json(person.sign_ins);
    if (sign_ins && sign_ins->is_object() && std::ranges::any_of(sign_ins->as_object(), [](const auto& entry) {
            const auto* const type = entry.value.find("type");
            return is_text(type) && type->as_string() == "wellknown";
        }))
    {
        return addon::reason::k_tool_confinement_unavailable;
    }
    return std::nullopt;
}

void confine_environment(addon::Launch_patch& patch, const addon::Prepare_request& request)
{
    const auto set_path = [&patch](const char* name, const fs::path& path) {
        patch.set.emplace_back(name, path_text(path));
    };
    const auto& own = request.tool_confinement->private_directory;
    set_path("XDG_CONFIG_HOME", below(own, k_configuration_folder));
    set_path("XDG_CACHE_HOME",  below(own, "cache"));
    // All that OpenCode needs to go on with the conversation.
    set_path("OPENCODE_DB", below(request.tool_confinement->conversation_directory, "opencode.db"));
    // The sign-ins, the logs and the input history. OpenCode also reads
    // .opencode in the home directory, and unpacks libraries into the temporary
    // one at every start.
    const auto& run = request.tool_confinement->run_directory;
    set_path("XDG_DATA_HOME",  below(run, k_data_folder));
    set_path("XDG_STATE_HOME", below(run, "state"));
    for (const auto* name : {"HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"}) {
        set_path(name, below(run, "home"));
    }
    for (const auto* name : {"TEMP", "TMP", "TMPDIR"}) {
        set_path(name, below(run, k_temporary_folder));
    }
    for (const auto* name : {
             "OPENCODE_DISABLE_AUTOUPDATE", "OPENCODE_DISABLE_CLAUDE_CODE", "OPENCODE_DISABLE_EXTERNAL_SKILLS",
             "OPENCODE_DISABLE_LSP_DOWNLOAD", "OPENCODE_DISABLE_PROJECT_CONFIG", "OPENCODE_DISABLE_SHARE"})
    {
        patch.set.emplace_back(name, "1");
    }
    // OpenCode lists the files of its directory at each start. On Windows it
    // downloads a program for that, unless it is told to use its own library.
    patch.set.emplace_back("OPENCODE_DISABLE_FFF", "0");
    // The models that the person's own OpenCode knows, which it keeps current.
    // Without this file OpenCode takes the list that comes with it.
    set_path("OPENCODE_MODELS_PATH", model_catalog(request));
    patch.set.emplace_back("OPENCODE_DISABLE_MODELS_FETCH", "1");
    for (const auto* name : {
             "OPENCODE_AUTH_CONTENT", "OPENCODE_CLI_CONFIG_CONTENT", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR",
             "OPENCODE_CONFIG_PROJECT_DISABLE", "OPENCODE_CONSOLE_TOKEN", "OPENCODE_MODELS_URL",
             "OPENCODE_PERMISSION", "OPENCODE_TEST_HOME", "OPENCODE_TEST_MANAGED_CONFIG_DIR", "OPENCODE_TUI_CONFIG"})
    {
        patch.unset.emplace_back(name);
    }
}

void prepare_directories(const addon::Prepare_request& request)
{
    fs::create_directories(below(request.tool_confinement->run_directory, k_temporary_folder));
    fs::create_directories(addon::path_from_utf8(request.tool_confinement->conversation_directory));
}

void write_instruction(const addon::Prepare_request& request)
{
    write(below(request.tool_confinement->run_directory, k_instruction_file), request.title_instruction);
}

void forgo_plugin_package(const addon::Prepare_request& request, const std::string& version)
{
    // Before it loads a plug-in, OpenCode 1 installs @opencode-ai/plugin from the
    // npm registry into its configuration directory, for plug-ins that import
    // it. The managed one does not, and a start would wait minutes for the
    // download, or fail to get it without the internet. OpenCode takes the
    // package for installed when node_modules exists and the lock file has it.
    const auto directory = below(request.tool_confinement->private_directory, k_configuration_folder) / "opencode";
    const auto name      = directory / "package-lock.json";
    const auto content   = addon::serialize_json(object({
        {"lockfileVersion", addon::Json_value(3)},
        {"packages", object({{"", object({
            {"dependencies", object({{"@opencode-ai/plugin", addon::Json_value(version)}})},
        })}})},
    }));
    fs::create_directories(directory / "node_modules");
    // Another conversation can be reading it.
    if (read_text(name) == content) return;
    write(name, content);
}

bool take_over_sign_in(const addon::Prepare_request& request, const Persons_choice& person)
{
    if (person.sign_ins.empty()) {
        return true;
    }
    const auto directory = below(request.tool_confinement->run_directory, k_data_folder) / "opencode";
    fs::create_directories(directory);
    // OpenCode writes a renewed sign-in into this file. With a second name for
    // the same file the person's other sessions have the renewed one too, which
    // a copy would take from them. The host deletes this name with the run.
    std::error_code error;
    fs::create_hard_link(person.sign_ins, directory / k_sign_ins_file, error);
    return !error;
}

std::string confined_tool_name(const addon::Confined_tool_server& server, const std::string& tool)
{
    return server.name + '_' + tool;
}

addon::Json_value confined_config(const addon::Prepare_request& request, const Persons_choice& person)
{
    using Value = addon::Json_value;
    const auto& server = request.tool_confinement->server;

    // The last matching rule applies, so the denial of everything comes first.
    auto permission = object({{"*", Value("deny")}});
    for (const auto& tool : server.tools) {
        permission.set(confined_tool_name(server, tool), Value("allow"));
    }
    auto command = Value::array();
    for (const auto& argument : server.command) command.push_back(Value(argument));

    // The host's server bounds its results. OpenCode would put a long one into a
    // file, which this agent cannot read. And after a minute it would give up on
    // a tool and tell the model that it failed, while the host still carries it out.
    const Value unlimited(std::numeric_limits<std::int32_t>::max());
    auto agent = person.agent;
    agent.set("mode",       Value("primary"));
    agent.set("prompt",     Value(file_reference(below(request.tool_confinement->run_directory, k_instruction_file))));
    agent.set("permission", permission);
    auto result = person.configuration;
    merge(result, object({
        {"autoupdate",    Value(false)},
        {"share",         Value("disabled")},
        {"snapshot",      Value(false)},
        {"tool_output",   object({{"max_lines", unlimited}, {"max_bytes", unlimited}})},
        {"permission",    permission},
        {"default_agent", Value(k_confined_agent)},
        {"agent",         object({{k_confined_agent, agent}})},
        {"mcp",           object({{server.name.c_str(), object({
            {"type",    Value("local")},
            {"enabled", Value(true)},
            {"command", command},
            {"timeout", unlimited},
        })}})},
    }));
    return result;
}

addon::Json_value confined_conversation(const addon::Prepare_request& request, const Persons_choice& person)
{
    const auto& confinement = *request.tool_confinement;
    return object({
        {"agent",     addon::Json_value(k_confined_agent)},
        {"recent",    person.recent_models},
        {"variants",  person.variants},
        // Which of the sessions in the database it is.
        {"file",      addon::Json_value(path_text(below(confinement.conversation_directory, "session")))},
        {"continues", addon::Json_value(confinement.continue_conversation)},
    });
}

} // namespace opencode
