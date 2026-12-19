# Comment-drafting defaults

Apply these defaults when drafting every proposed comment in
[step 3](../SKILL.md#3-present-exactly-one-suggestion) and when preparing to post.

Apply these defaults to the first proposed comment, not only after the user
selects **Prepare to post**. Pass them to the review agent and refine its draft
before presenting it. Do not wait for the user to request more natural wording or
a suggestion code block.

**Write like a teammate.** Use plain, specific language and usually one to three
sentences before any code block. Name the concrete failure or missing protection,
then ask a direct, collaborative question when appropriate. Vary the wording to
fit the concern rather than starting every comment with the same phrase.
For example, "Could we cover Enter here? All the selection tests use clicks, so
broken keyboard activation would still pass."

Keep severity, confidence, diagnostic headings, and detailed investigation notes
in the review presentation, not in the posted comment. Avoid canned introductions,
generic praise, formal audit language, repeated context, and phrases such as
"It is important to note", "To ensure robustness", or "Consider adding coverage".
Do not soften a confirmed defect into speculation or call a test gap a proven
runtime bug.

**Include applicable code by default.** When the retrieved source establishes a
precise, type-safe, self-contained change and the provider supports applicable
suggestions, include the exact replacement in a suggestion code block in the
first draft. This applies to production fixes and missing tests or stories.
Do not omit a suggestion merely because it adds a new test, needs a local helper,
or requires moving the anchor away from the diagnostic line.

For local reviews, show a precise proposed replacement or patch when safe, rather
than claiming a provider-applicable suggestion is available. Name its snapshot
path and replacement range, and do not apply it before approval. The same source, type-safety,
and test-validity checks apply; no remote provider is required.

For a missing test, prefer a complete test or story using the existing imports,
fixtures, assertions, and required harness. Check that it distinguishes the
reported regression and exercises production behavior rather than inventing
behavior in a mock. Avoid timing races that could let the broken implementation
pass. Do not invent unavailable APIs or assume a fixture supports unverified
props.

For a self-contained test or story appended to a changed file, prefer an anchor
at the end of that file. Preserve the anchored closing line or lines in the
replacement, then append the new code. For other fixes, anchor exactly the lines
being replaced. Verify indentation, imports, types, fixture contracts, and anchor
boundaries against the current source. Keep the diagnostic location separate
from the replacement anchor when they differ.

If an applicable suggestion is unsafe because source context is missing, the
implementation is uncertain, coordinated edits elsewhere are required, or the
provider does not support it, use prose and briefly explain the limitation to
the user. Do not force a code block or claim proposed code was tested when it was
not. Keep any unexecuted-code qualification in the review presentation.
