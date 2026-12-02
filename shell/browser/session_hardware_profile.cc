// Copyright (c) 2026 Electron contributors.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/session_hardware_profile.h"

#include "content/public/browser/render_process_host.h"

namespace electron {

base::DictValue SessionHardwareProfile::ToValue() const {
  base::DictValue result;
  result.Set("hardwareConcurrency", hardware_concurrency);
  result.Set("deviceMemory", device_memory);
  result.Set("maxTouchPoints", max_touch_points);
  return result;
}

bool ParseSessionHardwareProfile(const base::DictValue& options,
                                 std::optional<SessionHardwareProfile>* profile,
                                 std::string* error) {
  profile->reset();
  const base::Value* value = options.Find("hardwareProfile");
  if (!value)
    return true;
  const auto* fields = value->GetIfDict();
  if (!fields || fields->size() != 3 ||
      !fields->FindInt("hardwareConcurrency") ||
      !fields->FindInt("deviceMemory") || !fields->FindInt("maxTouchPoints")) {
    *error =
        "hardwareProfile must contain exactly integer hardwareConcurrency, "
        "deviceMemory and maxTouchPoints";
    return false;
  }
  SessionHardwareProfile parsed{*fields->FindInt("hardwareConcurrency"),
                                *fields->FindInt("deviceMemory"),
                                *fields->FindInt("maxTouchPoints")};
  const bool valid_memory =
      parsed.device_memory == 2 || parsed.device_memory == 4 ||
      parsed.device_memory == 8 || parsed.device_memory == 16 ||
      parsed.device_memory == 32;
  if (parsed.hardware_concurrency < 1 || parsed.hardware_concurrency > 256 ||
      !valid_memory || parsed.max_touch_points < 0 ||
      parsed.max_touch_points > 16) {
    *error =
        "hardwareProfile requires hardwareConcurrency 1..256, "
        "deviceMemory 2/4/8/16/32 and maxTouchPoints 0..16";
    return false;
  }
  if (content::RenderProcessHost::run_renderer_in_process()) {
    *error = "hardwareProfile is incompatible with single-process mode";
    return false;
  }
  *profile = parsed;
  return true;
}

}  // namespace electron
