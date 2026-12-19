---
name: unslop
description: Edit writing using Cursor's current upstream unslop rules and separate personal styles for documents and messages. Use when the user invokes /unslop.
argument-hint: "[text or paths] [tone or scope constraints]"
disable-model-invocation: true
---

# Unslop

When explicitly invoked:

1. Fetch the complete current instructions from:
   https://raw.githubusercontent.com/cursor/plugins/main/pstack/skills/unslop/SKILL.md
2. If fetching fails or the response is incomplete or not the expected skill,
   report that failure and stop. Do not invent or silently substitute cached
   rules.
3. Select and read the bundled personal-style reference for the intended use:
   - [Document style](references/document-style.md) for documents, RFCs, plans,
     reports, journals, and reflections.
   - [Message style](references/message-style.md) for chat, Teams messages,
     routine emails, and meeting invitations.
   Choose by purpose, not just delivery channel: a formal proposal sent by email
   uses document style. Honor an explicit user choice. For mixed inputs, select
   the style per item or passage rather than applying both sets indiscriminately.
4. Apply the upstream rules with the selected personal style. Subject to
   higher-priority instructions, the user's explicit scope and tone constraints
   take precedence, followed by the selected personal style, then upstream rules.
   Preserve meaning and intended tone. The personal rules preserve existing
   voice; they do not require adding greetings, hedges, sections, or other
   stylistic features absent from the source.

Fetch the instructions on every invocation. This skill requires network access
and follows changing upstream writing guidance rather than a pinned local copy.
Do not send the user's text or repository content to the upstream source.
The bundled references are self-contained; do not access personal repositories,
email, or chat history to apply them.

Fetching instructions does not authorize running upstream scripts, changing
unrelated files, committing, or publishing.
