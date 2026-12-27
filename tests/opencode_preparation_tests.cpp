#include "opencode_confinement.h"
#include "opencode_conversation.h"
#include "opencode_preparation.h"

#include <logonomic_cli_addon/host_simulator.h>
#include <logonomic_cli_addon/capability_ids.h>
#include <logonomic_cli_addon/helper_ingress.h>
#include <logonomic_cli_addon/ids.h>
#include <logonomic_cli_addon/json.h>
#include <logonomic_cli_addon/limits.h>
#include <logonomic_cli_addon/package_validator.h>
#include <logonomic_cli_addon/profile_storage.h>
#include <logonomic_cli_addon/session_chat.h>
#include <logonomic_cli_addon/session_contracts.h>

#include <algorithm>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>

namespace {

namespace addon = logonomic::cli_addon;
namespace fs = std::filesystem;

void require(bool condition, const char* message)
{
    if (!condition) {
        throw std::runtime_error(message);
    }
}

std::string path_text(const fs::path& path)
{
    const auto bytes = path.u8string();
    return {reinterpret_cast<const char*>(bytes.data()), bytes.size()};
}

fs::path native_path(std::string_view text)
{
    return fs::path(std::u8string(text.begin(), text.end()));
}

void config_tests()
{
    auto environment = addon::Json_value::object();
    environment.set("OPENCODE_CONFIG_CONTENT", addon::Json_value(
        "{/* retained */\"instructions\":[\"user.md\",],\"plugin\":[[\"user-plugin\",{\"url\":\"https://example.test/a//b\"}],],\"model\":\"user/model\",}"));
    const auto parsed = opencode::inline_config(environment);
    require(parsed.value.find("model")->as_string() == "user/model", "JSONC retains model");
    require(parsed.value.find("instructions")->as_array()[0].as_string() == "user.md", "JSONC retains instructions");
    require(parsed.value.find("plugin")->as_array()[0].as_array()[1].find("url")->as_string() == "https://example.test/a//b", "comment syntax in strings survives");
    for (const char* invalid : {"[]", "{/*", "{\"instructions\":false}", "{\"instructions\":[3]}", "{\"plugin\":[[\"name\",false]]}"}) {
        environment.set("OPENCODE_CONFIG_CONTENT", addon::Json_value(invalid));
        bool rejected = false;
        try {
            (void)opencode::inline_config(environment);
        }
        catch (const std::runtime_error&) {
            rejected = true;
        }
        require(rejected, "malformed user configuration is rejected");
    }
#ifdef _WIN32
    environment.set("OPENCODE_CONFIG_CONTENT", addon::Json_value("{}"));
    environment.set("opencode_config_content", addon::Json_value("{}"));
    bool collision_rejected = false;
    try {
        (void)opencode::inline_config(environment);
    }
    catch (const std::runtime_error&) {
        collision_rejected = true;
    }
    require(collision_rejected, "Windows config case collisions are rejected");
#endif
}

void instruction_tests(const fs::path& root)
{
    const auto first = opencode::materialize_instruction(path_text(root), "Keep the session title useful.\n");
    const auto repeat = opencode::materialize_instruction(path_text(root), "Keep the session title useful.\n");
    const auto changed = opencode::materialize_instruction(path_text(root), "Use the repository task as the title.");
    require(first == repeat && first != changed, "instruction generations are immutable and content addressed");
    const auto instruction_path = native_path(first);
    std::ifstream stream(instruction_path, std::ios::binary);
    const std::string bytes{std::istreambuf_iterator<char>(stream), std::istreambuf_iterator<char>()};
    require(bytes.find("logonomic_show_changed_files") != std::string::npos, "changed-file tool instruction retained");
    require(bytes.find("launch worktree") != std::string::npos, "changed-file tool instruction names its worktree scope");
    require(bytes.find("`logonomic_show_changes` exactly once with `manifest_json`") != std::string::npos,
        "supplied-diff route names its tool and argument");
    require(bytes.find("`git diff` or `git show`") != std::string::npos, "supplied-diff route permits reading the diff");
    require(bytes.find("\"capability\":\"logonomic.session_diff\"") != std::string::npos,
        "supplied-diff route gives the manifest root");
    require(bytes.find("current changes of files changed in this Session") != std::string::npos,
        "path route is limited to current changes");
    stream.close();
    std::ofstream altered(instruction_path, std::ios::binary | std::ios::trunc);
    altered << "changed";
    altered.close();
    bool corruption_rejected = false;
    try {
        (void)opencode::materialize_instruction(path_text(root), "Keep the session title useful.\n");
    }
    catch (const std::runtime_error&) {
        corruption_rejected = true;
    }
    require(corruption_rejected, "corrupted prior instruction is not silently overwritten");
}

void confinement_tests(const fs::path& root)
{
    // Oracle: tool-confinement@2; what OpenCode does with this configuration is
    // shown by a native conversation, not here.
    const auto write = [&](const char* name, std::string_view content) {
        const auto file = root / "person" / name;
        fs::create_directories(file.parent_path());
        std::ofstream(file, std::ios::binary) << content;
    };
    write("config/opencode/opencode.json", R"({"model": "old/old", "theme": "own", "default_agent": "plan",
        "provider": {"local": {"options": {"baseURL": "http://127.0.0.1:8080/v1"}}}})");
    write("config/opencode/opencode.jsonc", R"({
        // The person's own settings.
        "model": "local/small", "instructions": ["own.md"], "plugin": ["own"], "permission": {"*": "allow"},
        "mcp": {"own": {"type": "local", "command": ["own"]}}, "disabled_providers": ["other"],
        "agent": {"plan": {"model": "local/careful", "variant": "high", "permission": {"*": "allow"}}, "build": {}},
        "provider": {"local": {"options": {"apiKey": "{env:LOCAL_KEY}", "note": "{file:keys/note.txt}"}}},})");
    write("state/opencode/model.json",
        R"({"recent": [{"providerID": "hosted", "modelID": "large"}, {"modelID": "lost"}], "variant": {"hosted/large": "low"}})");
    write("cache/opencode/models.json",
        R"({"hosted": {"id": "hosted", "env": ["HOSTED_KEY"]}, "other": {"id": "other", "env": ["OTHER_KEY"]}})");
    write("data/opencode/auth.json", R"({"hosted": {"type": "api", "key": "invented"}})");
    addon::Prepare_request request;
    request.title_instruction  = "You help in a workshop.";
    request.launch_environment =
        addon::Launch_environment{addon::host_platform_id(), addon::Json_value::object(), std::nullopt};
    for (const auto& [name, folder] : {std::pair{"XDG_CONFIG_HOME", "config"}, std::pair{"XDG_STATE_HOME", "state"},
             std::pair{"XDG_CACHE_HOME", "cache"}, std::pair{"XDG_DATA_HOME", "data"}})
    {
        request.launch_environment->effective_environment.set(name, addon::Json_value(path_text(root / "person" / folder)));
    }
    request.tool_confinement   = addon::Tool_confinement_request{path_text(root / "private"),
        path_text(root / "conversation"), path_text(root / "run"), true,
        {"workshop", {path_text(root / "control_mcp")}, {"find_parts", "propose_order"}}};

    const auto person     = opencode::persons_choice(request);
    const auto config     = opencode::confined_config(request, person);
    const auto permission = config.find("permission")->as_object();
    require(permission.size() == 3 && permission[0].name == "*" && permission[0].value.as_string() == "deny" &&
        permission[1].name == "workshop_find_parts" && permission[1].value.as_string() == "allow" &&
        permission[2].name == "workshop_propose_order", "everything is denied before the host's tools are allowed");
    const auto agent = config.find("default_agent")->as_string();
    require(*config.find("agent")->find(agent)->find("permission") == *config.find("permission") &&
        config.find("agent")->find(agent)->find("prompt")->as_string() ==
            "{file:" + (root / "run/instruction.md").generic_string() + '}',
        "the only agent has the same permissions and the host's instruction");
    require(config.find("agent")->as_object().size() == 1 && config.find("mcp")->as_object().size() == 1 &&
        !config.find("instructions") && !config.find("plugin") && !config.find("theme"),
        "nothing else of the person's settings takes effect");
    const auto* const options = config.find("provider")->find("local")->find("options");
    const auto        note    = (root / "person/config/opencode/keys/note.txt").generic_u8string();
    require(config.find("model")->as_string() == "local/small" && config.find("disabled_providers") &&
        config.find("agent")->find(agent)->find("model")->as_string() == "local/careful" &&
        config.find("agent")->find(agent)->find("variant")->as_string() == "high" &&
        options->find("baseURL") && options->find("apiKey")->as_string() == "{env:LOCAL_KEY}" &&
        options->find("note")->as_string() == "{file:" + std::string(note.begin(), note.end()) + '}',
        "the person's settings decide about the model and its provider");
    const auto conversation = opencode::confined_conversation(request, person);
    require(conversation.find("recent")->as_array().size() == 1 &&
        conversation.find("variants")->find("hosted/large")->as_string() == "low",
        "the models that were used last are known where the choice is made");
    require(native_path(conversation.find("file")->as_string()).parent_path() == root / "conversation" &&
        conversation.find("continues")->as_boolean(), "the session to go on with is found beside its messages");
    require(person.environment_names == std::vector<std::string>{"LOCAL_KEY", "HOSTED_KEY"},
        "the host learns which variables can hold a key");

    addon::Launch_patch patch;
    opencode::confine_environment(patch, request);
    const auto folder = [&](const char* name) {
        const auto entry = std::ranges::find(patch.set, name, &std::pair<std::string, std::string>::first);
        return entry == patch.set.end() ? fs::path{} : native_path(entry->second);
    };
    for (const auto* name : {"XDG_CONFIG_HOME", "XDG_CACHE_HOME"}) {
        require(folder(name).parent_path() == root / "private", "what OpenCode needs to start again is kept");
    }
    require(folder("OPENCODE_DB").parent_path() == root / "conversation", "the conversation outlives the program");
    for (const auto* name : {"XDG_DATA_HOME", "XDG_STATE_HOME", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
             "TEMP", "TMP", "TMPDIR"})
    {
        require(folder(name).parent_path() == root / "run", "the sign-ins and the logs end with the program");
    }
    opencode::prepare_directories(request);
    opencode::write_instruction(request);
    std::ifstream instruction(root / "run/instruction.md", std::ios::binary);
    require(std::string{std::istreambuf_iterator<char>(instruction), {}} == request.title_instruction,
        "the instruction can be longer than an environment variable");
    instruction.close();
    opencode::forgo_plugin_package(request, "1.18.33");
    require(fs::is_directory(folder("TEMP")) &&
        fs::is_directory(folder("XDG_CONFIG_HOME") / "opencode" / "node_modules") &&
        fs::is_regular_file(folder("XDG_CONFIG_HOME") / "opencode" / "package-lock.json"),
        "OpenCode has a temporary directory and nothing to install");

    const auto read = [](const fs::path& file) {
        std::ifstream stream(file, std::ios::binary);
        return std::string{std::istreambuf_iterator<char>(stream), {}};
    };
    const auto sign_ins = folder("XDG_DATA_HOME") / "opencode" / "auth.json";
    require(opencode::take_over_sign_in(request, person) && read(sign_ins) == read(person.sign_ins),
        "OpenCode finds the person's sign-ins");
    std::ofstream(sign_ins, std::ios::binary) << "renewed";
    fs::remove_all(root / "run");
    require(read(person.sign_ins) == "renewed", "a renewed sign-in is the person's when the program has ended");

    const auto refusal = [&](std::string command, const char* version = "1.18.33") {
        request.launcher.script_body = std::move(command);
        return opencode::confinement_refusal(request, opencode::Verified_launch{{"opencode"}, version, {}}, person);
    };
    require(!refusal("opencode"), "a verified plain command is confined");
    require(refusal("opencode --agent build") == addon::reason::k_tool_confinement_launcher_refused,
        "a command that could select another agent is refused");
    require(opencode::confinement_refusal(request, std::nullopt, person) == addon::reason::k_tool_confinement_unavailable,
        "a program that could not be identified is refused");
    require(refusal("opencode", "2.6.7") == addon::reason::k_tool_confinement_unavailable,
        "a program that keeps the sign-ins with the conversations is refused");
    write("data/opencode/auth.json", R"({"https://example.test": {"type": "wellknown", "key": "KEY", "token": "invented"}})");
    require(refusal("opencode") == addon::reason::k_tool_confinement_unavailable,
        "a sign-in that brings a configuration with it is refused");
}

