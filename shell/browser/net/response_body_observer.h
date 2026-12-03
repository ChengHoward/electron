// Copyright (c) 2026 CloudBypass.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_BROWSER_NET_RESPONSE_BODY_OBSERVER_H_
#define ELECTRON_SHELL_BROWSER_NET_RESPONSE_BODY_OBSERVER_H_

#include <atomic>
#include <cstdint>
#include <deque>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <vector>

#include "base/containers/span.h"
#include "base/functional/callback.h"
#include "base/memory/ref_counted.h"
#include "base/synchronization/lock.h"
#include "base/values.h"
#include "mojo/public/cpp/bindings/pending_remote.h"
#include "services/network/public/mojom/url_loader.mojom-forward.h"
#include "v8/include/v8-forward.h"

namespace content {
class RenderFrameHost;
class WebContents;
}
namespace gin {
class Arguments;
}
namespace network {
struct ResourceRequest;
namespace mojom {
class URLResponseHead;
}
}

namespace electron {

struct ResponseObservationOptions {
  std::string scope = "current-document";
  std::string navigation_url;
  std::vector<std::string> urls;
  std::vector<std::string> methods;
  std::vector<std::string> mime_types;
  std::set<std::string> document_origins;
  bool include_subframes = false;
  bool utf8 = false;
  size_t max_body_bytes = 2 * 1024 * 1024;
  size_t max_buffered_bytes = 4 * 1024 * 1024;
  size_t max_concurrent = 4;
  size_t max_requests = 64;
  int timeout_ms = 30000;
};

struct ResponseObservationEvent {
  base::DictValue details;
  std::vector<uint8_t> data;
  std::string document;
};

// Immutable observer-issued identity of the document that owns a factory.
// This is not Blink's DocumentToken (which is unavailable at ReadyToCommit).
// It must never be reconstructed from renderer request headers/origins.
struct ResponseObservationDocument {
  std::string root;
  std::string token;
  std::string origin;
  bool main_frame = false;
};

// Only bounded native queues cross threads. V8, WebContents and pending reads
// remain on UI. A full observer queue never backpressures the page's body.
class ResponseObservationState
    : public base::RefCountedThreadSafe<ResponseObservationState> {
 public:
  ResponseObservationState(ResponseObservationOptions options,
                           base::RepeatingClosure notify);
  bool MayCapture(const ResponseObservationDocument& document,
                  const network::ResourceRequest& request) const;
  bool TrackRequest();
  void ReleaseRequest();
  std::optional<uint64_t> Begin(const ResponseObservationDocument& document,
                                const network::ResourceRequest& request,
                                const network::mojom::URLResponseHead& head);
  bool Append(uint64_t id, base::span<const uint8_t> data);
  bool IsCapturing(uint64_t id) const;
  void End(uint64_t id, std::string reason, int network_error);
  void SetCancel(uint64_t id, base::OnceClosure cancel);
  void BindRoot(std::string token, std::string origin);
  void AllowDocument(ResponseObservationDocument document);
  void GrantDocument(const std::string& token);
  void RevokeDocument(const std::string& token);
  void Grant();
  void Close(std::string reason, bool explicit_close = false);
  bool Read(std::optional<ResponseObservationEvent>* event);
  bool active() const;
  bool armed() const;
  const ResponseObservationOptions& options() const { return options_; }

 private:
  friend class base::RefCountedThreadSafe<ResponseObservationState>;
  ~ResponseObservationState();
  struct Body {
    std::string document;
    size_t bytes = 0;
    uint64_t sequence = 0;
    base::OnceClosure cancel;
  };
  bool Authorized(const ResponseObservationDocument& document) const
      EXCLUSIVE_LOCKS_REQUIRED(lock_);
  void Push(ResponseObservationEvent event) EXCLUSIVE_LOCKS_REQUIRED(lock_);
  void ClearQueue() EXCLUSIVE_LOCKS_REQUIRED(lock_);

  const ResponseObservationOptions options_;
  const base::RepeatingClosure notify_;
  mutable base::Lock lock_;
  bool active_ GUARDED_BY(lock_) = true;
  bool granted_ GUARDED_BY(lock_) = false;
  std::string root_ GUARDED_BY(lock_);
  std::string root_origin_ GUARDED_BY(lock_);
  std::set<std::string> documents_ GUARDED_BY(lock_);
  std::set<std::string> committed_documents_ GUARDED_BY(lock_);
  std::map<uint64_t, Body> bodies_ GUARDED_BY(lock_);
  std::deque<ResponseObservationEvent> queue_ GUARDED_BY(lock_);
  size_t buffered_bytes_ GUARDED_BY(lock_) = 0;
  size_t request_count_ GUARDED_BY(lock_) = 0;
  size_t tracked_requests_ GUARDED_BY(lock_) = 0;
};

class ResponseObservationOwner
    : public base::RefCountedThreadSafe<ResponseObservationOwner> {
 public:
  ResponseObservationOwner();
  void Set(scoped_refptr<ResponseObservationState> state);
  scoped_refptr<ResponseObservationState> Get() const;
  std::atomic<bool> enabled{false};

 private:
  friend class base::RefCountedThreadSafe<ResponseObservationOwner>;
  ~ResponseObservationOwner();
  mutable base::Lock lock_;
  scoped_refptr<ResponseObservationState> state_ GUARDED_BY(lock_);
};

struct ResponseObservationContext {
  scoped_refptr<ResponseObservationOwner> owner;
  ResponseObservationDocument document;
};

// UI only. Called while a document's existing IO factory gate is created.
void InitializeResponseBodyObservation(content::WebContents* contents);
std::optional<ResponseObservationContext> CreateResponseObservationContext(
    content::RenderFrameHost* frame);

// IO only. Disabled/unmatched calls return the original endpoint unchanged.
mojo::PendingRemote<network::mojom::URLLoaderClient>
MaybeObserveResponseBody(const std::optional<ResponseObservationContext>& context,
                         const network::ResourceRequest& request,
                         mojo::PendingRemote<network::mojom::URLLoaderClient>
                             client);

// Private native WebContents bindings used by the public pull iterator.
void StartResponseBodyObservation(content::WebContents* contents,
                                  gin::Arguments* args);
v8::Local<v8::Promise> ReadResponseBodyObservation(
    content::WebContents* contents,
    const std::string& id,
    gin::Arguments* args);
void CloseResponseBodyObservation(content::WebContents* contents,
                                  const std::string& id);

}  // namespace electron

#endif  // ELECTRON_SHELL_BROWSER_NET_RESPONSE_BODY_OBSERVER_H_
