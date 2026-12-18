# My Neighbour: API

Base: `/api/v1`. Sign-in: any customer, kitchen or delivery worker token (`Authorization: Bearer …`). The full table is in `KitchenLink-frontend/API_CONTRACT.md` under **/neighbour** and **/admin/neighbour**. This page gives the shapes.

## Person

```json
{ "handle": "nq3k9x0a1bz", "display_name": "Aline Uwase", "username": "aline_u", "online": true, "available": true }
```

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| GET / PUT | `/neighbour/me` | Own profile: `display_name`, `username`, `discoverable`, `show_online`. |
| GET | `/neighbour/people?q=&page=` | Search (2+ letters, max 5 pages). |
| GET | `/neighbour/unread-count` | Unread direct messages. |
| GET | `/neighbour/conversations?filter=&category=&q=&page=&limit=` | Unified inbox. |
| POST | `/neighbour/conversations` `{ handle }` | Open or create the direct chat (idempotent, race-safe). |
| GET | `/neighbour/conversations/:id?before=&after=&limit=` | Messages and conversation state; marks it read. |
| POST | `/neighbour/conversations/:id/messages` | JSON `{ body }`, or multipart `file` + `body`. |
| POST | `/neighbour/conversations/:id/read` | Mark read. |
| POST | `/neighbour/conversations/:id/typing` | Typing signal. |
| PUT | `/neighbour/conversations/:id/archive` `{ archived }` | Archive or unarchive. |
| GET | `/neighbour/conversations/:id/messages/:messageId/attachment` | The file (members only). |
| GET / POST | `/neighbour/blocks`, DELETE `/neighbour/blocks/:handle` | Blocking. |
| POST | `/neighbour/reports` | `{ handle, reason, details?, conversation_id?, message_id?, block? }`. |
| GET | `/admin/neighbour/reports?status=` | Admin with `neighbour:read`. |
| POST | `/admin/neighbour/reports/:id/resolve` | `{ action: dismiss \| warn \| restrict, days?, note? }`, `neighbour:write`. |
| POST | `/admin/neighbour/reports/:id/lift-restriction` | `neighbour:write`. |

## A message

```json
{ "id": "…", "kind": "text|image|file", "mine": true, "system": false, "body": "Hello",
  "attachment": { "name": "menu.pdf", "type": "application/pdf", "size": 48211, "url": "/neighbour/conversations/…/messages/…/attachment" },
  "created_at": "2026-12-18T17:50:00.000Z", "status": "sent|delivered|read" }
```

`status` is set only on your own messages.

## Error codes

| Code | Status |
| --- | --- |
| `PERSON_NOT_FOUND` | 404 |
| `CONVERSATION_NOT_FOUND` | 404 |
| `USERNAME_TAKEN` | 409 |
| `NEIGHBOUR_BLOCKED` | 403 |
| `NEIGHBOUR_RESTRICTED` | 403 |
| `NEIGHBOUR_WAIT_FOR_REPLY` | 403 |
| `PERSON_UNAVAILABLE` | 403 |
| `NEIGHBOUR_RATE_LIMITED` | 429 |
| `NEIGHBOUR_DUPLICATE` | 429 |
| `NEIGHBOUR_SEARCH_LIMITED` | 429 |
| `NEIGHBOUR_OPEN_LIMITED` | 429 |
| `NEIGHBOUR_REPORT_LIMITED` | 429 |
| `REPORT_CLOSED` | 409 |
| `IDENTITY_NOT_LINKED` | 403 |

`IDENTITY_NOT_LINKED` comes from a kitchen team member whose number is not linked; they sign in again with their code.

## Admin approval switch (same release)

- `GET /admin/settings/approvals` returns `{ required, updated_at }`.
- `PUT /admin/settings/approvals` (super admin) takes `{ required }`. Switching it off returns `released` counts.
