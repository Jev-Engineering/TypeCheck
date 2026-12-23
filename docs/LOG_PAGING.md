# Log paging, search and CSV export

This page covers the four log lists (`/events`, `/evaluations`, `/audit`, `/actions`) and the events CSV export: how pages and segments continue, when an export counts as complete, and how much database work each request can cause.

## Order and cursors

Records are listed newest first by their database time, `updated_at`, with the record ID breaking ties. The action ledger uses `created_at`, then the message ID, then the slot. A page returns `nextBefore` and `nextBeforeId`. Pass both back as `before` and `beforeId`, so records that share a timestamp are neither skipped nor repeated. `before` alone keeps its older meaning: strictly earlier than that time.

An impossible date in a cursor, such as 30 February, is refused with `invalid_cursor`.

## Exporting events

Both forms need `logs.view` and `logs.export`. Spreadsheet formulas are escaped in both. Any other parameter, or a repeated one, is refused with `400 invalid_export_parameter`; the export does not filter.

### The whole log in one file

`GET /events/export` returns `typecheck-events.csv`. It returns either every event or an error, never a shortened file:

| Answer | Meaning |
|---|---|
| `200` with CSV | Every event is in this file. |
| `413 export_requires_segments` | The log is over 100,000 events, 32 MiB of CSV or 20 seconds of reading. Use segments. A log over 100,000 events is refused after its first page. |
| `409 events_changed_during_export_try_again` | An event was reviewed or deleted while the export ran, or the number read differs from the number counted at the start. See [Changes during an export](#changes-during-an-export). |
| `500 export_cursor_stalled` | The database returned a cursor that did not move forward. Nothing was exported. |

### Segments

`GET /events/export?cursor=start` returns the first segment as JSON. Request `?cursor=<nextCursor>` until `nextCursor` is `null`.

```json
{ "status": "more", "rows": 50000, "totalRetained": 180000, "nextCursor": "...", "csv": "..." }
```

- `csv` is a complete CSV document with its own header row.
- `totalRetained` is counted once, for the first segment. It is `null` after that.
- A segment ends after 50,000 events, or at the first page that reaches 16 MiB of CSV or 20 seconds of reading.

| `status` | Meaning |
|---|---|
| `complete` | This one segment holds every event. |
| `more` | Events remain. Continue with `nextCursor`. |
| `last` | The final segment. Together with every earlier one it holds every event. |
| `changed` | The end of the log, but a review or deletion during the export means that an event may be missing. Export again. |

Do not build or edit a cursor. It holds a position, its server ID, the number of events counted at the start and the number sent so far. It is not signed and gives no permission: editing it can only spoil the completeness check of the person who edits it. Each segment checks the session, the live Discord membership and both capabilities again, and reads only that server's events. A cursor from another server, or one that does not parse, is refused with `400 invalid_cursor`.

In the Activity, **Export events CSV** saves one file when the log fits. Otherwise it saves `typecheck-events-part-1.csv`, says that the export is not complete yet, and offers a button for the next part. It says "Export complete" only after the last part. A part that fails keeps its button, so it can be tried again.

### Changes during an export

An export goes down the log from the newest event at its start.

- Events added during the export are not included.
- An event deleted before it is read, for example by log retention, is missing from the export.
- A review moves its event to the top of the log. If the export has not read that event yet, it will miss it.

Two checks run after the last page. If either fails, the export is `changed`, or `409` for the plain file.

1. **Count:** the events are counted once, with the first page. The total and the number sent so far travel in the cursor, and at the end the two must be equal. This check uses no clock, so it also finds a review in the same millisecond as the newest event, and one made while the application and database clocks disagree.
2. **Reviews:** the server reads the newer events and looks for one that existed at the start and was reviewed since. It also reports `changed` if more than 10,000 newer events hide the answer. A review made after the event was sent has the same result, because the two cases cannot be told apart. An export of one page (100 events) is a single read and skips this check.

The count compares numbers, not event IDs. If one unread event is lost and, during the same export, another is saved below the cursor, the numbers still match. A save lands there only when it commits late or the database clock moves back. The review check still applies in that case, but it cannot see a deletion, or a review hidden by a tie or a clock difference.

If events are deleted during nearly every export, for example on a very large log while retention runs, wait for the cleanup to finish and export again.

### Audit

Each response writes one `logs.exported` audit record before it is sent, with `rows` and `status`. Later segments also record `after`, the time they continued from. A record with `more`, `last` or `changed` is never a full export by itself. An export that fails writes no such record, and one that cannot be audited is not sent.

## Database work

### Limits

| Request | SELECT statements | Full count |
|---|---|---|
| One list or search page | 1 | 1 |
| Whole-file export | up to 1,000 pages, plus the review check | 1 |
| Export segment | up to 500 pages, plus the review check | 1 for the first segment, then none |

- A page returns at most 100 records. The review check adds at most 100 pages, and one page when nothing is newer than the export's start.
- On MySQL each export page after the first uses two statements, or three when records changed between them.
- The time limit is checked between pages. One slow statement can still run to its own 30 second timeout.
- The server keeps CSV bytes, not records. A request holds a few copies of its CSV at its peak, so allow a few times the size limit for each export that runs at once. There is no limit on how many people export at once.
- The export stops between pages when the browser disconnects.

### What `LIMIT` does not bound

`LIMIT` bounds the rows returned, not the rows read.

- **Search:** `q` is matched against the text of each record, which no index covers. PostgreSQL reads from the cursor down until it has a page of matches. A rare or missing term reads every older record of that server, once. MySQL reads every older record of that server for any term, because it has to sort the matches. There is no search work cap besides the statement timeout, so a search on a very large log can fail with an error. It never returns a short page as if it were the end.
- **Count:** `totalRetained` counts every retained record of that server.
- **Shared timestamps:** a page reads every record that shares a timestamp with the page. A very large group with one identical timestamp is read again for each page inside it.
- **MySQL lists:** a list page still sorts every older record of that server. Only export pages use the two-statement form.

An index on `(guild_id, updated_at DESC, id DESC)` would remove the last two costs. It needs a migration, which is not part of this change.

### Why later pages stay cheap

A cursor page adds `updated_at <= cursor`, which the tuple test already implies. It does not change the result, but it lets the database start reading at the cursor in the existing `(guild_id, updated_at DESC)` index instead of passing every newer record first.

PostgreSQL sorts from there only as far as the page needs. MySQL cannot sort in steps. For an export page it first reads the timestamp of the page's oldest record from the index, then sorts only from that timestamp up. If records moved between the two reads and the page comes back short, the plain query runs instead, so a page never looks like the end by mistake.

## Checking on a real database

`scripts/test-log-persistence.mjs` runs against PostgreSQL or MySQL after `npm run compile`:

```sh
ALLOW_DATABASE_TESTS=true \
TEST_DATABASE_URL=postgresql://guard:test-only-password@localhost:5432/guard_test \
node scripts/test-log-persistence.mjs
```

It refuses to connect unless `ALLOW_DATABASE_TESTS` is `true`, the host is loopback, the database is named `guard_test` and the URL has no options. It applies pending migrations, creates two synthetic servers with 20,300 events, and removes both servers whether it passes or fails. Other data in the database is left alone.

It checks export completeness, shared timestamps, segment ends, additions, deletions and reviews during an export, search paging, server isolation and the action ledger. It prints the time and measured plan of a rare search and of an export page near the end of the log. On PostgreSQL it also fails if that late page reads more than 1,000 records. On MySQL the plan is printed for a person to read. The times describe the machine that ran the script and are not a capacity promise.
