# Coolburn CLI

Run `npx https://coolburn.dev/coolburn.tgz` with Node.js 22.13 or newer and open the local report path printed in the terminal. From this source checkout, use `node bin/coolburn.mjs`.

A job is one chat session, including any helpers linked to it.

- `npx https://coolburn.dev/coolburn.tgz baseline` saves 14 complete UTC days before today, using available usage history. Pass `--date YYYY-MM-DD` to use an earlier date if you already started the fixes. Both windows need job data for a guarantee result.
- `npx https://coolburn.dev/coolburn.tgz check` compares the original accounts over the first 14 complete UTC days from the baseline date. The guarantee passes if median raw tokens per job fell by at least 40% and raw tokens per active day did not rise, across Claude Code and Codex combined. The report shows both conditions and jobs per active day. Interim comparisons appear after seven complete days. The HTML evidence is written once the status is met or not met.
- `npx https://coolburn.dev/coolburn.tgz plan` ranks fixes using the last 14 complete UTC days of local logs. It displays aggregates and opaque IDs.
- `npx https://coolburn.dev/coolburn.tgz fix --kit DIR` prints the same findings, then offers optional Claude Code hook edits in an interactive terminal. Type `yes` for each diff you want. Keep the extracted folder in place and use Python 3 for hooks. Use `npx https://coolburn.dev/coolburn.tgz fix --undo ID` or `npx https://coolburn.dev/coolburn.tgz fix --undo all` to restore backups.
- `npx https://coolburn.dev/coolburn.tgz weekly` compares the last two complete seven-day windows and prints fixes and meter readings for the latest week.

Pass repeated `--claude-home DIR` or `--codex-home DIR` flags to choose accounts for that tool. Otherwise Coolburn uses the configured default homes and discovers `~/.claude*` folders with local project logs. Use the same folders for baseline and check, with a separate log directory per account. Preserve the logs until the check finishes.

Coolburn reads usage locally. Nothing leaves your computer unless you choose to share a summary. Measurement files contain summary counts and opaque account identifiers. The fix ledger and private settings backups stay on your machine.

## Optional sharing

Nothing is sent unless you answer yes to the prompt or explicitly use `--share`.
Use `--no-share` to skip the prompt. Sharing posts the following JSON to
`https://coolburn.dev/api/results` and prints a private link. This example shows
the field types. The causes array always has six entries. The inventory array
has two entries, for connectors and skills. Account tool codes are 0 for Claude
Code and 1 for Codex.

```json
{
  "start": "YYYY-MM-DD",
  "end": "YYYY-MM-DD",
  "accounts": 0,
  "plans": 0,
  "weeks": 0,
  "tokens": 0,
  "saved": 0,
  "extraJobs": 0,
  "causes": [{"tokens": 0, "saved": 0}],
  "measured": {
    "claude": 0,
    "helpers": 0,
    "accounts": [{"tool": 0, "tokens": 0, "plans": 0}],
    "inventory": [{"count": 0, "calls": [0]}]
  },
  "ref": "<optional signed audit reference>"
}
```

When supplied in an emailed command, the optional reference links the shared
summary to the audit request. The payload contains aggregate usage, cause,
account and inventory counts. Logs, prompts, account paths and settings stay local.

## Licence

Coolburn audit code is UNLICENSED. The source is visible for inspection and
comes without an open-source licence. The included fonts have their own
licences in the fonts directory.
