// Copyright (c) 2026 CloudBypass.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/net/response_body_observer.h"

#include <array>
#include <algorithm>
#include <map>
#include <memory>
#include <utility>

#include "base/functional/bind.h"
#include "base/no_destructor.h"
#include "base/memory/weak_ptr.h"
#include "base/memory/raw_ptr.h"
#include "base/task/bind_post_task.h"
#include "base/task/sequenced_task_runner.h"
#include "content/public/browser/browser_task_traits.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/network_service_instance.h"
#include "mojo/public/cpp/base/big_buffer.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "mojo/public/cpp/system/data_pipe.h"
#include "mojo/public/cpp/system/data_pipe_drainer.h"
#include "mojo/public/cpp/system/simple_watcher.h"
#include "net/base/net_errors.h"
#include "net/filter/source_stream_type.h"
#include "net/url_request/redirect_info.h"
#include "services/network/public/cpp/content_decoding_interceptor.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/url_loader_completion_status.h"
#include "services/network/public/mojom/early_hints.mojom.h"
#include "services/network/public/mojom/url_loader.mojom.h"
#include "services/network/public/mojom/url_response_head.mojom.h"

namespace electron {
namespace {

constexpr size_t kChunkBytes = 64 * 1024;

class DecodedObserver;
using Decoders = std::map<uint64_t, std::unique_ptr<DecodedObserver>>;
Decoders& ActiveDecoders() {
  static base::NoDestructor<Decoders> decoders;
  return *decoders;
}

// UI owns the NetworkService remote, but performs no decompression itself.
// Closing this COPY's pipe only cancels decoding, never the original loader.
class DecodedObserver final : public mojo::DataPipeDrainer::Client {
 public:
  DecodedObserver(scoped_refptr<ResponseObservationState> state, uint64_t id)
      : state_(std::move(state)), id_(id) {}

  void Start(mojo::ScopedDataPipeConsumerHandle body,
             std::vector<net::SourceStreamType> decoding) {
    starting_ = true;
    if (decoding.empty()) {
      decoding_status_ = net::OK;
    } else {
      network::ContentDecodingInterceptor::DecodeOnNetworkService(
          *content::GetNetworkService(), decoding, body,
          network::ContentDecodingInterceptor::ClientType::kDevTools,
          base::BindOnce(&DecodedObserver::Decoded,
                         weak_factory_.GetWeakPtr()));
    }
    if (body.is_valid()) {
      drainer_ = std::make_unique<mojo::DataPipeDrainer>(this, std::move(body));
    } else {
      drained_ = true;
    }
    starting_ = false;
    MaybeFinish();
  }

  void NetworkComplete(int error) {
    network_status_ = error;
    MaybeFinish();
  }

