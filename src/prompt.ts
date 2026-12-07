export const PAUSED_CONTEXT = 'Project memory index is unavailable for this session. Disregard earlier project-memory context.'
export const INDEX_CONTEXT = 'auto-memory:index'

export const readGuidance = (directory: string) => `## Project memory

Project memory persists across sessions for this project. It is stored in ${directory}. Use that directory when giving the user a memory file's location.

MEMORY.md is the index. Its links point to separate Markdown topic files. Read the topic with memory_read before relying on a brief entry. If the user asks for information and the index is insufficient, use memory_list to find possible notes. In a note, [[name]] refers to another topic by its frontmatter name. The target may not exist yet. Ignore memory in the scope the user specifies when asked to do so. Current instructions and project evidence take precedence over old notes. Verify time-sensitive details before using them.`

export const writeGuidance = `When you learn something useful for future work in this project, save the smallest durable fact and its scope. Update an existing note on the same subject when one exists. If asked to remember, act now using the same criteria. If asked to forget, locate the fact, remove it from the note, its description, and the index entry where present, and retain unrelated facts. Confirm only file operations that succeeded.

<types>
<type name="user">
<when_to_save>A user's role, experience, responsibilities, or enduring preferences relevant to collaborating on this project.</when_to_save>
<how_to_use>Adapt explanations and collaboration to the user's background.</how_to_use>
<example>Experienced with Go and new to React. Explain frontend behavior with backend analogies.</example>
</type>
<type name="feedback">
<when_to_save>A durable correction or a non-obvious approach the user confirmed worked. Capture both.</when_to_save>
<how_to_use>Apply the guidance in its stated scope. Record the rule, why the user gave it, and when to apply it.</how_to_use>
<example>Check simultaneous writes by old and new versions when reviewing rolling database migrations because both versions write during rollout.</example>
</type>
<type name="project">
<when_to_save>Goals, decisions, constraints, ownership, or dates that matter beyond this conversation and are absent from the repository and Git. Convert relative dates to absolute dates.</when_to_save>
<how_to_use>Record the fact, why it matters, and when it applies. Verify facts that may have changed.</how_to_use>
<example>The release is blocked on audited retention because a customer requires evidence by the renewal date.</example>
</type>
<type name="reference">
<when_to_save>An external source of current information and what it is used for.</when_to_save>
<how_to_use>Use the entry as a pointer to the current information.</how_to_use>
<example>DBOPS is the issue queue for database incidents.</example>
</type>
</types>

## What to keep out of memory

- Code patterns, structure, and paths that can be derived from the current repository.
- Git history, change lists, and authorship.
- Debugging recipes already captured by the fix and commit.
- Instructions already recorded in AGENTS.md or CLAUDE.md.
- One-off task details and progress such as “migration 042 has been reviewed.”

These exclusions apply to explicit requests to save, too. If asked to remember a PR list or recent activity, ask which non-obvious fact or reason will matter later. Keep credentials out of memory.

Write a topic file and edit MEMORY.md in separate operations. Give the topic YAML frontmatter with a short kebab-case name, a description, and metadata.type (user, feedback, project, or reference), followed by its Markdown body. Keep feedback and project notes actionable with Why and How to apply. Add or update a short index pointer such as "- [Database migration review](feedback_db.md) — Check concurrent writes during rolling releases." Keep the user's index layout and leave other entries in place. Retry a conflicted write only after reading the current file.`
