// Copyright (c) 2026 CloudBypass.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/net/response_body_observer.h"

#include <algorithm>
#include <cmath>
#include <utility>

#include "base/functional/bind.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/pattern.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/supports_user_data.h"
#include "base/timer/timer.h"
#include "base/unguessable_token.h"
#include "content/public/browser/browser_task_traits.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "gin/arguments.h"
#include "gin/converter.h"
#include "node_buffer.h"
#include "net/http/http_response_headers.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "shell/common/gin_converters/value_converter.h"
#include "shell/common/gin_helper/dictionary.h"
#include "shell/common/gin_helper/promise.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace electron {
namespace {

constexpr size_t kChunkBytes = 64 * 1024;
constexpr size_t kGlobalBufferedBytes = 64 * 1024 * 1024;
constexpr size_t kMaxEvents = 1024;
std::atomic<size_t> g_buffered_bytes{0};
std::atomic<size_t> g_active_captures{0};
std::atomic<size_t> g_tracked_requests{0};
std::atomic<uint64_t> g_response_id{1};
const char kManagerKey = 0;

bool Matches(const std::vector<std::string>& patterns,
             const std::string& value) {
  return patterns.empty() ||
         std::ranges::any_of(patterns, [&](const auto& pattern) {
           return base::MatchPattern(value, pattern);
         });
}

std::string WithoutRef(const GURL& url) {
  GURL::Replacements replace;
  replace.ClearRef();
  return url.ReplaceComponents(replace).spec();
}

bool ReserveGlobal(size_t bytes) {
  size_t old = g_buffered_bytes.load(std::memory_order_relaxed);
  while (old <= kGlobalBufferedBytes - bytes) {
    if (g_buffered_bytes.compare_exchange_weak(
            old, old + bytes, std::memory_order_relaxed))
      return true;
  }
  return false;
}

bool ReserveCapture() {
  size_t old = g_active_captures.load(std::memory_order_relaxed);
  while (old < 64) {
    if (g_active_captures.compare_exchange_weak(
            old, old + 1, std::memory_order_relaxed)) return true;
  }
  return false;
}

ResponseObservationEvent StatusEvent(const char* type,
                                      std::string reason) {
  ResponseObservationEvent event;
  event.details.Set("type", type);
  event.details.Set("reason", std::move(reason));
  return event;
}

// Every supported own value is read once. Unknown/symbol keys and sparse or
// inherited arrays are rejected before a native observer is installed.
bool ParseOptions(gin::Arguments* args, ResponseObservationOptions* result) {
  auto* isolate = args->isolate();
  const auto context = isolate->GetCurrentContext();
  v8::Local<v8::Value> raw;
  if (!args->GetNext(&raw) || !raw->IsObject() || raw->IsArray() ||
      raw->IsFunction() || raw->IsProxy()) {
    args->ThrowTypeError("Response body observation requires an options record");
    return false;
  }
  const std::set<std::string> allowed = {
      "scope", "navigationUrl", "urls", "methods", "mimeTypes", "format",
      "includeSubframes", "documentOrigins", "maxBodyBytes",
      "maxBufferedBytes", "maxConcurrent", "maxRequests", "timeoutMs"};
  auto object = raw.As<v8::Object>();
  v8::Local<v8::Array> keys;
  if (!object->GetOwnPropertyNames(context, v8::ALL_PROPERTIES,
                                   v8::KeyConversionMode::kConvertToString)
           .ToLocal(&keys))
    return false;
  for (uint32_t index = 0; index < keys->Length(); ++index) {
    v8::Local<v8::Value> key, value;
    std::string name;
    if (!keys->Get(context, index).ToLocal(&key))
      return false;
    if (!key->IsString() || !gin::ConvertFromV8(isolate, key, &name) ||
        !allowed.contains(name)) {
      args->ThrowTypeError("Unknown response observation option");
      return false;
    }
    if (!object->Get(context, key).ToLocal(&value))
      return false;
    if (value->IsUndefined())
      continue;
    if (name == "urls" || name == "methods" || name == "mimeTypes" ||
        name == "documentOrigins") {
      if (!value->IsArray() || value->IsProxy()) {
        args->ThrowTypeError("Observation filters must be arrays of strings");
        return false;
      }
      auto array = value.As<v8::Array>();
      std::vector<std::string> strings;
      if (array->Length() == 0 || array->Length() > 32) {
        args->ThrowTypeError("Observation filters require 1..32 entries");
        return false;
      }
      for (uint32_t n = 0; n < array->Length(); ++n) {
        v8::Maybe<bool> own = array->HasOwnProperty(context, n);
        v8::Local<v8::Value> element;
        std::string string;
        if (own.IsNothing() || !array->Get(context, n).ToLocal(&element))
          return false;
        if (!own.FromJust() || !element->IsString() ||
            !gin::ConvertFromV8(isolate, element, &string) || string.empty() ||
            string.size() > 2048) {
          args->ThrowTypeError("Observation filter entries must be own strings");
          return false;
        }
        if (name == "urls" &&
            !base::StartsWith(string, "http://") &&
            !base::StartsWith(string, "https://")) {
          args->ThrowTypeError("Observation URL patterns must use HTTP(S)");
          return false;
        }
        if (name == "methods" &&
            (string.size() > 20 ||
             !std::ranges::all_of(string, [](char c) {
               return (c >= 'A' && c <= 'Z') || c == '-';
             }))) {
          args->ThrowTypeError("Observation methods must be uppercase tokens");
          return false;
        }
        if (name == "mimeTypes") {
          if (string != base::ToLowerASCII(string) ||
              string.find('/') == std::string::npos || string.size() > 128) {
            args->ThrowTypeError("Observation MIME patterns must be lowercase");
            return false;
          }
        }
        if (name == "documentOrigins") {
          GURL url(string);
          auto origin = url::Origin::Create(url);
          if (!url.SchemeIsHTTPOrHTTPS() || origin.opaque() ||
              origin.Serialize() != string) {
            args->ThrowTypeError("documentOrigins must contain exact HTTP(S) origins");
            return false;
          }
        }
        strings.push_back(std::move(string));
      }
      if (name == "urls") result->urls = std::move(strings);
      if (name == "methods") result->methods = std::move(strings);
      if (name == "mimeTypes") result->mime_types = std::move(strings);
      if (name == "documentOrigins")
        result->document_origins.insert(strings.begin(), strings.end());
    } else if (name == "includeSubframes") {
      if (!value->IsBoolean()) {
        args->ThrowTypeError("includeSubframes must be boolean");
        return false;
      }
      result->include_subframes = value->IsTrue();
    } else if (name == "scope" || name == "navigationUrl" || name == "format") {
      std::string string;
      if (!value->IsString() || !gin::ConvertFromV8(isolate, value, &string)) {
        args->ThrowTypeError("Observation scope, format and navigationUrl must be strings");
        return false;
      }
      if (name == "scope") result->scope = string;
      if (name == "navigationUrl") result->navigation_url = string;
      if (name == "format") {
        if (string != "bytes" && string != "utf8") {
          args->ThrowTypeError("Observation format must be bytes or utf8");
          return false;
        }
        result->utf8 = string == "utf8";
      }
    } else {
      if (!value->IsNumber()) {
        args->ThrowTypeError("Observation limits must be integer numbers");
        return false;
      }
      const double number = value.As<v8::Number>()->Value();
      size_t minimum = 1, maximum = 256;
      if (name == "maxBodyBytes") maximum = 16 * 1024 * 1024;
      if (name == "maxBufferedBytes") { minimum = kChunkBytes; maximum = 32 * 1024 * 1024; }
      if (name == "maxConcurrent") maximum = 16;
      if (name == "timeoutMs") maximum = 300000;
      if (!std::isfinite(number) || std::floor(number) != number ||
          number < minimum || number > maximum) {
        args->ThrowTypeError("Observation limit is outside its supported range");
        return false;
      }
      const size_t integer = static_cast<size_t>(number);
      if (name == "maxBodyBytes") result->max_body_bytes = integer;
      if (name == "maxBufferedBytes") result->max_buffered_bytes = integer;
      if (name == "maxConcurrent") result->max_concurrent = integer;
      if (name == "maxRequests") result->max_requests = integer;
      if (name == "timeoutMs") result->timeout_ms = static_cast<int>(integer);
    }
  }
  if (result->urls.empty() ||
      (result->scope != "current-document" && result->scope != "next-navigation")) {
    args->ThrowTypeError("Observation requires urls and a supported document scope");
    return false;
  }
  const GURL navigation(result->navigation_url);
  if (result->scope == "next-navigation" &&
      (!navigation.is_valid() || !navigation.SchemeIsHTTPOrHTTPS() ||
       navigation.has_username() || navigation.has_password())) {
    args->ThrowTypeError("next-navigation requires an HTTP(S) navigationUrl");
    return false;
  }
  if (result->scope == "current-document" && !result->navigation_url.empty()) {
    args->ThrowTypeError("navigationUrl is only valid for next-navigation");
    return false;
  }
  return true;
}

class ObservationManager final : public base::SupportsUserData::Data,
                                 public content::WebContentsObserver {
 public:
  explicit ObservationManager(content::WebContents* contents)
      : WebContentsObserver(contents),
        owner_(base::MakeRefCounted<ResponseObservationOwner>()) {}
  ~ObservationManager() override { Close("destroyed"); }

  static ObservationManager* Get(content::WebContents* contents) {
    auto* manager = static_cast<ObservationManager*>(contents->GetUserData(&kManagerKey));
    if (!manager) {
      auto owned = std::make_unique<ObservationManager>(contents);
      manager = owned.get();
      contents->SetUserData(&kManagerKey, std::move(owned));
    }
    return manager;
  }

  void Start(gin::Arguments* args, ResponseObservationOptions options) {
    if (state_ && state_->active()) {
      args->ThrowTypeError("RESPONSE_OBSERVER_OWNER_CONFLICT");
      return;
    }
    if (pending_) {
      pending_->Resolve(v8::Null(isolate_).As<v8::Value>());
      pending_.reset();
    }
    auto* main = web_contents()->GetPrimaryMainFrame();
    if (options.scope == "current-document" &&
        (!main || !main->IsRenderFrameLive() ||
         !main->GetLastCommittedURL().SchemeIsHTTPOrHTTPS() ||
         main->GetLastCommittedOrigin().opaque())) {
      args->ThrowTypeError("RESPONSE_OBSERVER_CURRENT_DOCUMENT_REQUIRED");
      return;
    }
    isolate_ = args->isolate();
    id_ = base::UnguessableToken::Create().ToString();
    navigation_.reset();
    state_ = base::MakeRefCounted<ResponseObservationState>(
        std::move(options), base::BindRepeating(
            [](base::WeakPtr<ObservationManager> manager) {
              content::GetUIThreadTaskRunner({})->PostTask(
                  FROM_HERE, base::BindOnce(&ObservationManager::Pump, manager));
            }, weak_factory_.GetWeakPtr()));
    owner_->Set(state_);
    if (state_->options().scope == "current-document") {
      const auto document = Document(main, false);
      state_->BindRoot(document.token, document.origin);
      bound_root_ = document.token;
      web_contents()->ForEachRenderFrameHost([&](content::RenderFrameHost* frame) {
        if (frame->GetMainFrame() == main &&
            frame->GetLastCommittedURL().SchemeIsHTTPOrHTTPS() &&
            !frame->GetLastCommittedOrigin().opaque()) {
          auto current = Document(frame, false);
          state_->AllowDocument(current);
          state_->GrantDocument(current.token);
        }
      });
      state_->Grant();
    }
    timer_.Start(FROM_HERE, base::Milliseconds(state_->options().timeout_ms),
                 base::BindOnce(&ObservationManager::Close,
                                weak_factory_.GetWeakPtr(), "timeout"));
    auto configuration = gin_helper::Dictionary::CreateEmpty(isolate_);
    configuration.Set("id", id_);
    configuration.Set("format", std::string(state_->options().utf8 ? "utf8" : "bytes"));
    args->Return(configuration.GetHandle());
  }

  v8::Local<v8::Promise> Read(const std::string& id, gin::Arguments* args) {
    gin_helper::Promise<v8::Local<v8::Value>> promise(args->isolate());
    auto handle = promise.GetHandle();
    if (id != id_ || !state_) {
      promise.Resolve(v8::Null(args->isolate()).As<v8::Value>());
    } else if (pending_) {
      promise.RejectWithErrorMessage("RESPONSE_OBSERVER_READ_PENDING");
    } else {
      pending_.emplace(std::move(promise));
      Pump();
    }
    return handle;
  }

  void ExplicitClose(const std::string& id) {
    if (id == id_) {
      if (state_) state_->Close("closed", true);
      owner_->Set(nullptr);
      timer_.Stop();
      Pump();
    }
  }

  ResponseObservationContext Context(content::RenderFrameHost* frame) {
    return {owner_, Document(frame)};
  }

 private:
  struct PendingDocument {
    int64_t navigation_id;
    ResponseObservationDocument document;
  };

  ResponseObservationDocument Document(content::RenderFrameHost* frame,
                                       bool include_pending = true) {
    const auto id = frame->GetGlobalId();
    const auto pending = pending_documents_.find(id);
    if (pending != pending_documents_.end() &&
        (include_pending ||
         (frame->IsActive() && frame->GetNavigationId() ==
                                   pending->second.navigation_id)))
      return pending->second.document;
    const auto current = committed_documents_.find(id);
    if (current != committed_documents_.end()) return current->second;
    // Bootstrap only an already committed document. In particular, never read
    // GetDocumentToken on a speculative/pending RFH or a NavigationRequest.
    using Lifecycle = content::RenderFrameHost::LifecycleState;
    if ((!frame->IsInLifecycleState(Lifecycle::kActive) &&
         !frame->IsInLifecycleState(Lifecycle::kPrerendering) &&
         !frame->IsInLifecycleState(Lifecycle::kInBackForwardCache)) ||
        !frame->GetLastCommittedURL().SchemeIsHTTPOrHTTPS() ||
        frame->GetLastCommittedOrigin().opaque())
      return {};
    auto* main = frame->GetMainFrame();
    const auto token = base::UnguessableToken::Create().ToString();
    const auto root = frame == main ? token : Document(main, include_pending).token;
    ResponseObservationDocument document{root, token,
        frame->GetLastCommittedOrigin().Serialize(), frame == main};
    committed_documents_.insert_or_assign(id, document);
    return document;
  }

  void Revoke(const ResponseObservationDocument& document) {
    if (state_ && !document.token.empty())
      state_->RevokeDocument(document.token);
  }

  void CancelPending(int64_t navigation_id) {
    for (auto it = pending_documents_.begin(); it != pending_documents_.end();) {
      if (it->second.navigation_id == navigation_id) {
        Revoke(it->second.document);
        it = pending_documents_.erase(it);
      } else {
        ++it;
      }
    }
  }

  void Pump() {
    if (!pending_ || !state_) return;
    std::optional<ResponseObservationEvent> event;
    if (!state_->Read(&event)) return;
    v8::HandleScope handle_scope(isolate_);
    v8::Context::Scope context_scope(pending_->GetContext());
    auto promise = std::move(*pending_);
    pending_.reset();
    if (!event) {
      promise.Resolve(v8::Null(isolate_).As<v8::Value>());
      return;
    }
    auto value = gin::ConvertToV8(isolate_, event->details);
    gin_helper::Dictionary dict(isolate_, value.As<v8::Object>());
    if (event->details.FindString("type") &&
        *event->details.FindString("type") == "chunk") {
      v8::Local<v8::Object> buffer;
      if (!node::Buffer::Copy(isolate_,
                             reinterpret_cast<const char*>(event->data.data()),
                             event->data.size()).ToLocal(&buffer)) {
        promise.RejectWithErrorMessage("RESPONSE_OBSERVER_BUFFER_ALLOCATION_FAILED");
        ExplicitClose(id_);
        return;
      }
      dict.Set("data", buffer);
    }
    promise.Resolve(value);
  }

  void Close(std::string reason) {
    if (state_) state_->Close(std::move(reason));
    owner_->Set(nullptr);
    timer_.Stop();
    Pump();
  }

  void DidStartNavigation(content::NavigationHandle* navigation) override {
    if (navigation->IsSameDocument()) return;
    if (auto* frame = content::RenderFrameHost::FromID(
            navigation->GetPreviousRenderFrameHostId())) {
      latest_navigations_.insert_or_assign(frame->GetGlobalId(),
                                          navigation->GetNavigationId());
      const auto current = committed_documents_.find(frame->GetGlobalId());
      if (current != committed_documents_.end()) Revoke(current->second);
    }
    if (!state_ || !state_->active() || !navigation->IsInPrimaryMainFrame()) return;
    if (state_->armed() && !navigation_ &&
        WithoutRef(navigation->GetURL()) ==
            WithoutRef(GURL(state_->options().navigation_url))) {
      navigation_ = navigation->GetNavigationId();
    } else {
      Close("navigation");
    }
  }

  void ReadyToCommitNavigation(content::NavigationHandle* navigation) override {
    if (navigation->IsSameDocument() || navigation->IsErrorPage()) return;
    auto* frame = navigation->GetRenderFrameHost();
    if (!frame) return;
    auto origin = navigation->GetOriginToCommit();
    if (!origin || origin->opaque() || !navigation->GetURL().SchemeIsHTTPOrHTTPS()) return;
    // Blink's future document token has not been populated at this callback.
    // Issue our own identity, keyed to the exact browser navigation, before
    // its document factory can issue first-inline requests. Activation keeps
    // the identity carried by the existing document's factory.
    const auto id = frame->GetGlobalId();
    const auto old = committed_documents_.find(id);
    const auto token = navigation->IsPageActivation() && old != committed_documents_.end()
                           ? old->second.token
                           : base::UnguessableToken::Create().ToString();
    if (navigation->IsInPrimaryMainFrame() && state_ && state_->active() &&
        state_->armed() && navigation_ == navigation->GetNavigationId()) {
      const auto expected = url::Origin::Create(GURL(state_->options().navigation_url));
      if (!origin->IsSameOriginWith(expected)) {
        Close("navigation-origin-mismatch");
        return;
      }
      state_->BindRoot(token, origin->Serialize());
      bound_root_ = token;
    }
    auto* main = frame->GetMainFrame();
    const std::string root = frame == main
                                 ? token
                                 : Document(main).token;
    ResponseObservationDocument document{root, token, origin->Serialize(), frame == main};
    const auto replaced = pending_documents_.find(id);
    if (replaced != pending_documents_.end() &&
        replaced->second.navigation_id != navigation->GetNavigationId())
      Revoke(replaced->second.document);
    pending_documents_.insert_or_assign(id, PendingDocument{
        navigation->GetNavigationId(), document});
    if (state_) state_->AllowDocument(document);
  }

  void DidFinishNavigation(content::NavigationHandle* navigation) override {
    if (navigation->IsSameDocument()) return;
    auto* previous = content::RenderFrameHost::FromID(
        navigation->GetPreviousRenderFrameHostId());
    bool latest_navigation = false;
    if (previous) {
      const auto latest = latest_navigations_.find(previous->GetGlobalId());
      if (latest != latest_navigations_.end() &&
          latest->second == navigation->GetNavigationId()) {
        latest_navigation = true;
        latest_navigations_.erase(latest);
      }
    }
    // GetRenderFrameHost itself CHECKs for early-cancelled navigations.
    // Only access it after an actual commit; failures are keyed by nav id.
    auto* frame = navigation->HasCommitted() ? navigation->GetRenderFrameHost() : nullptr;
    ResponseObservationDocument committed;
    if (frame && !navigation->IsErrorPage() &&
        frame->GetLastCommittedURL().SchemeIsHTTPOrHTTPS() &&
        !frame->GetLastCommittedOrigin().opaque()) {
      const auto pending = pending_documents_.find(frame->GetGlobalId());
      if (pending != pending_documents_.end() &&
          pending->second.navigation_id == navigation->GetNavigationId() &&
          pending->second.document.origin == frame->GetLastCommittedOrigin().Serialize()) {
        committed = pending->second.document;
        const auto old = committed_documents_.find(frame->GetGlobalId());
        if (old != committed_documents_.end() &&
            old->second.token != committed.token)
          Revoke(old->second);
        committed_documents_.insert_or_assign(frame->GetGlobalId(), committed);
        pending_documents_.erase(pending);
        if (state_) state_->GrantDocument(committed.token);
      }
    } else if (frame) {
      const auto old = committed_documents_.find(frame->GetGlobalId());
      if (old != committed_documents_.end()) {
        Revoke(old->second);
        committed_documents_.erase(old);
      }
    }
    CancelPending(navigation->GetNavigationId());
    if (!navigation->HasCommitted() && latest_navigation &&
        state_ && state_->active()) {
      if (previous) {
        const auto old = Document(previous, false);
        state_->AllowDocument(old);
        state_->GrantDocument(old.token);
      }
    }
    if (!state_ || !state_->active() || !navigation->IsInPrimaryMainFrame()) return;
    if (navigation_ == navigation->GetNavigationId()) {
      if (committed.token.empty()) {
        Close("navigation-failed");
      } else {
        state_->Grant();
      }
    } else if (state_->options().scope == "current-document" &&
               committed.token != bound_root_) {
      Close("navigation");
    }
  }

  void RenderFrameDeleted(content::RenderFrameHost* frame) override {
    const auto id = frame->GetGlobalId();
    latest_navigations_.erase(id);
    const auto pending = pending_documents_.find(id);
    if (pending != pending_documents_.end()) {
      Revoke(pending->second.document);
      pending_documents_.erase(pending);
    }
    const auto current = committed_documents_.find(id);
    if (current != committed_documents_.end()) {
      Revoke(current->second);
      committed_documents_.erase(current);
    }
  }
  void PrimaryMainFrameRenderProcessGone(base::TerminationStatus) override {
    Close("renderer-gone");
  }
  void WebContentsDestroyed() override { Close("destroyed"); }

  scoped_refptr<ResponseObservationOwner> owner_;
  scoped_refptr<ResponseObservationState> state_;
  v8::Isolate* isolate_ = nullptr;
  std::string id_;
  std::string bound_root_;
  std::optional<int64_t> navigation_;
  std::map<content::GlobalRenderFrameHostId, PendingDocument> pending_documents_;
  std::map<content::GlobalRenderFrameHostId, ResponseObservationDocument> committed_documents_;
  std::map<content::GlobalRenderFrameHostId, int64_t> latest_navigations_;
  std::optional<gin_helper::Promise<v8::Local<v8::Value>>> pending_;
  base::OneShotTimer timer_;
  base::WeakPtrFactory<ObservationManager> weak_factory_{this};
};

}  // namespace