 private:
  void OnDataAvailable(base::span<const uint8_t> bytes) override {
    while (!bytes.empty()) {
      auto part = bytes.first(std::min(bytes.size(), kChunkBytes));
      if (!state_->Append(id_, part)) {
        state_->End(id_, "body-or-buffer-limit", net::OK);
        ActiveDecoders().erase(id_);
        return;
      }
      bytes = bytes.subspan(part.size());
    }
  }
  void OnDataComplete() override {
    drained_ = true;
    if (!starting_) MaybeFinish();
  }
  void Decoded(net::Error error) {
    decoding_status_ = error;
    if (!starting_) MaybeFinish();
  }
  void MaybeFinish() {
    if (starting_) return;
    if (decoding_status_ && *decoding_status_ != net::OK) {
      state_->End(id_, "decoding-error", *decoding_status_);
      ActiveDecoders().erase(id_);
      return;
    }
    if (drained_ && decoding_status_ && network_status_) {
      state_->End(id_, *network_status_ == net::OK ? "complete" : "network-error",
                   *network_status_);
      ActiveDecoders().erase(id_);
    }
  }
  const scoped_refptr<ResponseObservationState> state_;
  const uint64_t id_;
  bool starting_ = false;
  bool drained_ = false;
  std::optional<int> decoding_status_;
  std::optional<int> network_status_;
  std::unique_ptr<mojo::DataPipeDrainer> drainer_;
  base::WeakPtrFactory<DecodedObserver> weak_factory_{this};
};

// IO copy writer. There is deliberately no writable watcher: if this bounded
// copy pipe is full, capture stops rather than waiting or delaying the page.
class CaptureInput final {
 public:
  CaptureInput(scoped_refptr<ResponseObservationState> state, uint64_t id,
               const std::vector<net::SourceStreamType>& decoding)
      : state_(std::move(state)), id_(id) {
    mojo::ScopedDataPipeConsumerHandle consumer;
    MojoCreateDataPipeOptions options{sizeof(options), MOJO_CREATE_DATA_PIPE_FLAG_NONE,
                                      1, 256 * 1024};
    if (mojo::CreateDataPipe(&options, producer_, consumer) != MOJO_RESULT_OK) {
      state_->End(id_, "capture-pipe-unavailable", net::OK);
      return;
    }
    content::GetUIThreadTaskRunner({})->PostTask(
        FROM_HERE, base::BindOnce(
            [](scoped_refptr<ResponseObservationState> state, uint64_t id,
               mojo::ScopedDataPipeConsumerHandle body,
               std::vector<net::SourceStreamType> decoding) {
              if (!state->IsCapturing(id)) return;
              auto reader = std::make_unique<DecodedObserver>(state, id);
              auto* pointer = reader.get();
              ActiveDecoders().emplace(id, std::move(reader));
              pointer->Start(std::move(body), std::move(decoding));
            }, state_, id_, std::move(consumer), decoding));
    state_->SetCancel(id_, base::BindPostTaskToCurrentDefault(
        base::BindOnce([](base::WeakPtr<CaptureInput> input, uint64_t id) {
          if (input) input->Cancel("cancelled");
          content::GetUIThreadTaskRunner({})->PostTask(
              FROM_HERE, base::BindOnce([](uint64_t id) {
                ActiveDecoders().erase(id);
              }, id));
        }, weak_factory_.GetWeakPtr(), id_)));
  }
  ~CaptureInput() { Cancel("client-disconnected"); }

  void Copy(base::span<const uint8_t> data) {
    if (finished_ || !producer_.is_valid()) return;
    if (!state_->IsCapturing(id_)) { Cancel("cancelled"); return; }
    if (data.size() > state_->options().max_body_bytes - encoded_bytes_) {
      Cancel("encoded-body-limit");
      return;
    }
    encoded_bytes_ += data.size();
    if (producer_->WriteAllData(data) != MOJO_RESULT_OK)
      Cancel("capture-backpressure");
  }

  void Complete(int network_error) {
    if (finished_) return;
    finished_ = true;
    producer_.reset();
    content::GetUIThreadTaskRunner({})->PostTask(
        FROM_HERE, base::BindOnce([](uint64_t id, int error) {
          auto it = ActiveDecoders().find(id);
          if (it != ActiveDecoders().end()) it->second->NetworkComplete(error);
        }, id_, network_error));
  }

 private:
  void Cancel(std::string reason) {
    if (finished_) return;
    finished_ = true;
    producer_.reset();
    state_->End(id_, std::move(reason), net::OK);
    content::GetUIThreadTaskRunner({})->PostTask(
        FROM_HERE, base::BindOnce([](uint64_t id) { ActiveDecoders().erase(id); }, id_));
  }
  const scoped_refptr<ResponseObservationState> state_;
  const uint64_t id_;
  mojo::ScopedDataPipeProducerHandle producer_;
  size_t encoded_bytes_ = 0;
  bool finished_ = false;
  base::WeakPtrFactory<CaptureInput> weak_factory_{this};
};

// A single 64KiB forwarding buffer. The only backpressure comes from the
// original page consumer. Observer queue/decoder readiness is never awaited.
class BodyRelay final {
 public:
  BodyRelay(mojo::ScopedDataPipeConsumerHandle source,
            mojo::ScopedDataPipeProducerHandle destination,
            CaptureInput* capture, base::OnceCallback<void(int)> complete)
      : source_(std::move(source)), destination_(std::move(destination)),
        capture_(capture), complete_(std::move(complete)),
        readable_(FROM_HERE, mojo::SimpleWatcher::ArmingPolicy::MANUAL),
        writable_(FROM_HERE, mojo::SimpleWatcher::ArmingPolicy::MANUAL) {
    readable_.Watch(source_.get(), MOJO_HANDLE_SIGNAL_READABLE | MOJO_HANDLE_SIGNAL_PEER_CLOSED,
                    MOJO_WATCH_CONDITION_SATISFIED,
                    base::BindRepeating(&BodyRelay::Ready, weak_factory_.GetWeakPtr()));
    writable_.Watch(destination_.get(), MOJO_HANDLE_SIGNAL_WRITABLE | MOJO_HANDLE_SIGNAL_PEER_CLOSED,
                    MOJO_WATCH_CONDITION_SATISFIED,
                    base::BindRepeating(&BodyRelay::Ready, weak_factory_.GetWeakPtr()));
  }
  void Start() { Pump(); }

