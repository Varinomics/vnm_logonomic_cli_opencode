#include "opencode_chat.h"

#include "opencode_conversation.h"
#include "opencode_wake.h"

#include <logonomic_cli_addon/json_utilities.h>
#include <logonomic_cli_addon/package_source.h>
#include <logonomic_cli_addon/session_chat_channel.h>

#include <atomic>
#include <iterator>
#include <map>
#include <mutex>
#include <set>
#include <utility>

namespace opencode {
namespace {

namespace addon = logonomic::cli_addon;
struct Open_cleanup
{
    std::function<void()> cleanup;
    ~Open_cleanup() { cleanup(); }
};

struct Stream
{
    addon::Session_chat_target target;
    std::unique_ptr<Live_conversation> projection;
    std::shared_ptr<addon::Session_chat_channel> channel;
    std::unique_ptr<Chat_observer> source;
    std::mutex pending_mutex;
    Chat_change pending;
    bool changed = false;
    std::mutex source_mutex;
    std::atomic_bool opened = false;
    std::string target_key;

    void close()
    {
        channel->close();
        std::lock_guard guard(source_mutex);
        if (source) source->close();
    }

    bool publish(bool reset, addon::Contract_failure* failure)
    {
        std::vector<addon::Session_chat_record> records;
        for (const auto& [id, message] : projection->messages()) {
            auto blocks = addon::session_chat_records(id, message);
            records.insert(records.end(), std::make_move_iterator(blocks.begin()), std::make_move_iterator(blocks.end()));
        }
        channel->set_input_available(true);
        return channel->replace_records(std::move(records), reset, failure);
    }

    bool read(bool initial, const std::function<bool()>& cancelled, addon::Contract_failure* failure)
    {
        Chat_change update;
        if (!initial) {
            std::lock_guard guard(pending_mutex);
            if (!changed) return true;
            update = std::move(pending);
            pending = {};
            changed = false;
        }
        return projection->refresh(initial || update.reset, update.message_ids, cancelled, failure) &&
            publish(initial || update.reset, failure);
    }

};

} // namespace

struct Chat_provider::Impl
{
    std::mutex mutex;
    std::map<std::string, std::shared_ptr<Stream>> streams;
    std::set<std::string> retired;

    std::shared_ptr<Stream> find(const std::string& id)
    {
        std::lock_guard guard(mutex);
        const auto item = streams.find(id);
        return item == streams.end() ? nullptr : item->second;
    }

