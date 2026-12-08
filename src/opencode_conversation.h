#pragma once

#include <logonomic_cli_addon/conversation_export.h>
#include <logonomic_cli_addon/session_contracts.h>

#include <functional>
#include <memory>
#include <set>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace opencode {

namespace addon = logonomic::cli_addon;

inline constexpr const char* k_export_source_environment = "VNM_OPENCODE_EXPORT_SOURCE";
inline constexpr const char* k_chat_source_environment = "VNM_OPENCODE_CHAT_SOURCE";

struct Verified_launch;

bool is_conversation_source(std::string_view source);
addon::Resume_inspect_result inspect_conversation(std::string_view source, std::string_view session,
    const std::function<bool()>& cancelled);

std::optional<std::string> prepare_conversation_source(const addon::Launcher_request& launcher,
    const std::vector<std::string>& launcher_argv, const addon::Json_value& effective_environment,
    std::string_view working_directory, const Verified_launch* verified);

bool append_legacy_message(const addon::Json_value& info, const std::vector<addon::Json_value>& parts,
    addon::Conversation_writer& writer, addon::Contract_failure* failure);
bool append_tui_message(const addon::Json_value& message,
    addon::Conversation_writer& writer, addon::Contract_failure* failure);

bool decode_legacy_message(const addon::Json_value& info, const std::vector<addon::Json_value>& parts,
    addon::Conversation_message& message, addon::Contract_failure* failure);
bool decode_tui_message(const addon::Json_value& row,
    addon::Conversation_message& message, addon::Contract_failure* failure);

class Live_conversation
{
public:
    Live_conversation(std::string source, std::string session_id);
    ~Live_conversation();
    // Initial capture and explicit native branch changes rebuild the snapshot.
    // Other native events read new sequence rows and exact affected messages.
    bool refresh(bool reset, const std::set<std::string>& changed_message_ids,
        const std::function<bool()>& cancelled, addon::Contract_failure* failure);
    std::vector<std::pair<std::string, addon::Conversation_message>> messages() const;

private:
    struct Impl;
    std::unique_ptr<Impl> m_impl;
};

std::optional<addon::Conversation_export_result> export_conversation(
    const addon::Conversation_export_request& request, const std::function<bool()>& cancelled,
    addon::Contract_failure* failure);

} // namespace opencode
