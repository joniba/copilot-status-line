# Copilot Status Line

A standalone footer command for GitHub Copilot CLI. Copilot supplies token
usage and the current session ID. Extensions contribute data through a small
file protocol. No extensions are required to run the renderer, and the renderer
does not launch provider commands.

```text
Extension A  -- writes its record --\
Extension B  -- writes its record ---+--> session directory
                                             |
Copilot CLI -- event or timer --> Node renderer -- reads records
     ^                                |
     +------------- one line ---------+
```

## Install

Requires Node.js 22+ and a Copilot CLI build that supports `statusLine.command`.
Run the package directly from GitHub using this repository's owner and name:

```text
npx --yes github:OWNER/REPOSITORY --install --profile-closed
```

To try it without modifying your usual profile, pass
`--copilot-home ABSOLUTE_TEST_PROFILE_PATH`. Otherwise installation uses
`COPILOT_HOME`, or the `.copilot` directory under the user's home. Use a
trusted local profile directory. The renderer is copied into that profile
and does not rely on the npm cache after installation.

The installer adds a 60-second interval only if the `statusLine` group did
not exist. It preserves any saved interval, including an omitted interval
in configured settings (event-only). A different command is never replaced
implicitly. Use `--stage` to copy runtime files without changing settings,
and `--doctor` to check the installed files and whether the command is saved.
Runtime revisions are stored in separate, content-addressed directories.
Staging never replaces a revision; a damaged copy is reported, not overwritten.
User layout and contributor records are not replaced during updates.

To switch an existing footer, first verify that the intended contributors
can publish in the new format. Close Copilot and any settings editors using
the target profile before changing its settings. On Windows the installer
serializes its own operations, but Copilot does not share that guard.
On other platforms run only one settings-changing installer at a time; it
does not leave a lock file that could survive a crash. Use `--profile-closed`
to confirm the profile is quiescent. The installer resolves the chosen
profile to its canonical location and refuses linked managed subdirectories.

Keep your existing settings backup. Pipe the previous command as a JSON string
on standard input to `--install --replace-command --profile-closed` to switch an
unrelated command. To switch from an already managed command to a newer
revision without changing its Node executable, use `--update --profile-closed`.
Each cutover has its own recovery receipt, which stores only a fingerprint,
not the old command. Pipe the previous command from your backup
to `--rollback --profile-closed`. It checks the fingerprint and the currently
configured command and changes only that setting. For byte-exact rollback,
pass the original JSON string token, including its original escaping.
Restore the matching contributor mode separately. Test both sides in a
separate profile before switching your normal one.

Start a new CLI process to load a different saved command, or change the
interval from an open prompt with `/settings statusLine.refreshInterval 60`.
Reloading extensions is not the same as reloading host settings.

## Processes and refreshes

There is **no global Node renderer process**. There is one shared command, but
Copilot starts a short-lived Node renderer for each status refresh in a
session. Two sessions can render at the same time. Copilot may use its normal
platform shell to invoke the command; the renderer itself starts no child
processes and makes no network requests.

Copilot invokes the command on host events and on the configured interval.
Writing a contributor record does not trigger a render. If there is no
interval, an idle display can stay unchanged until a host event. Changing
2 seconds to 60 seconds reduces timer-triggered runs from 30 per minute to one;
it does not change event-triggered runs.

## Publish a section

The extension chooses a stable lowercase provider ID and a default section.
Use the **exact session ID supplied by Copilot**, not a tab title or name.
Start by publishing on the extension's existing events. No global
configuration changes or registration calls are needed.

This package exports an optional Node publisher:

```js
import { createPublisher } from 'copilot-status-line';

const status = createPublisher({
  sessionId: owningSessionId,
  provider: 'example.build',
  section: 'activity',
});

await status.publish('Building example', { expiresAt: Date.now() + 30_000 });
// After the build ends:
await status.clear();
```

The extension may offer its own opt-in preference for publishing. Users
control the order, visibility, and placement in this renderer's
`config.json` under `<CopilotHome>\statusline\copilot-status-line`:

```json
{
  "sections": ["identity", "context", "activity", "details"],
  "providers": {
    "example.build": { "section": "details" },
    "example.secondary": { "enabled": false }
  }
}
```

`context` is reserved for host token usage and warnings. Provider sections
not on the list are appended in alphabetical order; providers within a
section are ordered by ID. The compositor reads this config again on the
next render. A provider cannot change other sections or hide the context
badge.

