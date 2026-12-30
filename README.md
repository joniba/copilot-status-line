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
npx --yes github:OWNER/REPOSITORY --install
```

To try it without modifying your usual profile, pass
`--copilot-home ABSOLUTE_TEST_PROFILE_PATH`. Otherwise installation uses
`COPILOT_HOME`, or the `.copilot` directory under the user's home. Use a
trusted local profile directory. The renderer is copied into that profile
and does not rely on the npm cache after installation.

The installer adds a 60-second interval only if the `statusLine` group did
not exist. It preserves any saved interval, including an omitted interval
in configured settings (event-only). It refuses to replace a different
command. To switch from an existing footer, save its settings and explicitly
remove that command before installing; keep any desired cadence or padding.
Run with `--update` to update managed runtime files. User configuration
and contributor records are not replaced by an update. After editing host
settings, start a new CLI process or set the interval in an open prompt with
`/settings statusLine.refreshInterval 60`; reloading extensions is not the
same as reloading host settings.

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
must match the renderer's profile and session.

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
  value. Use `text: null` to explicitly clear a record. Text is plain,
  single-line, and at most 160 UTF-16 code units. Terminal control characters
  and line separators are not allowed.
- Each `(session ID, provider ID)` needs one active writer. When resuming the
  same session, the provider is responsible for preventing an older runtime
  from writing or clearing a newer runtime's record. Keep the last confirmed
  stable value on disk while its source is temporarily unavailable; replace it
  on confirmation, or clear it on definitive removal. The renderer does not
  guess a value or borrow one from another session.
- The renderer considers at most 32 records of at most 16 KiB, from a bounded
  directory scan. It ignores expired, malformed, or mismatched records and
  can finish the footer with data already read when the two-second read
  deadline is reached. Healthy reads do not wait for that deadline. If a
  record cannot be read, that provider's label may be missing
  for that render; the host token badge does not depend on it.

## Verify

Run `npm ci` and `npm test` in a checkout. Tests use an isolated Copilot home
and cover installer preservation, configuration, bounds, and provider
publication and rendering without starting a live Copilot session.
