// Copyright (c) 2026 Electron contributors.
// Use of this source code is governed by the MIT license.

#include "shell/browser/api/electron_api_web_contents.h"

#include <memory>
#include <utility>

#include "gin/arguments.h"
#include "shell/browser/api/input_sequence.h"
#include "shell/common/gin_converters/value_converter.h"
#include "shell/common/gin_helper/dictionary.h"
#include "shell/common/gin_helper/promise.h"

namespace electron::api {
v8::Local<v8::Promise> WebContents::RunInputSequence(gin::Arguments* args) {
  base::ListValue steps;
  base::DictValue options;
  int id;
  gin_helper::Promise<base::DictValue> promise(args->isolate());
  auto handle = promise.GetHandle();
  if (disposing_ || destroyed_ || !web_contents()) {
    promise.RejectWithErrorMessage("WebContents was destroyed");
    return handle;
  }
  if (!args->GetNext(&steps) || !args->GetNext(&options) ||
      !args->GetNext(&id) || id <= 0 || steps.empty() || steps.size() > 10000 ||
      input_sequence_id_) {
    promise.RejectWithErrorMessage("INVALID_OR_BUSY_INPUT_SEQUENCE");
    return handle;
  }
  for (const auto& step : steps) {
    if (!step.is_dict() || !step.GetDict().Find("atMs") ||
        !step.GetDict().FindString("kind") ||
        !step.GetDict().FindString("type")) {
      promise.RejectWithErrorMessage("INVALID_INPUT_STEP");
      return handle;
    }
  }
  input_sequence_ = std::make_unique<InputSequence>(
      this, id, std::move(steps), std::move(options), std::move(promise));
  input_sequence_->Start();
  return handle;
}

void WebContents::CancelInputSequence(int id) {
  if (input_sequence_ && input_sequence_id_ == id)
    input_sequence_->Cancel("ABORTED");
}
}  // namespace electron::api
