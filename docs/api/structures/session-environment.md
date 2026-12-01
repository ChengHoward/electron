# SessionEnvironment Object

* `locale` string - Default BCP47 locale used by `Intl` and renderer platform
  language selection. Electron returns its normalized language tag.
* `languages` string[] - Ordered language tags for `navigator.language`,
  `navigator.languages` and the default `Accept-Language` header. Must contain
  between 1 and 16 distinct BCP47 tags. HTTP q-values are not accepted here.
* `timezoneId` string - IANA time zone ID used by `Date` and the default time
  zone of `Intl.DateTimeFormat`. Electron returns the canonical ID; UTC aliases
  are returned as `UTC`.

All three fields are required as own properties. The `environment` option must
also be an own property; `undefined` is equivalent to omitting it. Extra fields,
including Symbol and non-enumerable fields, are rejected. `languages` must be
a dense array without extra properties. Malformed tags, duplicate languages
and invalid time zones throw before the Session is created. Locale
and language preferences are explicit independent settings; Electron does not
derive them or the time zone from a proxy address.

The environment is fixed when the Session is created. It applies to all its
frames, out-of-process iframes and dedicated, shared and service workers,
including workers started without an open window. All WebContents in one
Session share the same environment. Use separate Sessions for different
environments. Single-process mode is unsupported.

The setting does not change the application locale, main-process Node defaults
or the operating system. It is not persisted automatically: configure the
same environment when recreating a persistent Session after app restart.

Conflicting `setUserAgent` language options throw before changing UA state.
DevTools locale, time zone and Accept-Language emulation commands are refused
for configured Sessions, including reset commands. Explicit HTTP request
headers supplied by application code remain explicit request overrides.

Omitting the environment on a newly created Session retains the existing
native defaults and DevTools behavior.