ResponseObservationState::ResponseObservationState(
    ResponseObservationOptions options, base::RepeatingClosure notify)
    : options_(std::move(options)), notify_(std::move(notify)) {}

ResponseObservationState::~ResponseObservationState() {
  base::AutoLock lock(lock_);
  ClearQueue();
  g_active_captures.fetch_sub(bodies_.size(), std::memory_order_relaxed);
}

bool ResponseObservationState::Authorized(
    const ResponseObservationDocument& document) const {
  return active_ && !root_.empty() && root_ == document.root &&
         documents_.contains(document.token) &&
         (document.main_frame || options_.include_subframes) &&
         (document.origin == root_origin_ ||
          options_.document_origins.contains(document.origin));
}

bool ResponseObservationState::MayCapture(
    const ResponseObservationDocument& document,
    const network::ResourceRequest& request) const {
  if (!request.is_fetch_like_api || !request.url.SchemeIsHTTPOrHTTPS() ||
      request.url.spec().size() > 8192 ||
      !Matches(options_.urls, request.url.spec()) ||
      (!options_.methods.empty() &&
       !std::ranges::contains(options_.methods, request.method))) return false;
  base::AutoLock lock(lock_);
  return Authorized(document);
}

bool ResponseObservationState::TrackRequest() {
  base::AutoLock lock(lock_);
  if (!active_ || tracked_requests_ >= 64) return false;
  size_t old = g_tracked_requests.load(std::memory_order_relaxed);
  while (old < 256) {
    if (g_tracked_requests.compare_exchange_weak(
            old, old + 1, std::memory_order_relaxed)) {
      ++tracked_requests_;
      return true;
    }
  }
  return false;
}

