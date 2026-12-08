#pragma once

#include <logonomic_cli_addon/adapter_runtime.h>
#include <logonomic_cli_addon/session_chat.h>

#include <functional>
#include <memory>
#include <set>

namespace opencode {

void handle_wake(logonomic::cli_addon::Invocation_context& context);

struct Chat_change
{
    std::set<std::string> message_ids;
    bool reset = false;
};

class Chat_observer
{
public:
    ~Chat_observer();
    void close();
    struct Impl;
    explicit Chat_observer(std::unique_ptr<Impl> impl);

private:
    std::unique_ptr<Impl> m_impl;
};

// The private native socket owns its observation until EOF. Arming completes
// before the initial SQLite snapshot, so mutations during capture are retained.
std::unique_ptr<Chat_observer> observe_chat(
    const logonomic::cli_addon::Session_chat_target& target,
    const std::string& stream_id,
    std::function<void(Chat_change)> changed, std::function<void()> disconnected,
    logonomic::cli_addon::Invocation_context& context);

logonomic::cli_addon::Session_chat_submit_result submit_chat_input(
    const logonomic::cli_addon::Session_chat_target& target,
    const logonomic::cli_addon::Session_chat_submit_request& request,
    logonomic::cli_addon::Invocation_context& context);

} // namespace opencode