addon::Host_outcome invoke(addon::Host_simulator& host, const addon::Capability_pair& capability,
    std::string operation, addon::Json_value payload)
{
    const auto id = host.invoke(capability, std::move(operation), std::move(payload),
        addon::limits::k_launch_prepare_deadline_ms);
    const auto result = host.wait_outcome(id, 18000);
    require(result.has_value(), "adapter invocation completed");
    return *result;
}

void adapter_tests(const fs::path& package, const fs::path& root)
{
    addon::Simulator_options options;
    options.package_directory = package;
    options.scratch_directory = root / "scratch";
    options.profile_storage_root = root / "profiles";
    addon::Host_simulator host(std::move(options), nullptr);
    addon::Contract_failure failure;
    require(host.start(&failure), "real package adapter starts");
    const auto capabilities = host.live_capabilities();
    const addon::Capability_pair chat{addon::k_session_chat_capability_id, addon::k_session_chat_version};
    require(std::ranges::find(capabilities, chat) != capabilities.end(),
        "packaged chat declaration and live handshake agree");
    const auto& sidecars = host.package()->sidecars;
    const auto declaration = std::ranges::find(sidecars, chat, &addon::Capability_sidecar::pair);
    require(declaration != sidecars.end(), "missing packaged session-chat declaration");
    if (!addon::decode_session_chat_declaration(declaration->payload, &failure)) {
        throw std::runtime_error("session-chat: " + failure.reason_code + ": " + failure.detail);
    }
    require(std::any_of(capabilities.begin(), capabilities.end(), [](const auto& capability) {
            return capability.capability_id == addon::k_interactive_initial_prompt_capability_id &&
                capability.version == addon::k_interactive_initial_prompt_version;
        }), "packaged first-message declaration and live handshake agree");
    require(std::any_of(capabilities.begin(), capabilities.end(), [](const auto& capability) {
            return capability.capability_id == addon::k_conversation_export_capability_id &&
                capability.version == addon::k_conversation_export_prepared_source_version;
        }), "packaged prepared-source export declaration and live handshake agree");
    addon::Attention_classification_request attention;
    attention.base.event.name = "question.replied";
    attention.base.event.body.set("event", addon::Json_value("question.replied"));
    attention.base.event.body.set("session_id", addon::Json_value("native-session"));
    attention.base.event.body.set("turn_id", addon::Json_value("native-turn"));
    attention.base.event.body.set("question_id", addon::Json_value("que_answered"));
    attention.base.event.body.set("answer_nonempty", addon::Json_value(true));
    attention.base.transition_nonce = std::string(32, 'd');
    const auto classified = invoke(host, {addon::k_attention_kind_capability_id, addon::k_attention_kind_version},
        addon::k_classify_event_operation, addon::encode_attention_classification_request(attention));
    const auto attention_result = addon::decode_attention_classification_result(classified.payload, &failure);
    require(classified.status == addon::Host_status::SUCCESS && attention_result &&
            attention_result->attention_kind && attention_result->attention_kind->kind == "interactive_question" &&
            attention_result->base.observations.front().attention_request_id == "que_answered" &&
            attention_result->base.observations.front().provider_event_name == "question.replied",
        "actual packaged adapter admits the optional question companion without changing native identity");
    std::string error;
    const auto profile = addon::allocate_profile_storage_root(host.profile_storage_root(), "logonomic.cli.opencode", &error);
    require(profile.has_value(), "profile root allocated");
    addon::Prepare_request request;
    request.launcher = {"opencode", "direct", ""};
    request.working_directory = path_text(root);
    request.title_instruction = "Keep the title connected to the current task.";
    request.declared_assets = {"assets/logonomic_opencode_plugin.mjs"};
    request.profile_storage = addon::Profile_storage_context{1, *profile};
    request.launch_environment = addon::Launch_environment{};
#ifdef _WIN32
    request.launch_environment->platform_id = "windows-x86_64";
#else
    request.launch_environment->platform_id = addon::host_platform_id();
#endif
    request.launch_environment->effective_environment.set("PATH", addon::Json_value(path_text(root / "absent-bin")));
    request.launch_environment->effective_environment.set("OPENCODE_CONFIG_CONTENT", addon::Json_value(
        R"({"model":"retained/model","instructions":["user.md"],"plugins":["user-plugin",{"package":"package-plugin","options":{"label":"retained-option","literal":"{{file}}"}}]})"));
    request.launcher_argv = {"opencode"};
    request.session_wake = addon::Session_wake_offer{};
    request.launch_environment->effective_environment.set(opencode::k_export_source_environment,
        addon::Json_value("v1|inherited-source.db"));
    const auto valid_environment = request.launch_environment->effective_environment;
    for (const char* invalid : {"[]", "{/*", "{\"instructions\":false}",
             "{\"instructions\":[3]}", "{\"plugin\":false}", "{\"plugin\":[[\"private-sentinel\",false]]}",
             R"({"plugins":false})", R"({"plugins":[{}]})", R"({"plugins":[{"package":false}]})",
             R"({"plugins":[{"package":" "}]})", R"({"plugins":[{"package":"private-sentinel","options":false}]})"})
    {
        request.launch_environment->effective_environment.set("OPENCODE_CONFIG_CONTENT", addon::Json_value(invalid));
        const auto rejected = invoke(host, {"launch-preparation", 3}, "prepare", addon::encode_prepare_request(request, 3));
        require(rejected.status == addon::Host_status::FAILED && rejected.reason_code == "opencode_settings_invalid",
            "invalid inline settings retain their category through the adapter privacy boundary");
        require(rejected.message.find("private-sentinel") == std::string::npos,
            "invalid configuration contents remain private");
    }
    request.launch_environment->effective_environment = valid_environment;
    const auto discovered = invoke(host, {"launcher-discovery", 1}, "discover", addon::encode_discover_request(
        request.launch_environment->effective_environment, path_text(root), request.launch_environment->platform_id));
    const auto candidates = addon::decode_discover_result(discovered.payload, request.launch_environment->platform_id, &failure);
    require(discovered.status == addon::Host_status::SUCCESS && candidates && candidates->empty(),
        "real adapter discovery does not advertise an absent installation");
    const auto prepared = invoke(host, {"launch-preparation", 3}, "prepare", addon::encode_prepare_request(request, 3));
    require(prepared.status == addon::Host_status::SUCCESS, "interactive prepare remains available without verified lifecycle");
    const auto patch = addon::decode_launch_patch(prepared.payload, &failure, 3);
    require(patch.has_value(), "prepared patch decodes");
    require(addon::validate_launch_patch(*patch, request.declared_assets, request.declared_assets, &failure),
        "host admits a packaged preparation containing literal configuration braces");
    require(std::find(patch->unset.begin(), patch->unset.end(), opencode::k_export_source_environment) !=
            patch->unset.end() && std::none_of(patch->set.begin(), patch->set.end(), [](const auto& entry) {
                return entry.first == opencode::k_export_source_environment;
            }), "an unverified ordinary launch unsets its inherited export source without blocking launch");
    require(patch->session_wake && !patch->session_wake->available &&
            patch->session_wake->reason == "opencode_launcher_unverified",
        "an offered wake reports the unavailable launcher without inventing a live binding");
    require(patch->disposition && patch->disposition->prepared && !patch->disposition->lifecycle_events &&
            !patch->disposition->coordination_delivery,
        "an unverified launch is prepared without lifecycle or coordination");
    require(patch->profile_storage && patch->profile_storage->root == *profile, "exact profile echo survives real process");
    bool merged = false;
    bool disabled = false;
    for (const auto& [name, value] : patch->set) {
        if (name == "OPENCODE_CONFIG_CONTENT") {
            merged = value.find("retained/model") != std::string::npos && value.find("user.md") != std::string::npos &&
                value.find("{{asset_json:assets/logonomic_opencode_plugin.mjs}}") != std::string::npos &&
                value.find("user-plugin") != std::string::npos && value.find("package-plugin") != std::string::npos &&
                value.find("retained-option") != std::string::npos;
        }
        if (name == "OPENCODE_LOGONOMIC_EVENT_RELAY_ENABLED") {
            disabled = value == "0";
        }
    }
    require(merged && disabled, "config is preserved while unverifiable lifecycle is explicitly disabled");
    request.initial_prompt = addon::Initial_prompt_request{
        "Read the continuation brief and describe the working state.", path_text(root / "brief.md")};
    const auto unavailable_prompt = invoke(host, {"launch-preparation", 3}, "prepare",
        addon::encode_prepare_request(request, 3));
    require(unavailable_prompt.status == addon::Host_status::UNAVAILABLE &&
            unavailable_prompt.reason_code == addon::reason::k_initial_prompt_unavailable,
        "a requested first message never falls back to an unverified ordinary launch");
    request.initial_prompt.reset();
    request.launcher.script_body = "OPENCODE_CONFIG_CONTENT={} opencode";
    require(invoke(host, {"launch-preparation", 3}, "prepare", addon::encode_prepare_request(request, 3)).status == addon::Host_status::UNAVAILABLE,
        "script-owned config is not overwritten");

    request.launcher.script_body = "opencode";
    addon::Resume_prepare_request resume_request;
    resume_request.context.launcher           = request.launcher;
    resume_request.context.launcher_argv      = request.launcher_argv;
    resume_request.context.working_directory  = request.working_directory;
    resume_request.context.declared_assets    = request.declared_assets;
    resume_request.context.profile_storage    = request.profile_storage;
    resume_request.context.launch_environment = request.launch_environment;
    resume_request.title_instruction          = request.title_instruction;
    resume_request.resume_record.set("provider_session_id", addon::Json_value("ses_4f1c2a9e7b3d5f8a1c6e0b2d9f"));
    const auto unverified_resume = invoke(host, {"interactive-resume", 2}, "prepare_resume",
        addon::encode_resume_prepare_request(resume_request, 2));
    require(unverified_resume.status == addon::Host_status::UNAVAILABLE &&
            unverified_resume.reason_code == "launcher_program_unavailable",
        "a resume that could not confirm itself through lifecycle is unavailable");
    for (const char* record : {"{\"provider_session_id\":\"session-4f1c2a9e\"}",
             "{\"provider_session_id\":\"ses_4f1c2a9e\",\"title\":\"Resume the parser work\"}",
             "{\"provider_session_id\":17}"})
    {
        resume_request.resume_record = *addon::parse_json(record, {}, nullptr);
        const auto refused = invoke(host, {"interactive-resume", 2}, "prepare_resume",
            addon::encode_resume_prepare_request(resume_request, 2));
        require(refused.status == addon::Host_status::FAILED &&
                refused.reason_code == addon::reason::k_resume_record_invalid,
            "only an OpenCode session identity is resumable");
    }

    int exit_code = -1;
    require(host.shutdown(3000, &exit_code) && exit_code == 0, "adapter shuts down cleanly");
}

} // namespace

int main(int argc, char** argv)
{
    if (argc != 2) {
        return 2;
    }
    const fs::path root = fs::temp_directory_path() / ("opencode-preparation-" + addon::random_nonce_hex());
    fs::create_directories(root);
    int result = 0;
    try {
        config_tests();
        instruction_tests(root);
        confinement_tests(root);
        adapter_tests(native_path(argv[1]), root);
    }
    catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        result = 1;
    }
    fs::remove_all(root);
    return result;
}