void ResponseObservationState::ReleaseRequest() {
  base::AutoLock lock(lock_);
  DCHECK_GT(tracked_requests_, 0u);
  --tracked_requests_;
  g_tracked_requests.fetch_sub(1, std::memory_order_relaxed);
}

std::optional<uint64_t> ResponseObservationState::Begin(
    const ResponseObservationDocument& document,
    const network::ResourceRequest& request,
    const network::mojom::URLResponseHead& head) {
  if (!MayCapture(document, request) || !Matches(options_.mime_types, head.mime_type)) return std::nullopt;
  const bool unsupported_charset = options_.utf8 && !head.charset.empty() &&
      !base::EqualsCaseInsensitiveASCII(head.charset, "utf-8") &&
      !base::EqualsCaseInsensitiveASCII(head.charset, "utf8") &&
      !base::EqualsCaseInsensitiveASCII(head.charset, "us-ascii");
  uint64_t id = g_response_id.fetch_add(1, std::memory_order_relaxed);
  {
    base::AutoLock lock(lock_);
    if (!Authorized(document)) return std::nullopt;
    ResponseObservationEvent event;
    event.document = document.token;
    event.details.Set("responseId", base::NumberToString(id));
    event.details.Set("documentToken", document.token);
    event.details.Set("url", request.url.spec());
    event.details.Set("method", request.method);
    event.details.Set("mimeType", head.mime_type.substr(0, 128));
    if (unsupported_charset || bodies_.size() >= options_.max_concurrent ||
        request_count_ >= options_.max_requests || !ReserveCapture()) {
      event.details.Set("type", "response-end");
      event.details.Set("reason", unsupported_charset ? "unsupported-charset" : "capacity");
      event.details.Set("complete", false);
      event.details.Set("capturedBytes", 0);
      event.details.Set("networkError", 0);
      Push(std::move(event));
      id = 0;
    } else {
      ++request_count_;
      Body body;
      body.document = document.token;
      bodies_.emplace(id, std::move(body));
      event.details.Set("type", "response-start");
      event.details.Set("statusCode", head.headers ? head.headers->response_code() : 0);
      event.details.Set("contentDecoding",
                        head.client_side_content_decoding_types.empty()
                            ? "none-required" : "network-service");
      Push(std::move(event));
    }
  }
  if (!active()) Close("event-capacity");
  notify_.Run();
  return id ? std::make_optional(id) : std::nullopt;
}

