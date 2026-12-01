// Copyright (c) 2026 Electron contributors.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/session_environment.h"

#include <set>
#include <utility>

#include "base/i18n/tag_converters.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "content/public/browser/render_process_host.h"
#include "shell/browser/user_agent_options.h"
#include "third_party/icu/source/i18n/unicode/timezone.h"

namespace electron {
namespace {

std::optional<std::string> ParseLanguage(const std::string& value) {
  if (value.size() < 2 || value.size() > 128 || !base::IsStringASCII(value))
    return std::nullopt;
  for (char character : value) {
    if (!base::IsAsciiAlpha(character) && !base::IsAsciiDigit(character) &&
        character != '-')
      return std::nullopt;
  }
  auto language = base::i18n::GetLanguageTagFromString(value);
  if (!language)
    return std::nullopt;
  return std::string(language->tag_string());
}

}  // namespace

std::string SessionEnvironment::AcceptLanguages() const {
  return base::JoinString(languages, ",");
}

base::DictValue SessionEnvironment::ToValue() const {
  base::ListValue language_values;
  for (const auto& language : languages)
    language_values.Append(language);
  return base::DictValue()
      .Set("locale", locale)
      .Set("languages", std::move(language_values))
      .Set("timezoneId", timezone_id);
}

bool ParseSessionEnvironment(const base::DictValue& options,
                             std::optional<SessionEnvironment>* environment,
                             std::string* error) {
  environment->reset();
  const base::Value* value = options.Find("environment");
  if (!value)
    return true;
  const auto* dictionary = value->GetIfDict();
  if (!dictionary || dictionary->size() != 3) {
    *error =
        "environment must contain exactly locale, languages and timezoneId";
    return false;
  }
  const auto* locale = dictionary->FindString("locale");
  const auto* languages = dictionary->FindList("languages");
  const auto* timezone = dictionary->FindString("timezoneId");
  SessionEnvironment parsed;
  auto normalized_locale = locale ? ParseLanguage(*locale) : std::nullopt;
  if (!normalized_locale) {
    *error = "environment.locale must be a valid BCP47 language tag";
    return false;
  }
  parsed.locale = std::move(*normalized_locale);
  if (!languages || languages->empty() || languages->size() > 16) {
    *error =
        "environment.languages must contain between 1 and 16 language tags";
    return false;
  }
  std::set<std::string> seen;
  for (const auto& item : *languages) {
    auto language =
        item.is_string() ? ParseLanguage(item.GetString()) : std::nullopt;
    if (!language || !seen.insert(*language).second) {
      *error = "environment.languages must contain distinct valid BCP47 tags";
      return false;
    }
    parsed.languages.push_back(std::move(*language));
  }
  if (!timezone || timezone->empty() || timezone->size() > 128 ||
      !base::IsStringASCII(*timezone) ||
      timezone->find('\0') != std::string::npos) {
    *error = "environment.timezoneId must be an IANA time zone ID";
    return false;
  }
  UErrorCode status = U_ZERO_ERROR;
  UBool is_system_id = false;
  icu::UnicodeString canonical;
  icu::TimeZone::getCanonicalID(icu::UnicodeString::fromUTF8(*timezone),
                                canonical, is_system_id, status);
  if (U_FAILURE(status) || !is_system_id) {
    *error = "environment.timezoneId must be an IANA time zone ID";
    return false;
  }
  canonical.toUTF8String(parsed.timezone_id);
  if (parsed.timezone_id == "Etc/Unknown") {
    *error = "environment.timezoneId must be an IANA time zone ID";
    return false;
  }
  if (parsed.timezone_id == "Etc/UTC" || parsed.timezone_id == "Etc/GMT")
    parsed.timezone_id = "UTC";
  if (content::RenderProcessHost::run_renderer_in_process()) {
    *error = "Session environment is unavailable in single-process mode";
    return false;
  }
  *environment = std::move(parsed);
  return true;
}

bool MatchesSessionLanguages(const SessionEnvironment& environment,
                             const std::string& accept_language) {
  auto languages =
      base::SplitString(AcceptLanguagesForRenderer(accept_language), ",",
                        base::TRIM_WHITESPACE, base::SPLIT_WANT_ALL);
  if (languages.size() != environment.languages.size())
    return false;
  for (size_t index = 0; index < languages.size(); ++index) {
    auto language = ParseLanguage(languages[index]);
    if (!language || *language != environment.languages[index])
      return false;
  }
  return true;
}

}  // namespace electron
