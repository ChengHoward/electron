// Copyright (c) 2026 Electron contributors.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_BROWSER_SESSION_ENVIRONMENT_H_
#define ELECTRON_SHELL_BROWSER_SESSION_ENVIRONMENT_H_

#include <optional>
#include <string>
#include <vector>

#include "base/values.h"

namespace electron {

// Immutable for the entire BrowserContext lifetime. Chromium does not share
// renderer processes between BrowserContexts; ICU defaults are process scoped.
struct SessionEnvironment {
  std::string locale;
  std::vector<std::string> languages;
  std::string timezone_id;

  bool operator==(const SessionEnvironment&) const = default;
  std::string AcceptLanguages() const;
  base::DictValue ToValue() const;
};

// No mutation or BrowserContext creation occurs on validation failure.
bool ParseSessionEnvironment(const base::DictValue& options,
                             std::optional<SessionEnvironment>* environment,
                             std::string* error);

// Accept-Language's optional q-values do not belong in navigator.languages.
// Compare normalized language tags, preserving their order.
bool MatchesSessionLanguages(const SessionEnvironment& environment,
                             const std::string& accept_language);

}  // namespace electron

#endif  // ELECTRON_SHELL_BROWSER_SESSION_ENVIRONMENT_H_