bool ResponseObservationState::Append(uint64_t id, base::span<const uint8_t> data) {
  bool accepted = false;
  {
    base::AutoLock lock(lock_);
    auto body = bodies_.find(id);
    if (body == bodies_.end() || !active_) return false;
    if (data.size() <= options_.max_body_bytes - body->second.bytes &&
        data.size() <= options_.max_buffered_bytes - buffered_bytes_ &&
        data.size() <= kChunkBytes && ReserveGlobal(data.size())) {
      body->second.bytes += data.size();
      buffered_bytes_ += data.size();
      ResponseObservationEvent event;
      event.document = body->second.document;
      event.details.Set("type", "chunk");
      event.details.Set("responseId", base::NumberToString(id));
      event.details.Set("sequence", static_cast<int>(body->second.sequence++));
      event.data.assign(data.begin(), data.end());
      Push(std::move(event));
      accepted = active_;
    }
  }
  if (!active()) Close("event-capacity");
  if (accepted) notify_.Run();
  return accepted;
}

bool ResponseObservationState::IsCapturing(uint64_t id) const {
  base::AutoLock lock(lock_);
  return active_ && bodies_.contains(id);
}

void ResponseObservationState::SetCancel(uint64_t id, base::OnceClosure cancel) {
  {
    base::AutoLock lock(lock_);
    auto body = bodies_.find(id);
    if (body != bodies_.end() && active_) {
      body->second.cancel = std::move(cancel);
      return;
    }
  }
  std::move(cancel).Run();
}

