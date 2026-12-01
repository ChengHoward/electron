# FileInputTarget Object

* `selector` string (optional) - A nonempty selector in the main-frame document.
* `backendNodeId` Integer (optional) - A node identifier in the current main-frame document.
* `pierce` boolean (optional) - Search author closed shadow roots. Defaults to `true`.

At least one of `selector` or a nonzero `backendNodeId` is required. This object
does not include frame or document identity and is not an `AgentTarget`.
Resolve the target again after navigation.

When both fields are supplied, a nonzero `backendNodeId` takes precedence and
`selector` is ignored. The generated type keeps both fields optional; the
requirement to supply an alternative is checked at runtime.