    void close(const std::string& id)
    {
        std::shared_ptr<Stream> stream;
        {
            std::lock_guard guard(mutex);
            const auto item = streams.find(id);
            if (item != streams.end()) {
                stream = std::move(item->second);
                streams.erase(item);
                retired.insert(id);
            }
        }
        if (stream) stream->close();
    }
};

Chat_provider::Chat_provider() : m_impl(std::make_unique<Impl>()) {}

Chat_provider::~Chat_provider()
{
    for (const auto& [id, stream] : m_impl->streams) stream->close();
}

void Chat_provider::handle(addon::Invocation_context& context)
{
    addon::Contract_failure failure;
    const auto& invocation = context.request();
    const auto failed = [&] { context.fail(addon::Result_status::FAILED, failure.reason_code, failure.detail); };
    if (invocation.operation == addon::k_session_chat_open_operation) {
        const auto request = addon::decode_session_chat_open_request(invocation.payload, &failure);
        if (!request) { failed(); return; }
        const auto key = addon::serialize_json_canonical(addon::encode_session_chat_target(request->target));
        std::shared_ptr<Stream> stream;
        {
            std::lock_guard guard(m_impl->mutex);
            const auto existing = m_impl->streams.find(request->subscription_id);
            if (existing != m_impl->streams.end()) {
                const auto& current = existing->second;
                if (current->target_key != key || !current->opened || current->channel->closed()) {
                    context.fail(addon::Result_status::UNAVAILABLE, "session_chat_open_conflict");
                    return;
                }
                const bool input = true;
                context.succeed(addon::encode_session_chat_open_result(
                    {true, {}, request->subscription_id, input, input ? "" : "opencode_live_bridge_unavailable"}));
                return;
            }
            if (m_impl->retired.contains(request->subscription_id) ||
                m_impl->retired.size() + m_impl->streams.size() >= 4096 || m_impl->streams.size() >= 128)
            {
                context.fail(addon::Result_status::UNAVAILABLE, "session_chat_stream_unavailable");
                return;
            }
            stream = std::make_shared<Stream>();
            stream->target = request->target;
            stream->target_key = key;
            stream->channel = std::make_shared<addon::Session_chat_channel>(request->subscription_id,
                [target = request->target](auto& call, const auto& input) { return submit_chat_input(target, input, call); });
            // Reserve the caller-selected identity before native acquisition.
            // close can revoke it even while initial capture is in flight.
            m_impl->streams.emplace(request->subscription_id, stream);
        }
        bool retained = false;
        const Open_cleanup cleanup{[&] {
            if (!retained || context.cancel_requested()) m_impl->close(request->subscription_id);
        }};
        const auto cancelled = [&] { return context.cancel_requested() || stream->channel->closed(); };
        const auto source_name = addon::json::text(request->target.launch_environment.effective_environment, k_chat_source_environment);
        bool ready = false;
        if (is_conversation_source(source_name) && !cancelled()) {
            stream->projection = std::make_unique<Live_conversation>(source_name, request->target.provider_session_id);
            std::weak_ptr<Stream> weak = stream;
            auto observer = observe_chat(stream->target, request->subscription_id, [weak](Chat_change update) {
                const auto current = weak.lock();
                if (!current || current->channel->closed()) return;
                {
                    std::lock_guard guard(current->pending_mutex);
                    current->pending.reset = current->pending.reset || update.reset;
                    current->pending.message_ids.insert(update.message_ids.begin(), update.message_ids.end());
                    if (current->pending.message_ids.size() > 256) {
                        current->channel->invalidate();
                        return;
                    }
                    current->changed = true;
                }
                current->channel->notify_source_changed();
            }, [weak] {
                if (const auto current = weak.lock(); current && !current->channel->closed()) current->channel->invalidate();
            }, context);
            {
                std::lock_guard guard(stream->source_mutex);
                if (!cancelled()) stream->source = std::move(observer);
            }
            if (stream->source && !cancelled()) ready = stream->read(true, cancelled, &failure);
        }
        if (!ready || cancelled()) {
            m_impl->close(request->subscription_id);
            context.succeed(addon::encode_session_chat_open_result({false,
                failure.reason_code.empty() ? "session_chat_closed" : failure.reason_code, {}, false, {}}));
            return;
        }
        std::weak_ptr<Stream> weak = stream;
        stream->channel->set_refresh_handler([weak] {
            const auto current = weak.lock();
            if (!current || current->channel->closed()) return;
            addon::Contract_failure failure;
            if (!current->read(false, [&] { return current->channel->closed(); }, &failure))
                current->channel->invalidate(failure.reason_code);
        });
        stream->opened = true;
        const bool input = true;
        context.succeed(addon::encode_session_chat_open_result(
            {true, {}, request->subscription_id, input, input ? "" : "opencode_live_bridge_unavailable"}));
        retained = true;
        return;
    }
    if (invocation.operation == addon::k_session_chat_close_operation) {
        const auto request = addon::decode_session_chat_close_request(invocation.payload, &failure);
        if (!request) { failed(); return; }
        m_impl->close(request->stream_id);
        context.succeed(addon::Json_value::object());
        return;
    }
    if (invocation.operation == addon::k_session_chat_observe_operation) {
        const auto request = addon::decode_session_chat_observe_request(invocation.payload, &failure);
        if (!request) { failed(); return; }
        const auto stream = m_impl->find(request->stream_id);
        if (!stream || !stream->opened) { context.fail(addon::Result_status::UNAVAILABLE, "session_chat_closed"); return; }
        const auto result = stream->channel->observe(context, *request, &failure);
        if (result) context.succeed(addon::encode_session_chat_batch(*result));
        else failed();
        return;
    }
    if (invocation.operation == addon::k_session_chat_submit_operation) {
        const auto request = addon::decode_session_chat_submit_request(invocation.payload, &failure);
        if (!request) { failed(); return; }
        const auto stream = m_impl->find(request->stream_id);
        const auto result = stream && stream->opened ? stream->channel->submit(context, *request)
            : addon::Session_chat_submit_result{addon::Session_chat_disposition::UNAVAILABLE, "session_chat_closed", std::nullopt};
        context.succeed(addon::encode_session_chat_submit_result(result));
        return;
    }
    context.reject_unknown_operation();
}

} // namespace opencode