void ResponseObservationState::End(uint64_t id, std::string reason,
                                    int network_error) {
  {
    base::AutoLock lock(lock_);
    auto body = bodies_.find(id);
    if (body == bodies_.end()) return;
    auto event = StatusEvent("response-end", reason);
    event.document = body->second.document;
    event.details.Set("responseId", base::NumberToString(id));
    event.details.Set("complete", reason == "complete" && network_error == 0);
    event.details.Set("capturedBytes", static_cast<int>(body->second.bytes));
    event.details.Set("networkError", network_error);
    bodies_.erase(body);
    g_active_captures.fetch_sub(1, std::memory_order_relaxed);
    Push(std::move(event));
  }
  if (!active()) Close("event-capacity");
  notify_.Run();
}

void ResponseObservationState::Push(ResponseObservationEvent event) {
  queue_.push_back(std::move(event));
  if (queue_.size() > kMaxEvents) {
    ClearQueue();
    active_ = false;
    queue_.push_back(StatusEvent("observer-end", "event-capacity"));
  }
}

void ResponseObservationState::ClearQueue() {
  g_buffered_bytes.fetch_sub(buffered_bytes_, std::memory_order_relaxed);
  buffered_bytes_ = 0;
  queue_.clear();
}

void ResponseObservationState::BindRoot(std::string token, std::string origin) {
  base::AutoLock lock(lock_);
  root_ = std::move(token);
  root_origin_ = std::move(origin);
}

