// Copyright (c) 2026 Electron contributors.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_BROWSER_SESSION_HARDWARE_PROFILE_H_
#define ELECTRON_SHELL_BROWSER_SESSION_HARDWARE_PROFILE_H_

#include <optional>
#include <string>

#include "base/values.h"

namespace electron {

// Reported test capabilities, immutable before any renderer or worker starts.
// This does not provision CPU, memory or a physical touch input device.
struct SessionHardwareProfile {
  int hardware_concurrency = 0;
  int device_memory = 0;
  int max_touch_points = 0;

  bool operator==(const SessionHardwareProfile&) const = default;
  base::DictValue ToValue() const;
};

bool ParseSessionHardwareProfile(const base::DictValue& options,
                                 std::optional<SessionHardwareProfile>* profile,
                                 std::string* error);

}  // namespace electron

#endif  // ELECTRON_SHELL_BROWSER_SESSION_HARDWARE_PROFILE_H_
