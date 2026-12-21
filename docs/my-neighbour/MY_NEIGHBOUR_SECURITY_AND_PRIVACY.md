# My Neighbour: security and privacy

## Privacy

- **No private details in answers.** People appear only as `{ handle, display_name, username, online, available }`. There are no phone numbers, emails, account ids or identity ids. Search matches names and usernames only, never phone digits.
- **Discoverability.** "People can find me by name" (default on) hides a person from search. Their existing chats keep working, and nobody new can open a chat with them.
- **Online status.** "Show when I'm online" (default on). Online is never shown between people who have blocked each other.
- **Attachments.** Photos and PDFs are stored in `private-uploads/` and served only to the chat's two members, with `Cache-Control: private, no-store` and `nosniff`.
- **Admins never read private chats.** Direct chats are excluded from `/admin/chats` (list and detail). A report stores a copy of the one reported message. That copy is all an admin sees, and only with `neighbour:read`.

## Abuse controls (all enforced on the server)

| Control | Rule |
| --- | --- |
| Block | Neither person can message the other. The blocked person can't open a chat or find the blocker by search; the blocker sees why they can't send. |
| Suspended accounts | Identities with `status: 'suspended'` and customers switched off (`is_active: false`) don't appear in search and can't receive messages. |
| Admin restriction | `restricted_until` stops sending (**403** `NEIGHBOUR_RESTRICTED`). |
| First contact | 5 messages until the other person replies (**403** `NEIGHBOUR_WAIT_FOR_REPLY`). |
| Rate limits | Per person: search 30/min, new chats 30 per 10 min, sending 30/min (route) and 20/min (service), reports 10/hour. |
| Duplicates | The same text 3 times within a minute: **429** `NEIGHBOUR_DUPLICATE`. |
| Anti-enumeration | Searches need at least 2 letters, return at most 5 pages of 20, and give no total. Unknown and blocked handles both answer **404**. |
| Input | Text up to 1000 characters, control characters removed. Display names must be 2–40 characters with no phone-number-like digits; usernames are validated, with reserved names refused. |
| Files | JPG, PNG, WebP or PDF, ≤ 10 MB, checked by content (a web page renamed `.png` is refused), images re-encoded without metadata. |
| Trust | The server takes the person from the token only; it never trusts participant or role data sent by the client. Every conversation read checks membership. |

## Admin tools

`neighbour:read` and `neighbour:write` are given to Support Agent and Operations Manager; the owner has every permission. A report can be handled in four ways:

- **dismiss**
- **warn**: notifies the person
- **restrict for 1–90 days**: also notifies them
- **lift a restriction**

Each decision is written to the audit log (`neighbour.report_*`, `neighbour.restriction_lifted`).

## Known limits

- The rate limits and the send counter are in memory, so they apply per server; this is the same as every other limit in the API.
- Messages are not end-to-end encrypted. They are stored like the existing chats, and the database is protected as before.