void ResponseObservationState::AllowDocument(ResponseObservationDocument document) {
  base::AutoLock lock(lock_);
  if (active_ && !document.token.empty() && document.root == root_ &&
      (document.main_frame || options_.include_subframes) &&
      (document.origin == root_origin_ || options_.document_origins.contains(document.origin)))
    documents_.insert(std::move(document.token));
}

void ResponseObservationState::GrantDocument(const std::string& token) {
  {
    base::AutoLock lock(lock_);
    if (active_ && documents_.contains(token)) committed_documents_.insert(token);
  }
  notify_.Run();
}

void ResponseObservationState::RevokeDocument(const std::string& token) {
  std::vector<base::OnceClosure> cancellations;
  {
    base::AutoLock lock(lock_);
    documents_.erase(token);
    committed_documents_.erase(token);
    for (auto it = bodies_.begin(); it != bodies_.end();) {
      if (it->second.document == token) {
        if (it->second.cancel) cancellations.push_back(std::move(it->second.cancel));
        it = bodies_.erase(it);
        g_active_captures.fetch_sub(1, std::memory_order_relaxed);
      } else { ++it; }
    }
    for (auto it = queue_.begin(); it != queue_.end();) {
      if (it->document == token) {
        buffered_bytes_ -= it->data.size();
        g_buffered_bytes.fetch_sub(it->data.size(), std::memory_order_relaxed);
        it = queue_.erase(it);
      } else {
        ++it;
      }
    }
  }
  for (auto& cancel : cancellations) std::move(cancel).Run();
  notify_.Run();
}