### Wire format v1

Non-Node extensions can implement the same protocol without importing this
package. Under `<CopilotHome>\statusline\copilot-status-line\data\v1`, write
`session-<sessionId>\provider-<provider>.json` as UTF-8. Replace the file
atomically by renaming a new same-directory file. Copilot home and session ID
must match the renderer's profile and session. Use a distinct provider ID
for an independent writer; plain writers must not target an owner-aware slot.

```json
{
  "version": 1,
  "sessionId": "demo-session-42",
  "provider": "example.build",
  "section": "activity",
  "text": "Building example",
  "expiresAt": 1798646430000
}
```

- IDs use letters, digits, hyphens, and underscores; provider and section
  IDs are lowercase and may also use dots. Session IDs are at most 128
  characters; provider and section IDs are at most 64. IDs start with an
  alphanumeric character; provider and section IDs also end with one.
- `expiresAt` is a Unix timestamp in milliseconds, or `null` for a stable
  value. A record with `text: null` and no conditional cases draws nothing. Text is plain,
  single-line, and at most 160 UTF-16 code units. Terminal control characters
  and line separators are not allowed.
- Each `(session ID, provider ID)` needs one active plain writer. For
  overlapping runtimes, use the owner-aware API below.
- The renderer considers at most 32 records of at most 16 KiB, from a bounded
  directory scan. It ignores expired, malformed, or mismatched records and
  can finish the footer with data already read when the two-second input and
  read budget is exhausted. If the renderer can't read its own preferences,
  it omits provider labels rather than risking enabling a hidden one. The
  host token badge does not depend on provider or preference reads.

### Overlapping publisher lifetimes (Windows)

```js
import { createOwnedPublisher } from 'copilot-status-line';

const presence = await createOwnedPublisher({
  sessionId: owningSessionId, provider: 'example.presence', section: 'identity',
});

// Only after confirming the state:
await presence.publish('Ready'); // Or publishEmpty() for confirmed absence.
```

Reservation does not change the displayed value. A newer reservation takes
over only when it publishes a confirmed value or `publishEmpty()`. An unknown
result (for example a connection or state-recovery failure) does not publish.
`withdraw()` applies only to the current owner and permits a later update;
`retire()` stops the handle and clears only if it still owns the slot. Old
publishers cannot undo a new owner's value or renew a value that owner
confirmed was empty. These operations coordinate cooperating local writers;
they are not an access-control boundary. No operation creates a recurring
timer. A provider with an activity lease must renew or expire it under its
own existing policy.

The owner-aware API currently requires Windows, where the per-record lock is
released when its process exits. On other platforms use the single-writer v1
format or plain publisher. The renderer is independent of the write lock.
The owner-aware API stores `owned-<provider>.json` separately from plain
records, reserves space for the ownership numbers to grow, and does not
repair damaged ownership records. Do not mix formats for the same provider
in a session. The renderer suppresses a provider if both files are present.

You can opt in to `suppressOnFailedWrite` for an authoritative value that
should hide a known-obsolete label if the replacement cannot be saved.
Suppression is guarded and best effort; failures still reject the publication.
If neither update can persist, the last readable label can remain.

### Conditional display

Either publisher can pass `presentation` with up to 32 ordered cases. The
renderer uses the first match. `minTokens` and `atOrAfter` are inclusive;
`maxTokensExclusive` and `before` are exclusive. Time values are Unix
milliseconds. Token conditions require valid host usage (a current count and
a nonzero displayed limit). Use `requireUsage` to apply that requirement even
to cases without token conditions. The record's `text` is the fallback, including
for readers that don't support cases; use `null` if there is no truthful
fallback. The optional style (`neutral`, `attention`, or `warning`) is
rendered by the renderer, never supplied as terminal escape sequences.

```js
await status.publish(null, {
  presentation: {
    requireUsage: true,
    style: 'attention',
    cases: [
      { minTokens: 10_000, atOrAfter: eligibleAt, text: 'Ready' },
      { minTokens: 10_000, text: 'Waiting for eligibility' },
      { text: 'Target: 10K' },
    ],
  },
});
```

Provider business rules stay outside the renderer. The cases express only
display conditions; they do not start work, change the host's token limit,
or schedule another refresh.

## Verify

Run `npm ci` and `npm test` in a checkout. Tests use an isolated Copilot home
and cover installer preservation, configuration, bounds, and provider
publication and rendering without starting a live Copilot session.