 private:
  void Ready(MojoResult, const mojo::HandleSignalsState&) { Pump(); }
  void Finish(int error) {
    readable_.Cancel(); writable_.Cancel();
    source_.reset(); destination_.reset();
    std::move(complete_).Run(error);
  }
  void Pump() {
    size_t work = 0;
    while (work < 256 * 1024) {
      if (offset_ == length_) {
        size_t count = 0;
        const MojoResult result = source_->ReadData(MOJO_READ_DATA_FLAG_NONE, buffer_, count);
        if (result == MOJO_RESULT_SHOULD_WAIT) { readable_.ArmOrNotify(); return; }
        if (result != MOJO_RESULT_OK) {
          Finish(result == MOJO_RESULT_FAILED_PRECONDITION ? net::OK : net::ERR_FAILED);
          return;
        }
        offset_ = 0; length_ = count;
        capture_->Copy(base::span(buffer_).first(count));
      }
      size_t written = 0;
      const MojoResult result = destination_->WriteData(
          base::span(buffer_).subspan(offset_, length_ - offset_),
          MOJO_WRITE_DATA_FLAG_NONE, written);
      if (result == MOJO_RESULT_SHOULD_WAIT) { writable_.ArmOrNotify(); return; }
      if (result != MOJO_RESULT_OK) { Finish(net::ERR_ABORTED); return; }
      offset_ += written; work += written;
    }
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&BodyRelay::Pump, weak_factory_.GetWeakPtr()));
  }
  mojo::ScopedDataPipeConsumerHandle source_;
  mojo::ScopedDataPipeProducerHandle destination_;
  const raw_ptr<CaptureInput> capture_;
  base::OnceCallback<void(int)> complete_;
  std::array<uint8_t, kChunkBytes> buffer_;
  size_t offset_ = 0, length_ = 0;
  mojo::SimpleWatcher readable_, writable_;
  base::WeakPtrFactory<BodyRelay> weak_factory_{this};
};

// Only URLLoaderClient is proxied; redirects/priorities/cancellation still go
// directly through the original URLLoader connection.
class ObservingClient final : public network::mojom::URLLoaderClient {
 public:
  ObservingClient(scoped_refptr<ResponseObservationState> state,
                   ResponseObservationDocument document,
                   network::ResourceRequest request,
                   mojo::PendingRemote<network::mojom::URLLoaderClient> client)
      : state_(std::move(state)), document_(std::move(document)),
        request_(std::move(request)), client_(std::move(client)) {
    request_.request_body = nullptr;
    client_.set_disconnect_handler(base::BindOnce(
        &ObservingClient::Disconnected, weak_factory_.GetWeakPtr()));
  }
  mojo::PendingRemote<network::mojom::URLLoaderClient> Bind() {
    auto remote = receiver_.BindNewPipeAndPassRemote();
    receiver_.set_disconnect_handler(base::BindOnce(
        &ObservingClient::UpstreamDisconnected, weak_factory_.GetWeakPtr()));
    return remote;
  }
  ~ObservingClient() override { state_->ReleaseRequest(); }