void ResponseObservationState::Grant() {
  { base::AutoLock lock(lock_); granted_ = true; }
  notify_.Run();
}

void ResponseObservationState::Close(std::string reason, bool explicit_close) {
  std::vector<base::OnceClosure> cancellations;
  {
    base::AutoLock lock(lock_);
    if (!active_ && bodies_.empty() && !explicit_close) return;
    active_ = false;
    ClearQueue();
    documents_.clear();
    committed_documents_.clear();
    for (auto& [id, body] : bodies_)
      if (body.cancel) cancellations.push_back(std::move(body.cancel));
    g_active_captures.fetch_sub(bodies_.size(), std::memory_order_relaxed);
    bodies_.clear();
    if (!explicit_close) queue_.push_back(StatusEvent("observer-end", std::move(reason)));
  }
  for (auto& cancel : cancellations) std::move(cancel).Run();
  notify_.Run();
}

bool ResponseObservationState::Read(std::optional<ResponseObservationEvent>* event) {
  base::AutoLock lock(lock_);
  if (granted_ || !active_) {
    // A pending child must not hold up already committed documents. Walking
    // in queue order still preserves every response's start/chunk/end order.
    for (auto it = queue_.begin(); it != queue_.end(); ++it) {
      if (!active_ || it->document.empty() ||
          committed_documents_.contains(it->document)) {
        *event = std::move(*it);
        queue_.erase(it);
        buffered_bytes_ -= (*event)->data.size();
        g_buffered_bytes.fetch_sub((*event)->data.size(), std::memory_order_relaxed);
        return true;
      }
    }
  }
  return !active_;
}

bool ResponseObservationState::active() const {
  base::AutoLock lock(lock_);
  return active_;
}
bool ResponseObservationState::armed() const {
  base::AutoLock lock(lock_);
  return active_ && options_.scope == "next-navigation" && !granted_;
}

ResponseObservationOwner::ResponseObservationOwner() = default;
ResponseObservationOwner::~ResponseObservationOwner() = default;
void ResponseObservationOwner::Set(scoped_refptr<ResponseObservationState> state) {
  base::AutoLock lock(lock_);
  state_ = std::move(state);
  enabled.store(state_ != nullptr, std::memory_order_relaxed);
}
scoped_refptr<ResponseObservationState> ResponseObservationOwner::Get() const {
  base::AutoLock lock(lock_);
  return state_;
}

void InitializeResponseBodyObservation(content::WebContents* contents) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  ObservationManager::Get(contents);
}

std::optional<ResponseObservationContext> CreateResponseObservationContext(
    content::RenderFrameHost* frame) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  auto* contents = frame ? content::WebContents::FromRenderFrameHost(frame) : nullptr;
  if (!contents) return std::nullopt;
  return ObservationManager::Get(contents)->Context(frame);
}

void StartResponseBodyObservation(content::WebContents* contents,
                                  gin::Arguments* args) {
  ResponseObservationOptions options;
  if (ParseOptions(args, &options))
    ObservationManager::Get(contents)->Start(args, std::move(options));
}
v8::Local<v8::Promise> ReadResponseBodyObservation(content::WebContents* contents,
                                                 const std::string& id,
                                                 gin::Arguments* args) {
  return ObservationManager::Get(contents)->Read(id, args);
}
void CloseResponseBodyObservation(content::WebContents* contents,
                                  const std::string& id) {
  ObservationManager::Get(contents)->ExplicitClose(id);
}

}  // namespace electron