 private:
  void OnReceiveEarlyHints(network::mojom::EarlyHintsPtr hints) override {
    client_->OnReceiveEarlyHints(std::move(hints));
  }
  void OnReceiveResponse(network::mojom::URLResponseHeadPtr head,
                          mojo::ScopedDataPipeConsumerHandle body,
                          std::optional<mojo_base::BigBuffer> metadata) override {
    auto id = state_->Begin(document_, request_, *head);
    if (!id || !body.is_valid()) {
      if (id) empty_id_ = id;
      client_->OnReceiveResponse(std::move(head), std::move(body), std::move(metadata));
      return;
    }
    mojo::ScopedDataPipeProducerHandle producer;
    mojo::ScopedDataPipeConsumerHandle consumer;
    if (mojo::CreateDataPipe(nullptr, producer, consumer) != MOJO_RESULT_OK) {
      state_->End(*id, "forward-pipe-unavailable", net::OK);
      client_->OnReceiveResponse(std::move(head), std::move(body), std::move(metadata));
      return;
    }
    capture_ = std::make_unique<CaptureInput>(state_, *id, head->client_side_content_decoding_types);
    relay_ = std::make_unique<BodyRelay>(
        std::move(body), std::move(producer), capture_.get(),
        base::BindOnce(&ObservingClient::BodyComplete, weak_factory_.GetWeakPtr()));
    client_->OnReceiveResponse(std::move(head), std::move(consumer), std::move(metadata));
    relay_->Start();
  }
  void OnReceiveRedirect(const net::RedirectInfo& info,
                          network::mojom::URLResponseHeadPtr head) override {
    request_.url = info.new_url;
    request_.method = info.new_method;
    client_->OnReceiveRedirect(info, std::move(head));
  }
  void OnUploadProgress(int64_t current, int64_t total,
                         OnUploadProgressCallback callback) override {
    client_->OnUploadProgress(current, total, std::move(callback));
  }
  void OnTransferSizeUpdated(int32_t difference) override {
    client_->OnTransferSizeUpdated(difference);
  }
  void OnComplete(const network::URLLoaderCompletionStatus& status) override {
    status_ = status;
    MaybeFinish();
  }
  void BodyComplete(int error) {
    body_complete_ = true;
    body_error_ = error;
    MaybeFinish();
  }
  void MaybeFinish() {
    if (!status_ || (relay_ && !body_complete_)) return;
    auto status = *status_;
    if (status.error_code == net::OK && body_error_ != net::OK)
      status.error_code = body_error_;
    if (capture_) capture_->Complete(status.error_code);
    if (empty_id_) state_->End(*empty_id_, status.error_code == net::OK ? "complete" : "network-error", status.error_code);
    client_->OnComplete(status);
    delete this;
  }
  void Disconnected() { delete this; }
  void UpstreamDisconnected() {
    if (!status_) status_ = network::URLLoaderCompletionStatus(net::ERR_ABORTED);
    MaybeFinish();
  }
  const scoped_refptr<ResponseObservationState> state_;
  const ResponseObservationDocument document_;
  network::ResourceRequest request_;
  mojo::Remote<network::mojom::URLLoaderClient> client_;
  mojo::Receiver<network::mojom::URLLoaderClient> receiver_{this};
  std::optional<network::URLLoaderCompletionStatus> status_;
  std::optional<uint64_t> empty_id_;
  bool body_complete_ = false;
  int body_error_ = net::OK;
  std::unique_ptr<CaptureInput> capture_;
  std::unique_ptr<BodyRelay> relay_;
  base::WeakPtrFactory<ObservingClient> weak_factory_{this};
};

}  // namespace

mojo::PendingRemote<network::mojom::URLLoaderClient> MaybeObserveResponseBody(
    const std::optional<ResponseObservationContext>& context,
    const network::ResourceRequest& request,
    mojo::PendingRemote<network::mojom::URLLoaderClient> client) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::IO);
  if (!context || !context->owner->enabled.load(std::memory_order_relaxed))
    return client;
  auto state = context->owner->Get();
  if (!state || !state->MayCapture(context->document, request)) return client;
  if (!state->TrackRequest()) {
    state->Close("request-capacity");
    return client;
  }
  return (new ObservingClient(std::move(state), context->document, request,
                              std::move(client)))->Bind();
}

}  // namespace electron
